const crypto = require('node:crypto');
const { decryptOperationalData } = require('../security/operationalDataCrypto');
const {
  STAGE_STATES,
  DELIVERY_STATES,
  validateStagePayload,
  operationStatusLabel,
  summarizeDeliveries,
  operationError
} = require('../domain/integrationOperationContracts');

const STAGES = Object.freeze({
  STAGE_1: { expected: STAGE_STATES.WAITING_STAGE_1, next: STAGE_STATES.WAITING_STAGE_2, fields: ['N', 'S'] },
  STAGE_2: { expected: STAGE_STATES.WAITING_STAGE_2, next: STAGE_STATES.WAITING_STAGE_3, fields: ['O1'] },
  STAGE_3: { expected: STAGE_STATES.WAITING_STAGE_3, next: STAGE_STATES.WAITING_DELIVERY, fields: ['O2'] }
});

const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function stableFingerprint(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest(); }
function fingerprintsMatch(stored, expected) {
  const left = Buffer.from(stored || '');
  const right = Buffer.from(expected || '');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function normalizedIdempotencyKey(value) {
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY.test(value.trim())) throw operationError('Chave de idempotência inválida.');
  return value.trim();
}

function publicResponse(operation, message, deliveries = []) {
  const summary = summarizeDeliveries(deliveries, operation.status);
  return {
    success: true,
    operation_id: operation.id ?? operation.operation_id,
    status: operation.status,
    status_label: operationStatusLabel(operation.status),
    intake: summary.intake,
    deliveries: summary.deliveries,
    stages: summary.stages,
    delivery_summary: summary.delivery_summary,
    delivery_stage: summary.aggregate_delivery_stage ?? operation.delivery_stage ?? null,
    delivery_status: deliveries.length ? summary.aggregate_delivery_status : (operation.delivery_status ?? 'ASSOCIATED'),
    message
  };
}

function enrichOperationList(operations, deliveryRows) {
  const byOperation = new Map();
  for (const row of deliveryRows) {
    const list = byOperation.get(row.operation_id) || [];
    list.push(row);
    byOperation.set(row.operation_id, list);
  }
  return operations.map((operation) => {
    const deliveries = byOperation.get(operation.id) || [];
    const summary = summarizeDeliveries(deliveries, operation.status);
    return {
      ...operation,
      status_label: operationStatusLabel(operation.status),
      intake: summary.intake,
      deliveries: summary.deliveries,
      delivery_summary: summary.delivery_summary,
      delivery_stage: summary.aggregate_delivery_stage ?? operation.delivery_stage ?? null,
      delivery_status: deliveries.length ? summary.aggregate_delivery_status : (operation.delivery_status ?? 'ASSOCIATED')
    };
  });
}

function createIntegrationOperationService({ integrationOperationRepository, deviceRepository, deviceTaskService, userRepository }) {
  async function activeDevice(ownerId) {
    const devices = await deviceRepository.listForUser({ id: ownerId, role: 'MERCHANT' });
    const active = devices.filter((device) => device.status === 'ACTIVE');
    if (active.length !== 1) throw operationError('A conta deve ter exatamente um dispositivo autorizado ativo.', 409);
    return active[0];
  }

  async function loadDeliveries(operationId, ownerId) {
    if (typeof integrationOperationRepository.listDeliveriesForOperation === 'function') {
      return integrationOperationRepository.listDeliveriesForOperation(operationId, ownerId);
    }
    return [];
  }

  async function dispatchOutboxItem(row) {
    if (!deviceTaskService) return false;
    const deliveries = await loadDeliveries(row.operation_id, row.owner_id);
    const existingDelivery = deliveries.find((item) => item.task_id === row.task_id || item.task_type === row.task_type);
    if (existingDelivery && [DELIVERY_STATES.COMPLETED, DELIVERY_STATES.FAILED].includes(existingDelivery.status)) {
      await integrationOperationRepository.markOutboxDispatched({
        outboxId: row.id,
        operationId: row.operation_id,
        ownerId: row.owner_id,
        deviceId: row.device_id,
        taskId: row.task_id,
        taskType: row.task_type
      });
      return true;
    }

    if (!row.payload || typeof row.payload !== 'object') {
      await integrationOperationRepository.cancelOutboxItem?.({
        outboxId: row.id,
        reasonMessage: 'OUTBOX_EMPTY_PAYLOAD'
      });
      return false;
    }

    await deviceTaskService.enqueue({
      taskId: row.task_id,
      ownerId: row.owner_id,
      deviceId: row.device_id,
      operationId: row.operation_id,
      taskType: row.task_type,
      instruction: row.payload,
      fromOutbox: true
    });
    await integrationOperationRepository.markOutboxDispatched({
      outboxId: row.id,
      operationId: row.operation_id,
      ownerId: row.owner_id,
      deviceId: row.device_id,
      taskId: row.task_id,
      taskType: row.task_type
    });
    return true;
  }

  async function dispatchPendingForOperation(operationId, ownerId, fallbackTasks = []) {
    if (!deviceTaskService) return;
    if (typeof integrationOperationRepository.listPendingOutboxForOperation === 'function') {
      const pending = await integrationOperationRepository.listPendingOutboxForOperation(operationId, ownerId);
      for (const row of pending) {
        try {
          await dispatchOutboxItem(row);
        } catch (error) {
          await integrationOperationRepository.markOutboxFailed?.({
            outboxId: row.id,
            errorMessage: error.message,
            retryDelayMs: 0
          }).catch(() => undefined);
          throw Object.assign(new Error(error.message || 'Fila de entrega temporariamente indisponível; operação guardada para recuperação.'), {
            statusCode: error.statusCode || 503
          });
        }
      }
      return;
    }

    for (const item of fallbackTasks) {
      await deviceTaskService.enqueue(item);
      const op = await integrationOperationRepository.getForOwner(operationId, ownerId);
      if (op) { op.delivery_stage = item.taskType; op.delivery_status = 'QUEUED'; }
    }
  }

  async function stage1({ user, apiKeyId, idempotencyKey, body }) {
    idempotencyKey = normalizedIdempotencyKey(idempotencyKey);
    const data = validateStagePayload('STAGE_1', body);
    const device = await activeDevice(user.id);
    const requestFingerprint = stableFingerprint({ stage: 'STAGE_1', data });
    const result = await integrationOperationRepository.createStage1({
      ownerId: user.id,
      apiKeyId,
      deviceId: device.id,
      idempotencyKey,
      data,
      requestFingerprint
    });

    if (result.existing) {
      if (!fingerprintsMatch(result.existing.payload_fingerprint, requestFingerprint)) {
        throw operationError('A chave de idempotência já foi usada com dados diferentes.', 409);
      }
      await dispatchPendingForOperation(result.existing.id, user.id, [
        { taskId: `${result.existing.id}:OPERATION_STAGE_N_S`, ownerId: result.existing.owner_id, deviceId: device.id, operationId: result.existing.id, taskType: 'OPERATION_STAGE_N_S', instruction: data }
      ]);
      const fresh = (await integrationOperationRepository.getForOwner(result.existing.id, user.id)) || result.existing;
      const deliveries = await loadDeliveries(fresh.id, user.id);
      return publicResponse(fresh, 'Etapa 1 já recebida.', deliveries);
    }

    await dispatchPendingForOperation(result.created.id, user.id, [
      { taskId: `${result.created.id}:OPERATION_STAGE_N_S`, ownerId: result.created.owner_id, deviceId: device.id, operationId: result.created.id, taskType: 'OPERATION_STAGE_N_S', instruction: data }
    ]);
    const fresh = (await integrationOperationRepository.getForOwner(result.created.id, user.id)) || result.created;
    const deliveries = await loadDeliveries(fresh.id, user.id);
    return publicResponse(fresh, 'Etapa 1 recebida.', deliveries);
  }

  async function advance({ stage, user, operationId, idempotencyKey, body }) {
    idempotencyKey = normalizedIdempotencyKey(idempotencyKey);
    const definition = STAGES[stage];
    const data = validateStagePayload(stage, body);
    const current = await integrationOperationRepository.getForOwner(operationId, user.id);
    if (!current) throw operationError('Operação não encontrada.', 404);

    let phoneNumber = null;
    if (stage === 'STAGE_3') {
      const settings = current.delivery_phone ? null : await userRepository?.getSettings?.(user.id);
      phoneNumber = current.delivery_phone || settings?.emola_number;
      if (typeof phoneNumber !== 'string' || phoneNumber.length === 0) {
        throw operationError('A conta não tem número de telemóvel configurado.', 409);
      }
    }

    let stored = current.operational_data || current.operationalData || {};
    if (!Object.keys(stored).length && current.operational_data_encrypted) {
      stored = decryptOperationalData(current.operational_data_encrypted) || {};
    }
    const merged = { ...stored, ...data };
    const requestFingerprint = stableFingerprint({ stage, data });
    const result = await integrationOperationRepository.advanceStage({
      ownerId: user.id,
      operationId,
      stage,
      expectedStatus: definition.expected,
      nextStatus: definition.next,
      idempotencyKey,
      data: merged,
      phoneNumber,
      requestFingerprint
    });

    const taskType = stage === 'STAGE_2' ? 'OPERATION_STAGE_O1' : 'OPERATION_STAGE_O2';
    if (result.existing) {
      if (!fingerprintsMatch(result.existing.payload_fingerprint, requestFingerprint)) {
        throw operationError('A chave de idempotência já foi usada com dados diferentes.', 409);
      }
      const fallbackTasks = [
        { taskId: `${result.existing.id}:${taskType}`, ownerId: result.existing.owner_id, deviceId: result.existing.device_id, operationId: result.existing.id, taskType, instruction: data }
      ];
      if (stage === 'STAGE_3' && phoneNumber) {
        fallbackTasks.push({ taskId: `${result.existing.id}:OPERATION_ACCOUNT_PHONE`, ownerId: result.existing.owner_id, deviceId: result.existing.device_id, operationId: result.existing.id, taskType: 'OPERATION_ACCOUNT_PHONE', instruction: { phoneNumber } });
      }
      await dispatchPendingForOperation(result.existing.id, user.id, fallbackTasks);
      const fresh = (await integrationOperationRepository.getForOwner(result.existing.id, user.id)) || result.existing;
      const deliveries = await loadDeliveries(fresh.id, user.id);
      return publicResponse(fresh, `${stage === 'STAGE_2' ? 'Etapa 2' : 'Etapa 3'} já recebida.`, deliveries);
    }

    const fallbackTasks = [
      { taskId: `${result.created.id}:${taskType}`, ownerId: result.created.owner_id, deviceId: result.created.device_id, operationId: result.created.id, taskType, instruction: data }
    ];
    if (stage === 'STAGE_3' && phoneNumber) {
      fallbackTasks.push({ taskId: `${result.created.id}:OPERATION_ACCOUNT_PHONE`, ownerId: result.created.owner_id, deviceId: result.created.device_id, operationId: result.created.id, taskType: 'OPERATION_ACCOUNT_PHONE', instruction: { phoneNumber } });
    }
    await dispatchPendingForOperation(result.created.id, user.id, fallbackTasks);
    const fresh = (await integrationOperationRepository.getForOwner(result.created.id, user.id)) || result.created;
    const deliveries = await loadDeliveries(fresh.id, user.id);
    return publicResponse(
      fresh,
      stage === 'STAGE_2'
        ? 'Etapa 2 recebida e encaminhada.'
        : 'Etapa 3 recebida e encaminhada; aguarda confirmação do Android.',
      deliveries
    );
  }

  return {
    stage1,
    stage2(args) { return advance({ ...args, stage: 'STAGE_2' }); },
    stage3(args) { return advance({ ...args, stage: 'STAGE_3' }); },

    async reconcileOutbox({ limit = 50 } = {}) {
      if (!deviceTaskService || typeof integrationOperationRepository.listPendingOutbox !== 'function') {
        return { processed: 0, dispatched: 0, failed: 0 };
      }
      const pending = await integrationOperationRepository.listPendingOutbox(limit);
      let dispatched = 0;
      let failed = 0;
      for (const row of pending) {
        try {
          await dispatchOutboxItem(row);
          dispatched += 1;
        } catch (error) {
          failed += 1;
          await integrationOperationRepository.markOutboxFailed?.({
            outboxId: row.id,
            errorMessage: error.message,
            retryDelayMs: Math.min(5000 * (2 ** Math.min(row.attempts || 0, 4)), 60_000)
          }).catch(() => undefined);
        }
      }
      return { processed: pending.length, dispatched, failed };
    },

    async status(user, operationId) {
      const operation = await integrationOperationRepository.getForOwner(operationId, user.id);
      if (!operation) throw operationError('Operação não encontrada.', 404);
      const deliveries = await loadDeliveries(operationId, user.id);
      return publicResponse(operation, 'Estado da operação.', deliveries);
    },

    async list(user, filters) {
      const operations = await integrationOperationRepository.listForOwner(user.id, filters);
      if (typeof integrationOperationRepository.listDeliveriesForScope !== 'function' || !operations.length) {
        return operations;
      }
      const deliveryRows = await integrationOperationRepository.listDeliveriesForScope(operations.map((op) => op.id), user.id);
      return enrichOperationList(operations, deliveryRows);
    },

    async dashboard(user, filters) {
      const scope = user.role === 'ADMIN' ? null : user.id;
      const [operations, summary] = await Promise.all([
        integrationOperationRepository.listForScope(scope, filters),
        integrationOperationRepository.summaryForScope(scope)
      ]);
      if (typeof integrationOperationRepository.listDeliveriesForScope !== 'function' || !operations.length) {
        return { operations, summary };
      }
      const deliveryRows = await integrationOperationRepository.listDeliveriesForScope(operations.map((op) => op.id), scope);
      return { operations: enrichOperationList(operations, deliveryRows), summary };
    },

    async events(user, operationId) {
      const operation = await integrationOperationRepository.getForOwner(operationId, user.id);
      if (!operation) throw operationError('Operação não encontrada.', 404);
      return integrationOperationRepository.eventsForOwner(operationId, user.id);
    },

    async deleteData(user, operationId) {
      const operation = await integrationOperationRepository.getForOwner(operationId, user.id);
      if (!operation) throw operationError('Operação não encontrada.', 404);
      const deleted = await integrationOperationRepository.deleteDataForOwner(operationId, user.id);
      return {
        success: true,
        operation_id: operationId,
        status: operation.status,
        message: deleted ? 'Dados operacionais eliminados.' : 'Dados operacionais já eliminados.'
      };
    }
  };
}

module.exports = { createIntegrationOperationService, publicResponse };
