const test = require('node:test');
const assert = require('node:assert/strict');
const { validateStagePayload } = require('../src/domain/integrationOperationContracts');
const { createIntegrationOperationService } = require('../src/services/integrationOperationService');
const { createDeviceTaskService } = require('../src/services/deviceTaskService');

function fixture() {
  const operations = new Map();
  const requests = new Map();
  let sequence = 1;
  const tasks = []; const taskIds = new Set();
  const repository = {
    async createStage1(input) {
      const key = `${input.ownerId}:STAGE_1:${input.idempotencyKey}`;
      if (requests.has(key)) return { existing: { ...requests.get(key), ...operations.get(requests.get(key).operation_id) } };
      const operation = { id: `operation-${sequence++}`, owner_id: input.ownerId, device_id: input.deviceId, status: 'WAITING_STAGE_2', operational_data: input.data };
      operations.set(operation.id, operation); requests.set(key, { operation_id: operation.id, payload_fingerprint: input.requestFingerprint });
      return { created: operation };
    },
    async getForOwner(id, ownerId) { const operation = operations.get(id); return operation?.owner_id === ownerId ? operation : null; },
    async advanceStage(input) {
      const key = `${input.ownerId}:${input.stage}:${input.idempotencyKey}`;
      if (requests.has(key)) return { existing: { ...requests.get(key), ...operations.get(requests.get(key).operation_id) } };
      const operation = operations.get(input.operationId);
      if (!operation || operation.owner_id !== input.ownerId) throw Object.assign(new Error('Operação não encontrada.'), { statusCode: 404 });
      if (operation.status !== input.expectedStatus) throw Object.assign(new Error('Estado inválido.'), { statusCode: 409 });
      operation.status = input.nextStatus; operation.operational_data = input.data;
      requests.set(key, { operation_id: operation.id, payload_fingerprint: input.requestFingerprint });
      return { created: operation };
    },
    async markDelivery() {}
  };
  const deviceRepository = { async listForUser(user) { return user.id === 'owner-1' ? [{ id: 'device-1', status: 'ACTIVE' }] : []; } };
  const userRepository = { async getSettings() { return { emola_number: '861234567' }; } };
  const deviceTaskService = { async enqueue(input) { if (taskIds.has(input.taskId)) return { taskId: input.taskId }; taskIds.add(input.taskId); tasks.push(input); return { taskId: input.taskId }; } };
  const service = createIntegrationOperationService({ integrationOperationRepository: repository, deviceRepository, userRepository, deviceTaskService });
  return { service, tasks };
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
  const { service, tasks } = fixture(); const user = { id: 'owner-1', role: 'MERCHANT' };
  const first = await service.stage1({ user, apiKeyId: 'key-1', idempotencyKey: 'one', body: { N: 'N', S: 'S' } });
  assert.equal(tasks.length, 1); assert.deepEqual(tasks[0].instruction, { N: 'N', S: 'S' });
  const second = await service.stage2({ user, operationId: first.operation_id, idempotencyKey: 'two', body: { O1: 'O1' } });
  assert.equal(tasks.length, 2); assert.deepEqual(tasks[1].instruction, { O1: 'O1' });
  await service.stage3({ user, operationId: second.operation_id, idempotencyKey: 'three', body: { O2: 'O2' } });
  assert.equal(tasks.length, 4); assert.deepEqual(tasks[2].instruction, { O2: 'O2' }); assert.deepEqual(tasks[3].instruction, { phoneNumber: '861234567' });
  await service.stage3({ user, operationId: second.operation_id, idempotencyKey: 'three', body: { O2: 'O2' } });
  assert.equal(tasks.length, 4);
});

test('confirmações Android atualizam a entrega sem permitir outra conta', async () => {
  const delivery = [];
  const queue = {
    async enqueue(input) { return { taskId: 'task-1', ...input }; },
    async receive(input) { return { taskId: input.taskId, ownerId: input.ownerId, operationId: 'operation-1', taskType: 'OPERATION_STAGE_N_S' }; },
    async complete(input) { return { taskId: input.taskId, ownerId: input.ownerId, operationId: 'operation-1', taskType: 'OPERATION_STAGE_N_S' }; },
    async fail(input) { return { task: { taskId: input.taskId, ownerId: input.ownerId, operationId: 'operation-1', taskType: 'OPERATION_STAGE_N_S', result: { reasonCode: 'TIMEOUT' } }, retryScheduled: true }; }
  };
  const taskService = createDeviceTaskService({
    queue,
    deviceRepository: { async findForOwner(id, ownerId) { return id === 'device-1' && ownerId === 'owner-1' ? { id, status: 'ACTIVE' } : null; } },
    transactionRepository: { async findForUser() { return null; } },
    integrationOperationRepository: {
      async getForOwner(id, ownerId) { return id === 'operation-1' && ownerId === 'owner-1' ? { id } : null; },
      async markDelivery(id, ownerId, value) { delivery.push({ id, ownerId, ...value }); }
    }
  });
  await taskService.enqueue({ ownerId: 'owner-1', deviceId: 'device-1', operationId: 'operation-1', taskType: 'OPERATION_STAGE_N_S', instruction: { N: 'N', S: 'S' } });
  await taskService.received({ id: 'device-1', ownerId: 'owner-1' }, { taskId: 'task-1', leaseId: 'lease' });
  await taskService.completed({ id: 'device-1', ownerId: 'owner-1' }, { taskId: 'task-1', leaseId: 'lease', result: { status: 'COMPLETED' } });
  await taskService.failed({ id: 'device-1', ownerId: 'owner-1' }, { taskId: 'task-1', leaseId: 'lease', failureClass: 'TRANSIENT', reasonCode: 'TIMEOUT' });
  assert.deepEqual(delivery.map((item) => item.status), ['QUEUED', 'RECEIVED', 'COMPLETED', 'RETRYING']);
  await assert.rejects(() => taskService.enqueue({ ownerId: 'owner-2', deviceId: 'device-1', operationId: 'operation-1', taskType: 'OPERATION_STAGE_N_S', instruction: { N: 'N', S: 'S' } }), /Dispositivo não encontrado/);
});
