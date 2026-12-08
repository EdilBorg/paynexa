const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { validateStagePayload } = require('../src/domain/integrationOperationContracts');
const { createIntegrationOperationService } = require('../src/services/integrationOperationService');
const { createDeviceTaskService } = require('../src/services/deviceTaskService');
const { createInMemoryDeviceTaskQueue } = require('../src/services/inMemoryDeviceTaskQueue');
const { startDeviceTaskWorker } = require('../src/workers/deviceTaskWorker');
const { createApiKey } = require('../src/security/apiKey');
const { hashCredential } = require('../src/domain/deviceContracts');
const { encryptOperationalData, decryptOperationalData } = require('../src/security/operationalDataCrypto');
const { createApp } = require('../src/app');

function makeFullInMemoryHarness({ clock, leaseMs = 30_000, retryDelayMs = 50, maxAttempts = 3 } = {}) {
  const users = new Map();
  const apiKeys = new Map();
  const settings = new Map();
  const devices = new Map();
  const operations = new Map();
  const requests = new Map();
  const deliveries = new Map();
  const outbox = new Map();
  const events = [];
  const attempts = [];
  const audits = [];
  let seq = 1;

  const STATUS_RANK = { PENDING: 0, QUEUED: 1, CLAIMED: 2, RECEIVED: 3, RETRYING: 4, COMPLETED: 5, FAILED: 5 };
  const MANDATORY = ['OPERATION_STAGE_N_S', 'OPERATION_STAGE_O1', 'OPERATION_STAGE_O2', 'OPERATION_ACCOUNT_PHONE'];

  function syncOperation(operation, reasonCode = null) {
    const opDeliveries = [...deliveries.values()].filter((d) => d.operation_id === operation.id);
    const allCreated = MANDATORY.every((t) => opDeliveries.some((d) => d.task_type === t));
    const allDone = allCreated && opDeliveries.every((d) => d.status === 'COMPLETED');
    const anyFailed = opDeliveries.some((d) => d.status === 'FAILED');
    if (allDone && operation.status === 'WAITING_DELIVERY') {
      events.push({ operation_id: operation.id, stage: 'OPERATION', event_type: 'OPERATION_COMPLETED', from_status: operation.status, to_status: 'COMPLETED', reason_code: 'ALL_DELIVERIES_COMPLETED', created_at: new Date().toISOString() });
      operation.status = 'COMPLETED';
      operation.completed_at = new Date().toISOString();
    } else if (anyFailed && !['COMPLETED', 'FAILED'].includes(operation.status)) {
      events.push({ operation_id: operation.id, stage: 'OPERATION', event_type: 'OPERATION_FAILED', from_status: operation.status, to_status: 'FAILED', reason_code: reasonCode || 'DELIVERY_FAILED', created_at: new Date().toISOString() });
      operation.status = 'FAILED';
    }
    if (opDeliveries.length) {
      operation.delivery_stage = opDeliveries.at(-1).task_type;
      operation.delivery_status = allDone ? 'COMPLETED' : (anyFailed ? 'FAILED' : opDeliveries.at(-1).status);
    }
  }

  function addDeliveryAndOutbox(operation, taskType, payload) {
    const taskId = `${operation.id}:${taskType}`;
    const delivery = {
      id: `del-${seq++}`,
      operation_id: operation.id,
      owner_id: operation.owner_id,
      device_id: operation.device_id,
      task_id: taskId,
      task_type: taskType,
      status: 'PENDING',
      attempt_count: 0,
      active_lease_id: null,
      created_at: new Date().toISOString(),
      queued_at: null,
      claimed_at: null,
      received_at: null,
      completed_at: null,
      failed_at: null,
      last_error_code: null,
      updated_at: new Date().toISOString()
    };
    deliveries.set(taskId, delivery);
    const outboxRow = {
      id: `outbox-${seq++}`,
      operation_id: operation.id,
      delivery_id: delivery.id,
      owner_id: operation.owner_id,
      device_id: operation.device_id,
      task_id: taskId,
      task_type: taskType,
      payload,
      status: 'PENDING',
      attempts: 0,
      next_attempt_at: 0,
      last_error: null
    };
    outbox.set(outboxRow.id, outboxRow);
  }

  function getPredecessorTaskType(taskType) {
    switch (taskType) {
      case 'OPERATION_STAGE_O1':
        return 'OPERATION_STAGE_N_S';
      case 'OPERATION_STAGE_O2':
        return 'OPERATION_STAGE_O1';
      case 'OPERATION_ACCOUNT_PHONE':
        return 'OPERATION_STAGE_O2';
      default:
        return null;
    }
  }

  function isPredecessorCompleted(id, taskType) {
    const predecessorTaskType = getPredecessorTaskType(taskType);
    if (!predecessorTaskType) return true;
    const predecessorDelivery = deliveries.get(`${id}:${predecessorTaskType}`);
    return predecessorDelivery?.status === 'COMPLETED';
  }

  function isPredecessorFailed(id, taskType) {
    const predecessorTaskType = getPredecessorTaskType(taskType);
    if (!predecessorTaskType) return false;
    const predecessorDelivery = deliveries.get(`${id}:${predecessorTaskType}`);
    return predecessorDelivery?.status === 'FAILED';
  }

  const integrationOperationRepository = {
    async createStage1({ ownerId, apiKeyId, deviceId, idempotencyKey, data, requestFingerprint }) {
      const key = `${ownerId}:STAGE_1:${idempotencyKey}`;
      if (requests.has(key)) {
        const req = requests.get(key);
        return { existing: { ...req, ...operations.get(req.operation_id) } };
      }
      const operation = {
        id: `operation-${seq++}`,
        owner_id: ownerId,
        api_key_id: apiKeyId,
        device_id: deviceId,
        status: 'WAITING_STAGE_2',
        delivery_stage: 'OPERATION_STAGE_N_S',
        delivery_status: 'PENDING',
        operational_data: data,
        created_at: new Date().toISOString(),
        completed_at: null
      };
      operations.set(operation.id, operation);
      requests.set(key, { operation_id: operation.id, payload_fingerprint: requestFingerprint });
      events.push({ operation_id: operation.id, stage: 'STAGE_1', event_type: 'STAGE_COMPLETED', from_status: 'WAITING_STAGE_1', to_status: 'WAITING_STAGE_2', reason_code: 'RECEIVED', created_at: new Date().toISOString() });
      addDeliveryAndOutbox(operation, 'OPERATION_STAGE_N_S', data);
      return { created: operation };
    },
    async advanceStage({ ownerId, operationId, stage, expectedStatus, nextStatus, idempotencyKey, data, phoneNumber = null, requestFingerprint }) {
      const key = `${ownerId}:${stage}:${idempotencyKey}`;
      if (requests.has(key)) {
        const req = requests.get(key);
        return { existing: { ...req, ...operations.get(req.operation_id) } };
      }
      const operation = operations.get(operationId);
      if (!operation || operation.owner_id !== ownerId) throw Object.assign(new Error('Operação não encontrada.'), { statusCode: 404 });
      if (operation.status !== expectedStatus) throw Object.assign(new Error(`A operação está no estado ${operation.status}.`), { statusCode: 409 });
      operation.status = nextStatus;
      operation.operational_data = data;
      if (phoneNumber) operation.delivery_phone = phoneNumber;
      requests.set(key, { operation_id: operation.id, payload_fingerprint: requestFingerprint });
      events.push({ operation_id: operation.id, stage, event_type: 'STAGE_COMPLETED', from_status: expectedStatus, to_status: nextStatus, reason_code: 'RECEIVED', created_at: new Date().toISOString() });
      if (stage === 'STAGE_2') addDeliveryAndOutbox(operation, 'OPERATION_STAGE_O1', { O1: data.O1 });
      if (stage === 'STAGE_3') {
        addDeliveryAndOutbox(operation, 'OPERATION_STAGE_O2', { O2: data.O2 });
        if (phoneNumber) addDeliveryAndOutbox(operation, 'OPERATION_ACCOUNT_PHONE', { phoneNumber });
      }
      return { created: operation };
    },
    async getForOwner(id, ownerId) {
      const op = operations.get(id);
      return op && op.owner_id === ownerId ? op : null;
    },
    async listDeliveriesForOperation(id, ownerId) {
      return [...deliveries.values()].filter((d) => d.operation_id === id && d.owner_id === ownerId);
    },
    async listDeliveriesForScope(ids, ownerId = null) {
      return [...deliveries.values()].filter((d) => ids.includes(d.operation_id) && (!ownerId || d.owner_id === ownerId));
    },
    async listPendingOutboxForOperation(id, ownerId) {
      return [...outbox.values()].filter((o) => {
        if (o.operation_id !== id || o.owner_id !== ownerId || o.status !== 'PENDING' || !o.payload) return false;
        if (isPredecessorFailed(id, o.task_type)) {
          return false;
        }
        return isPredecessorCompleted(id, o.task_type);
      });
    },
    async listPendingOutbox() {
      const now = clock ? clock() : Date.now();
      return [...outbox.values()].filter((o) => {
        if (o.status !== 'PENDING' || !o.payload || o.next_attempt_at > now) return false;
        if (isPredecessorFailed(o.operation_id, o.task_type)) {
          return false;
        }
        return isPredecessorCompleted(o.operation_id, o.task_type);
      });
    },
    async cancelOutboxItem({ outboxId, reasonMessage = 'OUTBOX_CANCELLED' }) {
      const row = outbox.get(outboxId);
      if (!row || row.status !== 'PENDING') return null;
      row.status = 'CANCELLED';
      row.payload = null;
      row.last_error = reasonMessage;
      return row;
    },
    async markOutboxDispatched({ outboxId, operationId, ownerId, taskId }) {
      const row = outbox.get(outboxId);
      const operation = operations.get(operationId);
      if (!row || !operation || operation.owner_id !== ownerId || row.status !== 'PENDING') return null;
      if (!isPredecessorCompleted(operationId, row.task_type)) {
        throw Object.assign(new Error(`A tarefa ${row.task_type} só pode ser despachada após conclusão do predecessor.`), { statusCode: 409 });
      }
      row.status = 'DISPATCHED';
      row.payload = null;
      const delivery = deliveries.get(taskId);
      if (delivery && delivery.status === 'PENDING') {
        delivery.status = 'QUEUED';
        delivery.queued_at = new Date().toISOString();
        events.push({ operation_id: operationId, stage: delivery.task_type, event_type: 'DELIVERY_QUEUED', from_status: 'PENDING', to_status: 'QUEUED', reason_code: 'ENQUEUED', task_id: taskId, created_at: new Date().toISOString() });
      }
      syncOperation(operation);
      return { operation };
    },
    async markOutboxFailed({ outboxId, errorMessage, retryDelayMs = 5000 }) {
      const row = outbox.get(outboxId);
      if (!row || row.status !== 'PENDING') return null;
      row.attempts += 1;
      row.last_error = errorMessage;
      row.last_retry_delay_ms = retryDelayMs;
      row.next_attempt_at = (clock ? clock() : Date.now()) + retryDelayMs;
      return row;
    },
    async recordDeliveryTransition({ operationId, ownerId, deviceId, taskId, taskType, status, attemptNumber = 0, leaseId = null, reasonCode = null, failureClass = null }) {
      const operation = operations.get(operationId);
      const delivery = deliveries.get(taskId);
      if (!operation || operation.owner_id !== ownerId || !delivery || delivery.device_id !== deviceId) return null;
      if (['COMPLETED', 'FAILED'].includes(delivery.status)) return { operation, delivery, ignored: true };
      const currentAttempt = delivery.attempt_count;
      if (attemptNumber < currentAttempt) return { operation, delivery, ignored: true };
      if (attemptNumber === currentAttempt && (STATUS_RANK[status] ?? -1) <= (STATUS_RANK[delivery.status] ?? -1)) {
        return { operation, delivery, ignored: true };
      }
      const prev = delivery.status;
      delivery.status = status;
      delivery.attempt_count = Math.max(delivery.attempt_count, attemptNumber);
      delivery.active_lease_id = ['CLAIMED', 'RECEIVED'].includes(status) ? leaseId : null;
      if (status !== 'PENDING' && !delivery.queued_at) delivery.queued_at = new Date().toISOString();
      if (status === 'CLAIMED') delivery.claimed_at = new Date().toISOString();
      if (status === 'RECEIVED' && !delivery.received_at) delivery.received_at = new Date().toISOString();
      if (status === 'COMPLETED') delivery.completed_at = new Date().toISOString();
      if (status === 'FAILED') delivery.failed_at = new Date().toISOString();
      if (['RETRYING', 'FAILED'].includes(status)) delivery.last_error_code = reasonCode;
      events.push({ operation_id: operationId, stage: taskType, event_type: `DELIVERY_${status}`, from_status: prev, to_status: status, reason_code: reasonCode || status, task_id: taskId, created_at: new Date().toISOString() });
      if (['COMPLETED', 'RETRYING', 'FAILED'].includes(status) && attemptNumber >= 1) {
        attempts.push({ operation_id: operationId, stage: taskType, attempt_number: attemptNumber, outcome: status === 'COMPLETED' ? 'SUCCESS' : (status === 'RETRYING' ? 'TRANSIENT_FAILURE' : 'DEFINITIVE_FAILURE'), failure_class: failureClass, reason_code: reasonCode });
      }
      if (taskType === 'OPERATION_STAGE_O2' && status === 'FAILED') {
        for (const row of outbox.values()) {
          if (row.operation_id === operationId && row.owner_id === ownerId && row.task_type === 'OPERATION_ACCOUNT_PHONE' && row.status === 'PENDING') {
            row.status = 'CANCELLED';
            row.payload = null;
            row.last_error = 'PREDECESSOR_O2_FAILED';
          }
        }
      }
      syncOperation(operation, reasonCode);
      return { operation, delivery, ignored: false };
    },
    async listForOwner(ownerId) { return [...operations.values()].filter((o) => o.owner_id === ownerId); },
    async listForScope(ownerId) { return [...operations.values()].filter((o) => !ownerId || o.owner_id === ownerId); },
    async summaryForScope(ownerId) {
      const summary = {};
      for (const op of operations.values()) {
        if (!ownerId || op.owner_id === ownerId) summary[op.status] = (summary[op.status] || 0) + 1;
      }
      return summary;
    },
    async eventsForOwner(id, ownerId) {
      const op = operations.get(id);
      if (!op || op.owner_id !== ownerId) return [];
      return events.filter((e) => e.operation_id === id);
    },
    async deleteDataForOwner(id, ownerId) {
      const op = operations.get(id);
      if (!op || op.owner_id !== ownerId || (!op.operational_data && !op.operational_data_encrypted)) return null;
      op.operational_data = null; op.operational_data_encrypted = null; op.operational_data_deleted_at = new Date().toISOString();
      return { id, operational_data_deleted_at: op.operational_data_deleted_at };
    }
  };

  const userRepository = {
    async findActiveApiKeyByPrefix(prefix) {
      return [...apiKeys.values()].filter((k) => k.key_prefix === prefix && k.status === 'ACTIVE').map((k) => ({ ...k, user_status: users.get(k.user_id).status, name: users.get(k.user_id).name, email: users.get(k.user_id).email, role: users.get(k.user_id).role }));
    },
    async getSettings(userId) { return settings.get(userId) || {}; }
  };

  const deviceRepository = {
    async listForUser(user) { return [...devices.values()].filter((d) => d.owner_id === user.id); },
    async findForOwner(id, ownerId) { const d = devices.get(id); return d && d.owner_id === ownerId ? d : null; },
    async findByCredentialHash(hash) { return [...devices.values()].find((d) => d.credential_hash === hash) || null; }
  };

  const transactionRepository = { async findForUser() { return null; } };
  const auditRepository = { async record(entry) { audits.push(entry); } };
  const queue = createInMemoryDeviceTaskQueue({ clock, leaseMs, retryDelayMs, maxAttempts });
  const deviceTaskService = createDeviceTaskService({ queue, deviceRepository, transactionRepository, integrationOperationRepository, auditRepository });
  const integrationOperationService = createIntegrationOperationService({ integrationOperationRepository, deviceRepository, deviceTaskService, userRepository });

  function addAccount(id, { emolaNumber, status = 'ACTIVE' } = {}) {
    users.set(id, { id, name: `Account ${id}`, email: `${id}@example.com`, role: 'MERCHANT', status });
    if (emolaNumber) settings.set(id, { emola_number: emolaNumber });
    const { apiKey: rawApiKey, keyPrefix, keySalt, keyHash } = createApiKey();
    const keyRecord = { id: `key-${seq++}`, user_id: id, key_prefix: keyPrefix, key_salt: keySalt, key_hash: keyHash, status: 'ACTIVE' };
    apiKeys.set(keyRecord.id, keyRecord);
    const deviceSecret = `secret-${id}-${seq}`;
    const device = { id: `device-${id}`, owner_id: id, external_reference: `ref-${id}`, display_name: `Android ${id}`, status: 'ACTIVE', credential_hash: hashCredential(deviceSecret) };
    devices.set(device.id, device);
    return { apiKey: rawApiKey, keyRecord, device, deviceSecret };
  }

  return {
    users, apiKeys, settings, devices, operations, deliveries, outbox, events, attempts, audits,
    integrationOperationRepository, userRepository, deviceRepository, transactionRepository, auditRepository,
    queue, deviceTaskService, integrationOperationService, addAccount
  };
}

test('cada campo aceita 500 caracteres e rejeita 501', () => {
  for (const [stage, field] of [['STAGE_1', 'N'], ['STAGE_1', 'S'], ['STAGE_2', 'O1'], ['STAGE_3', 'O2']]) {
    const body = stage === 'STAGE_1' ? { N: 'n', S: 's' } : { [field]: 'x'.repeat(500) };
    body[field] = 'x'.repeat(500);
    assert.equal(validateStagePayload(stage, body)[field], 'x'.repeat(500));
    assert.throws(() => validateStagePayload(stage, { ...body, [field]: 'x'.repeat(501) }), /500/);
  }
});

test('publica N/S juntos, O1 e O2 separadamente e o número somente depois de O2', async () => {
  const h = makeFullInMemoryHarness();
  const owner = { id: 'owner-1', role: 'MERCHANT' };
  h.addAccount('owner-1', { emolaNumber: '861234567' });
  const first = await h.integrationOperationService.stage1({ user: owner, apiKeyId: 'key-1', idempotencyKey: 'one', body: { N: '001', S: '02' } });
  assert.equal(first.status, 'WAITING_STAGE_2');
  assert.equal(h.queue._tasks.size, 1);

  const second = await h.integrationOperationService.stage2({ user: owner, operationId: first.operation_id, idempotencyKey: 'two', body: { O1: 'O1-val' } });
  assert.equal(second.status, 'WAITING_STAGE_3');
  // O1 should NOT be queued yet because N/S is not COMPLETED
  assert.equal(h.queue._tasks.size, 1);

  const third = await h.integrationOperationService.stage3({ user: owner, operationId: second.operation_id, idempotencyKey: 'three', body: { O2: 'O2-val' } });
  assert.equal(third.status, 'WAITING_DELIVERY');
  // O2 should NOT be queued yet because O1 is not COMPLETED
  assert.equal(third.stages.OPERATION_STAGE_O2.status, 'PENDING');
  assert.equal(third.stages.OPERATION_ACCOUNT_PHONE.status, 'PENDING');
  assert.equal(h.queue._tasks.size, 1);
  assert.deepEqual([...h.queue._tasks.values()].map((t) => t.taskType), ['OPERATION_STAGE_N_S']);

  // Idempotent replay before O2 completes must not dispatch PHONE or duplicate tasks
  await h.integrationOperationService.stage3({ user: owner, operationId: second.operation_id, idempotencyKey: 'three', body: { O2: 'O2-val' } });
  assert.equal(h.queue._tasks.size, 1);

  // Outbox reconciliation while O2 is not COMPLETED must NOT dispatch O1, O2, or PHONE
  await h.integrationOperationService.reconcileOutbox();
  assert.equal(h.queue._tasks.size, 1);

  // Claim and complete N/S -> only after N/S COMPLETED is O1 dispatched
  const dev = { id: h.devices.get('device-owner-1').id, ownerId: 'owner-1' };
  const tNS = await h.deviceTaskService.next(dev);
  assert.deepEqual(tNS.instruction, { N: '001', S: '02' });
  assert.equal(await h.deviceTaskService.next(dev), null);

  await h.deviceTaskService.received(dev, tNS);
  await h.deviceTaskService.completed(dev, { ...tNS, result: { status: 'COMPLETED' } });

  // Now O1 should be available
  await h.integrationOperationService.reconcileOutbox();
  assert.equal(h.queue._tasks.size, 2);
  const queuedAfterNS = [...h.queue._tasks.values()].map((t) => t.taskType);
  assert.ok(queuedAfterNS.includes('OPERATION_STAGE_O1'));

  const tO1 = await h.deviceTaskService.next(dev);
  assert.deepEqual(tO1.instruction, { O1: 'O1-val' });
  assert.equal(await h.deviceTaskService.next(dev), null);

  await h.deviceTaskService.received(dev, tO1);
  await h.deviceTaskService.completed(dev, { ...tO1, result: { status: 'COMPLETED' } });

  // Now O2 should be available
  await h.integrationOperationService.reconcileOutbox();
  assert.equal(h.queue._tasks.size, 3);
  const queuedAfterO1 = [...h.queue._tasks.values()].map((t) => t.taskType);
  assert.ok(queuedAfterO1.includes('OPERATION_STAGE_O2'));

  const tO2 = await h.deviceTaskService.next(dev);
  assert.deepEqual(tO2.instruction, { O2: 'O2-val' });
  assert.equal(await h.deviceTaskService.next(dev), null);

  await h.deviceTaskService.received(dev, tO2);
  await h.deviceTaskService.completed(dev, { ...tO2, result: { status: 'COMPLETED' } });

  // Now PHONE should be available
  await h.integrationOperationService.reconcileOutbox();
  assert.equal(h.queue._tasks.size, 4);
  const queuedTasks = [...h.queue._tasks.values()];
  assert.deepEqual(queuedTasks.map((t) => t.taskType).sort(), ['OPERATION_STAGE_N_S', 'OPERATION_STAGE_O1', 'OPERATION_STAGE_O2', 'OPERATION_ACCOUNT_PHONE'].sort());
  const phoneTask = queuedTasks.find((t) => t.taskType === 'OPERATION_ACCOUNT_PHONE');
  assert.deepEqual(phoneTask.instruction, { phoneNumber: '861234567' });
  assert.notEqual(tNS.taskId, tO1.taskId);

  // Idempotent replay after O2 completion does not duplicate tasks
  await h.integrationOperationService.stage3({ user: owner, operationId: second.operation_id, idempotencyKey: 'three', body: { O2: 'O2-val' } });
  assert.equal(h.queue._tasks.size, 4);
});

test('O2 e PHONE mantêm estados independentes e operação só fica COMPLETED após todas as 4 entregas', async () => {
  const h = makeFullInMemoryHarness();
  const { apiKey, deviceSecret } = h.addAccount('owner-1', { emolaNumber: '871112233' });
  const app = createApp({
    userRepository: h.userRepository,
    deviceRepository: h.deviceRepository,
    transactionRepository: h.transactionRepository,
    integrationOperationRepository: h.integrationOperationRepository,
    auditRepository: h.auditRepository,
    deviceTaskQueue: h.queue,
    queue: h.queue,
    deviceTaskService: h.deviceTaskService,
    integrationOperationService: h.integrationOperationService
  });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const apiHeaders = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
  const devHeaders = { authorization: `Device ${deviceSecret}`, 'content-type': 'application/json' };

  try {
    const s1 = await (await fetch(`${baseUrl}/api/integrations/operations`, { method: 'POST', headers: { ...apiHeaders, 'idempotency-key': 'k1' }, body: JSON.stringify({ N: '0009', S: '0010' }) })).json();
    const opId = s1.operation_id;
    await fetch(`${baseUrl}/api/integrations/operations/${opId}/stage-2`, { method: 'POST', headers: { ...apiHeaders, 'idempotency-key': 'k2' }, body: JSON.stringify({ O1: '0011' }) });
    const s3 = await (await fetch(`${baseUrl}/api/integrations/operations/${opId}/stage-3`, { method: 'POST', headers: { ...apiHeaders, 'idempotency-key': 'k3' }, body: JSON.stringify({ O2: '0012' }) })).json();

    assert.equal(s3.status, 'WAITING_DELIVERY');
    assert.equal(s3.intake.all_received, true);
    // Only N/S should be queued initially
    assert.equal(s3.delivery_summary.queued, 1);
    assert.equal(s3.delivery_summary.pending, 3);

    // Claim N/S (only available task)
    const nsTaskResp = await (await fetch(`${baseUrl}/api/device/tasks/next`, { headers: devHeaders })).json();
    const nsTask = nsTaskResp.task;
    assert.equal(nsTask.taskType, 'OPERATION_STAGE_N_S');
    assert.equal((await (await fetch(`${baseUrl}/api/device/tasks/next`, { headers: devHeaders })).json()).task, null);

    // Complete N/S
    await fetch(`${baseUrl}/api/device/tasks/${nsTask.taskId}/received`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: nsTask.leaseId }) });
    await fetch(`${baseUrl}/api/device/tasks/${nsTask.taskId}/completed`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: nsTask.leaseId, result: { status: 'COMPLETED' } }) });

    // Reconcile to dispatch O1
    await h.integrationOperationService.reconcileOutbox();

    // Claim O1 (now available)
    const o1TaskResp = await (await fetch(`${baseUrl}/api/device/tasks/next`, { headers: devHeaders })).json();
    const o1Task = o1TaskResp.task;
    assert.equal(o1Task.taskType, 'OPERATION_STAGE_O1');
    assert.equal((await (await fetch(`${baseUrl}/api/device/tasks/next`, { headers: devHeaders })).json()).task, null);

    // Complete O1
    await fetch(`${baseUrl}/api/device/tasks/${o1Task.taskId}/received`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: o1Task.leaseId }) });
    await fetch(`${baseUrl}/api/device/tasks/${o1Task.taskId}/completed`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: o1Task.leaseId, result: { status: 'COMPLETED' } }) });

    // Reconcile to dispatch O2
    await h.integrationOperationService.reconcileOutbox();

    // Claim O2 (now available)
    const o2TaskResp = await (await fetch(`${baseUrl}/api/device/tasks/next`, { headers: devHeaders })).json();
    const o2Task = o2TaskResp.task;
    assert.equal(o2Task.taskType, 'OPERATION_STAGE_O2');
    assert.equal((await (await fetch(`${baseUrl}/api/device/tasks/next`, { headers: devHeaders })).json()).task, null);

    // Confirm O2 RECEIVED -> PHONE is still PENDING until O2 is COMPLETED
    const o2Recv = await fetch(`${baseUrl}/api/device/tasks/${o2Task.taskId}/received`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: o2Task.leaseId }) });
    assert.equal(o2Recv.status, 200);
    const beforeO2Comp = await (await fetch(`${baseUrl}/api/integrations/operations/${opId}/status`, { headers: apiHeaders })).json();
    assert.equal(beforeO2Comp.stages.OPERATION_STAGE_O2.status, 'RECEIVED');
    assert.equal(beforeO2Comp.stages.OPERATION_ACCOUNT_PHONE.status, 'PENDING');

    // Complete O2 -> PHONE is unlocked and QUEUED, operation stays WAITING_DELIVERY
    const o2Comp = await fetch(`${baseUrl}/api/device/tasks/${o2Task.taskId}/completed`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: o2Task.leaseId, result: { status: 'COMPLETED' } }) });
    assert.equal(o2Comp.status, 200);

    const afterO2Comp = await (await fetch(`${baseUrl}/api/integrations/operations/${opId}/status`, { headers: apiHeaders })).json();
    assert.equal(afterO2Comp.status, 'WAITING_DELIVERY');
    assert.equal(afterO2Comp.stages.OPERATION_STAGE_O2.status, 'COMPLETED');
    assert.equal(afterO2Comp.stages.OPERATION_ACCOUNT_PHONE.status, 'QUEUED');

    // Reconcile to dispatch PHONE
    await h.integrationOperationService.reconcileOutbox();

    // Claim, receive, and complete PHONE -> operation becomes COMPLETED!
    const phoneTaskResp = await (await fetch(`${baseUrl}/api/device/tasks/next`, { headers: devHeaders })).json();
    const phoneTask = phoneTaskResp.task;
    assert.equal(phoneTask.taskType, 'OPERATION_ACCOUNT_PHONE');
    await fetch(`${baseUrl}/api/device/tasks/${phoneTask.taskId}/received`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: phoneTask.leaseId }) });
    await fetch(`${baseUrl}/api/device/tasks/${phoneTask.taskId}/completed`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: phoneTask.leaseId, result: { status: 'COMPLETED' } }) });

    const finalStatus = await (await fetch(`${baseUrl}/api/integrations/operations/${opId}/status`, { headers: apiHeaders })).json();
    assert.equal(finalStatus.status, 'COMPLETED');
    assert.equal(finalStatus.delivery_summary.completed, 4);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('falha de PHONE não apaga conclusão de O2 e falha definitiva de O2 impede execução de PHONE', async () => {
  // Case A: O2 completed, PHONE unlocked and fails -> O2 stays COMPLETED, PHONE is FAILED
  const h1 = makeFullInMemoryHarness();
  const a1 = h1.addAccount('owner-1', { emolaNumber: '861112233' });
  const owner = { id: 'owner-1', role: 'MERCHANT' };
  const s1 = await h1.integrationOperationService.stage1({ user: owner, apiKeyId: a1.keyRecord.id, idempotencyKey: 'a1', body: { N: '1', S: '2' } });
  await h1.integrationOperationService.stage2({ user: owner, operationId: s1.operation_id, idempotencyKey: 'a2', body: { O1: '3' } });
  await h1.integrationOperationService.stage3({ user: owner, operationId: s1.operation_id, idempotencyKey: 'a3', body: { O2: '4' } });

  const dev = { id: a1.device.id, ownerId: 'owner-1' };
  // Complete N/S
  const tNS = await h1.deviceTaskService.next(dev);
  await h1.deviceTaskService.received(dev, tNS);
  await h1.deviceTaskService.completed(dev, { ...tNS, result: { status: 'COMPLETED' } });
  await h1.integrationOperationService.reconcileOutbox();

  // Complete O1
  const tO1 = await h1.deviceTaskService.next(dev);
  await h1.deviceTaskService.received(dev, tO1);
  await h1.deviceTaskService.completed(dev, { ...tO1, result: { status: 'COMPLETED' } });
  await h1.integrationOperationService.reconcileOutbox();

  // Complete O2
  const tO2 = await h1.deviceTaskService.next(dev);
  await h1.deviceTaskService.received(dev, tO2);
  await h1.deviceTaskService.completed(dev, { ...tO2, result: { status: 'COMPLETED' } });
  await h1.integrationOperationService.reconcileOutbox();

  // Now PHONE is available
  const tPhone = await h1.deviceTaskService.next(dev);
  assert.equal(tPhone.taskType, 'OPERATION_ACCOUNT_PHONE');
  await h1.deviceTaskService.received(dev, tPhone);
  await h1.deviceTaskService.failed(dev, { ...tPhone, failureClass: 'DEFINITIVE', reasonCode: 'PHONE_INVALID' });

  const st1 = await h1.integrationOperationService.status(owner, s1.operation_id);
  assert.equal(st1.stages.OPERATION_STAGE_O2.status, 'COMPLETED');
  assert.equal(st1.stages.OPERATION_ACCOUNT_PHONE.status, 'FAILED');
  assert.equal(st1.stages.OPERATION_STAGE_N_S.status, 'COMPLETED');
  assert.equal(st1.stages.OPERATION_STAGE_O1.status, 'COMPLETED');
  assert.equal(st1.status, 'FAILED');
  assert.notEqual(tNS.taskId, tO1.taskId);

  // Case B: O2 fails definitively -> PHONE is NEVER dispatched or executed, and outbox cancels PHONE
  const h2 = makeFullInMemoryHarness();
  const a2 = h2.addAccount('owner-1', { emolaNumber: '871112233' });
  const op2 = await h2.integrationOperationService.stage1({ user: owner, apiKeyId: a2.keyRecord.id, idempotencyKey: 'b1', body: { N: '1', S: '2' } });
  await h2.integrationOperationService.stage2({ user: owner, operationId: op2.operation_id, idempotencyKey: 'b2', body: { O1: '3' } });
  await h2.integrationOperationService.stage3({ user: owner, operationId: op2.operation_id, idempotencyKey: 'b3', body: { O2: '4' } });
  const dev2 = { id: a2.device.id, ownerId: 'owner-1' };
  // Complete N/S
  const tNS2 = await h2.deviceTaskService.next(dev2);
  await h2.deviceTaskService.received(dev2, tNS2);
  await h2.deviceTaskService.completed(dev2, { ...tNS2, result: { status: 'COMPLETED' } });
  await h2.integrationOperationService.reconcileOutbox();

  // Complete O1
  const tO1_2 = await h2.deviceTaskService.next(dev2);
  await h2.deviceTaskService.received(dev2, tO1_2);
  await h2.deviceTaskService.completed(dev2, { ...tO1_2, result: { status: 'COMPLETED' } });
  await h2.integrationOperationService.reconcileOutbox();

  // Fail O2 definitively
  const o2_2 = await h2.deviceTaskService.next(dev2);
  await h2.deviceTaskService.received(dev2, o2_2);
  await h2.deviceTaskService.failed(dev2, { ...o2_2, failureClass: 'DEFINITIVE', reasonCode: 'O2_REJECTED' });
  await h2.integrationOperationService.reconcileOutbox();

  const st2 = await h2.integrationOperationService.status(owner, op2.operation_id);
  assert.equal(st2.stages.OPERATION_STAGE_O2.status, 'FAILED');
  assert.equal(st2.stages.OPERATION_ACCOUNT_PHONE.status, 'PENDING');
  assert.equal(st2.status, 'FAILED');
  assert.equal(await h2.deviceTaskService.next(dev2), null);
  const phoneOutbox = [...h2.outbox.values()].find((o) => o.operation_id === op2.operation_id && o.task_type === 'OPERATION_ACCOUNT_PHONE');
  assert.equal(phoneOutbox.status, 'CANCELLED');
});

test('segurança: API Key inválida/revogada, dispositivo revogado, isolamento entre contas e rejeição de seleção livre', async () => {
  const h = makeFullInMemoryHarness();
  const acc1 = h.addAccount('owner-1', { emolaNumber: '861111111' });
  const acc2 = h.addAccount('owner-2', { emolaNumber: '872222222' });
  const app = createApp({
    userRepository: h.userRepository,
    deviceRepository: h.deviceRepository,
    transactionRepository: h.transactionRepository,
    integrationOperationRepository: h.integrationOperationRepository,
    auditRepository: h.auditRepository,
    deviceTaskQueue: h.queue,
    queue: h.queue,
    deviceTaskService: h.deviceTaskService,
    integrationOperationService: h.integrationOperationService
  });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Invalid API key
    const invalidRes = await fetch(`${baseUrl}/api/integrations/operations`, {
      method: 'POST',
      headers: { authorization: 'Bearer pnx_live_invalid', 'idempotency-key': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ N: '1', S: '2' })
    });
    assert.equal(invalidRes.status, 401);

    // 2. Client tries to pick another deviceId / ownerId / phoneNumber -> rejected 400
    const extraField = await fetch(`${baseUrl}/api/integrations/operations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${acc1.apiKey}`, 'idempotency-key': 's2', 'content-type': 'application/json' },
      body: JSON.stringify({ N: '1', S: '2', deviceId: acc2.device.id, ownerId: 'owner-2' })
    });
    assert.equal(extraField.status, 400);

    // 3. Valid operation on acc1
    const s1 = await (await fetch(`${baseUrl}/api/integrations/operations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${acc1.apiKey}`, 'idempotency-key': 's3', 'content-type': 'application/json' },
      body: JSON.stringify({ N: '1', S: '2' })
    })).json();
    await fetch(`${baseUrl}/api/integrations/operations/${s1.operation_id}/stage-2`, {
      method: 'POST',
      headers: { authorization: `Bearer ${acc1.apiKey}`, 'idempotency-key': 's4', 'content-type': 'application/json' },
      body: JSON.stringify({ O1: '3' })
    });

    // Client tries to override phoneNumber in stage-3 -> rejected 400
    const overridePhone = await fetch(`${baseUrl}/api/integrations/operations/${s1.operation_id}/stage-3`, {
      method: 'POST',
      headers: { authorization: `Bearer ${acc1.apiKey}`, 'idempotency-key': 's5-bad', 'content-type': 'application/json' },
      body: JSON.stringify({ O2: '4', phoneNumber: '872222222' })
    });
    assert.equal(overridePhone.status, 400);

    // Cross-account access to operation
    const crossOp = await fetch(`${baseUrl}/api/integrations/operations/${s1.operation_id}/status`, {
      headers: { authorization: `Bearer ${acc2.apiKey}` }
    });
    assert.equal(crossOp.status, 404);

    // Complete stage-3 for acc1
    await fetch(`${baseUrl}/api/integrations/operations/${s1.operation_id}/stage-3`, {
      method: 'POST',
      headers: { authorization: `Bearer ${acc1.apiKey}`, 'idempotency-key': 's5', 'content-type': 'application/json' },
      body: JSON.stringify({ O2: '4' })
    });
    assert.equal([...h.queue._tasks.values()].some((t) => t.taskType === 'OPERATION_ACCOUNT_PHONE'), false);

    // Complete N/S, O1, O2 sequentially to unlock PHONE
    const devHeaders = { authorization: `Device ${acc1.deviceSecret}`, 'content-type': 'application/json' };
    
    // Complete N/S
    const nsTask = (await (await fetch(`${baseUrl}/api/device/tasks/next`, { headers: devHeaders })).json()).task;
    assert.equal(nsTask.taskType, 'OPERATION_STAGE_N_S');
    await fetch(`${baseUrl}/api/device/tasks/${nsTask.taskId}/received`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: nsTask.leaseId }) });
    await fetch(`${baseUrl}/api/device/tasks/${nsTask.taskId}/completed`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: nsTask.leaseId, result: { status: 'COMPLETED' } }) });
    await h.integrationOperationService.reconcileOutbox();

    // Complete O1
    const o1Task = (await (await fetch(`${baseUrl}/api/device/tasks/next`, { headers: devHeaders })).json()).task;
    assert.equal(o1Task.taskType, 'OPERATION_STAGE_O1');
    await fetch(`${baseUrl}/api/device/tasks/${o1Task.taskId}/received`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: o1Task.leaseId }) });
    await fetch(`${baseUrl}/api/device/tasks/${o1Task.taskId}/completed`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: o1Task.leaseId, result: { status: 'COMPLETED' } }) });
    await h.integrationOperationService.reconcileOutbox();

    // Complete O2
    const o2Task = (await (await fetch(`${baseUrl}/api/device/tasks/next`, { headers: devHeaders })).json()).task;
    assert.equal(o2Task.taskType, 'OPERATION_STAGE_O2');
    await fetch(`${baseUrl}/api/device/tasks/${o2Task.taskId}/received`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: o2Task.leaseId }) });
    await fetch(`${baseUrl}/api/device/tasks/${o2Task.taskId}/completed`, { method: 'POST', headers: devHeaders, body: JSON.stringify({ leaseId: o2Task.leaseId, result: { status: 'COMPLETED' } }) });
    await h.integrationOperationService.reconcileOutbox();

    // Now PHONE should be available
    const phoneTask = [...h.queue._tasks.values()].find((t) => t.taskType === 'OPERATION_ACCOUNT_PHONE');
    assert.ok(phoneTask);
    assert.equal(phoneTask.instruction.phoneNumber, '861111111');
    assert.equal(phoneTask.ownerId, 'owner-1');
    assert.equal(phoneTask.deviceId, acc1.device.id);

    // Cross-account device cannot poll or confirm acc1's tasks
    const dev2Next = await (await fetch(`${baseUrl}/api/device/tasks/next`, {
      headers: { authorization: `Device ${acc2.deviceSecret}` }
    })).json();
    assert.equal(dev2Next.task, null);

    const dev1Next = await (await fetch(`${baseUrl}/api/device/tasks/next`, {
      headers: { authorization: `Device ${acc1.deviceSecret}` }
    })).json();
    const dev2Confirm = await fetch(`${baseUrl}/api/device/tasks/${dev1Next.task.taskId}/received`, {
      method: 'POST',
      headers: { authorization: `Device ${acc2.deviceSecret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ leaseId: dev1Next.task.leaseId })
    });
    assert.equal(dev2Confirm.status, 404);

    // Revoked device rejected with 401
    acc1.device.status = 'REVOKED';
    const revokedDev = await fetch(`${baseUrl}/api/device/tasks/next`, {
      headers: { authorization: `Device ${acc1.deviceSecret}` }
    });
    assert.equal(revokedDev.status, 401);

    // Revoked API Key rejected with 401
    acc1.keyRecord.status = 'REVOKED';
    const revokedKey = await fetch(`${baseUrl}/api/integrations/operations/${s1.operation_id}/status`, {
      headers: { authorization: `Bearer ${acc1.apiKey}` }
    });
    assert.equal(revokedKey.status, 401);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('falha entre gravação e encaminhamento recupera via Outbox sem duplicação e reinício do worker sincroniza leases expirados', async () => {
  let now = 10_000;
  const h = makeFullInMemoryHarness({ clock: () => now, leaseMs: 100, retryDelayMs: 50, maxAttempts: 2 });
  const acc = h.addAccount('owner-1', { emolaNumber: '861234567' });
  const owner = { id: 'owner-1', role: 'MERCHANT' };

  // First complete N/S and O1 so that O2 can be enqueued
  const s1 = await h.integrationOperationService.stage1({ user: owner, apiKeyId: acc.keyRecord.id, idempotencyKey: 'r1', body: { N: '1', S: '2' } });
  await h.integrationOperationService.stage2({ user: owner, operationId: s1.operation_id, idempotencyKey: 'r2', body: { O1: '3' } });

  // Complete N/S
  const dev = { id: acc.device.id, ownerId: 'owner-1' };
  const tNS = await h.deviceTaskService.next(dev);
  await h.deviceTaskService.received(dev, tNS);
  await h.deviceTaskService.completed(dev, { ...tNS, result: { status: 'COMPLETED' } });
  await h.integrationOperationService.reconcileOutbox();

  // Complete O1
  const tO1 = await h.deviceTaskService.next(dev);
  await h.deviceTaskService.received(dev, tO1);
  await h.deviceTaskService.completed(dev, { ...tO1, result: { status: 'COMPLETED' } });
  await h.integrationOperationService.reconcileOutbox();

  // Now inject transient enqueue failure for OPERATION_STAGE_O2 after PG commit
  let failO2Once = true;
  const origEnqueue = h.deviceTaskService.enqueue;
  h.deviceTaskService.enqueue = async (input) => {
    if (failO2Once && input.taskType === 'OPERATION_STAGE_O2') {
      failO2Once = false;
      throw Object.assign(new Error('redis down'), { statusCode: 503 });
    }
    return origEnqueue(input);
  };

  // Submit stage 3 - this should fail because O2 enqueue fails
  await assert.rejects(() => h.integrationOperationService.stage3({ user: owner, operationId: s1.operation_id, idempotencyKey: 'r3', body: { O2: '4' } }), /redis down/);

  // O2 and PHONE are still PENDING in outbox with progressive backoff (NOT retryDelayMs=0 and NOT marked FAILED)
  const midStatus = await h.integrationOperationService.status(owner, s1.operation_id);
  assert.equal(midStatus.stages.OPERATION_STAGE_O2.status, 'PENDING');
  assert.equal(midStatus.stages.OPERATION_ACCOUNT_PHONE.status, 'PENDING');
  assert.equal(h.queue._tasks.size, 2); // N/S and O1 are COMPLETED, not in queue
  const o2Outbox = [...h.outbox.values()].find((o) => o.operation_id === s1.operation_id && o.task_type === 'OPERATION_STAGE_O2');
  assert.equal(o2Outbox.attempts, 1);
  assert.equal(o2Outbox.last_retry_delay_ms, 5000);

  // Worker before backoff elapses does NOT retry immediately; after backoff elapses it dispatches O2 (and still keeps PHONE PENDING)
  const earlyWorker = startDeviceTaskWorker({
    queue: h.queue,
    deviceTaskService: h.deviceTaskService,
    integrationOperationService: h.integrationOperationService,
    intervalMs: 60_000
  });
  await earlyWorker.ready;
  await earlyWorker.stop();
  assert.equal(h.queue._tasks.size, 2);

  now += 5000;
  const worker = startDeviceTaskWorker({
    queue: h.queue,
    deviceTaskService: h.deviceTaskService,
    integrationOperationService: h.integrationOperationService,
    intervalMs: 60_000
  });
  await worker.ready;
  await worker.stop();

  assert.equal(h.queue._tasks.size, 3); // N/S, O1, O2 (O2 now queued)
  const afterOutbox = await h.integrationOperationService.status(owner, s1.operation_id);
  assert.equal(afterOutbox.stages.OPERATION_STAGE_O2.status, 'QUEUED');
  assert.equal(afterOutbox.stages.OPERATION_ACCOUNT_PHONE.status, 'PENDING');

  // Now simulate lease expiration + delayed confirmation + maxAttempts limit across worker restart
  const firstClaim = await h.deviceTaskService.next(dev); // O2 attempt 1
  now += 120; // lease expired at 10_100, backoff 50ms -> available at 10_150

  // Delayed confirmation from attempt 1 must be rejected!
  await assert.rejects(() => h.deviceTaskService.received(dev, firstClaim), /lease/i);

  now += 50; // now = 10_170 -> ready for attempt 2
  const worker2 = startDeviceTaskWorker({
    queue: h.queue,
    deviceTaskService: h.deviceTaskService,
    integrationOperationService: h.integrationOperationService,
    intervalMs: 60_000
  });
  await worker2.ready;
  await worker2.stop();

  const afterRetrySync = await h.integrationOperationService.status(owner, s1.operation_id);
  assert.equal(afterRetrySync.stages.OPERATION_STAGE_O2.status, 'RETRYING');
  assert.equal(afterRetrySync.stages.OPERATION_STAGE_O2.last_error_code, 'LEASE_EXPIRED');

  // Claim attempt 2 (maxAttempts defaults to 3) -> expire -> exponential backoff (100ms) -> RETRYING
  const secondClaim = await h.deviceTaskService.next(dev);
  assert.equal(secondClaim.attemptNumber, 2);
  now += 120;
  const worker3 = startDeviceTaskWorker({
    queue: h.queue,
    deviceTaskService: h.deviceTaskService,
    integrationOperationService: h.integrationOperationService,
    intervalMs: 60_000
  });
  await worker3.ready;
  await worker3.stop();

  const afterAttempt2 = await h.integrationOperationService.status(owner, s1.operation_id);
  assert.equal(afterAttempt2.stages.OPERATION_STAGE_O2.status, 'RETRYING');
  // Cannot claim before exponential backoff (100ms) elapses, and PHONE is not available because O2 not completed
  assert.equal(await h.deviceTaskService.next(dev), null);
  // Advance past 100ms backoff and claim attempt 3
  now += 150;
  const thirdClaim = await h.deviceTaskService.next(dev); // O2 attempt 3
  assert.equal(thirdClaim.taskId, `${s1.operation_id}:OPERATION_STAGE_O2`);
  assert.equal(thirdClaim.attemptNumber, 3);
  now += 150;
  const worker4 = startDeviceTaskWorker({
    queue: h.queue,
    deviceTaskService: h.deviceTaskService,
    integrationOperationService: h.integrationOperationService,
    intervalMs: 60_000
  });
  await worker4.ready;
  await worker4.stop();

  const afterExhausted = await h.integrationOperationService.status(owner, s1.operation_id);
  assert.equal(afterExhausted.stages.OPERATION_STAGE_O2.status, 'FAILED');
  assert.equal(afterExhausted.stages.OPERATION_STAGE_O2.attempt_count, 3);
  assert.equal(afterExhausted.status, 'FAILED');
  // PHONE should still not be available because O2 failed definitively
  assert.equal(await h.deviceTaskService.next(dev), null);
});

test('dados históricos AES continuam legíveis enquanto novos registos usam JSONB sem cifra', async () => {
  process.env.OPERATIONS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const h = makeFullInMemoryHarness();
  const acc = h.addAccount('owner-1', { emolaNumber: '861234567' });
  const owner = { id: 'owner-1', role: 'MERCHANT' };

  // Simulate historical encrypted operation at STAGE_1
  const legacyEncrypted = encryptOperationalData({ N: '000777', S: '08' });
  h.operations.set('legacy-op', {
    id: 'legacy-op',
    owner_id: 'owner-1',
    device_id: acc.device.id,
    status: 'WAITING_STAGE_2',
    operational_data: null,
    operational_data_encrypted: legacyEncrypted
  });
  h.deliveries.set('legacy-op:OPERATION_STAGE_N_S', {
    id: 'del-legacy',
    operation_id: 'legacy-op',
    owner_id: 'owner-1',
    device_id: acc.device.id,
    task_id: 'legacy-op:OPERATION_STAGE_N_S',
    task_type: 'OPERATION_STAGE_N_S',
    status: 'QUEUED',
    attempt_count: 0
  });

  await h.integrationOperationService.stage2({ user: owner, operationId: 'legacy-op', idempotencyKey: 'leg-2', body: { O1: 'O1-new' } });
  const storedLegacy = h.operations.get('legacy-op');
  assert.deepEqual(storedLegacy.operational_data, { N: '000777', S: '08', O1: 'O1-new' });
  assert.deepEqual(decryptOperationalData(legacyEncrypted), { N: '000777', S: '08' });

  // Brand-new operation stores plain JSONB without operational_data_encrypted
  const fresh = await h.integrationOperationService.stage1({ user: owner, apiKeyId: acc.keyRecord.id, idempotencyKey: 'plain-1', body: { N: '0001', S: '02' } });
  const storedFresh = h.operations.get(fresh.operation_id);
  assert.deepEqual(storedFresh.operational_data, { N: '0001', S: '02' });
  assert.equal(storedFresh.operational_data_encrypted, undefined);
});
