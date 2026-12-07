const crypto = require('node:crypto');
const { decryptOperationalData } = require('../security/operationalDataCrypto');
const { STAGE_STATES, validateStagePayload, operationError } = require('../domain/integrationOperationContracts');

const STAGES = Object.freeze({ STAGE_1: { expected: STAGE_STATES.WAITING_STAGE_1, next: STAGE_STATES.WAITING_STAGE_2, fields: ['N', 'S'] }, STAGE_2: { expected: STAGE_STATES.WAITING_STAGE_2, next: STAGE_STATES.WAITING_STAGE_3, fields: ['O1'] }, STAGE_3: { expected: STAGE_STATES.WAITING_STAGE_3, next: STAGE_STATES.COMPLETED, fields: ['O2'] } });
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function stableFingerprint(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest(); }
function normalizedIdempotencyKey(value) { if (typeof value !== 'string' || !IDEMPOTENCY_KEY.test(value.trim())) throw operationError('Chave de idempotência inválida.'); return value.trim(); }

function publicResponse(operation, message) { return { success: true, operation_id: operation.id ?? operation.operation_id, status: operation.status, delivery_stage: operation.delivery_stage ?? null, delivery_status: operation.delivery_status ?? 'ASSOCIATED', message }; }

function createIntegrationOperationService({ integrationOperationRepository, deviceRepository, deviceTaskService, userRepository }) {
  async function activeDevice(ownerId) {
    const devices = await deviceRepository.listForUser({ id: ownerId, role: 'MERCHANT' });
    const active = devices.filter((device) => device.status === 'ACTIVE');
    if (active.length !== 1) throw operationError('A conta deve ter exatamente um dispositivo autorizado ativo.', 409);
    return active[0];
  }

  async function stage1({ user, apiKeyId, idempotencyKey, body }) {
    idempotencyKey = normalizedIdempotencyKey(idempotencyKey);
    const data = validateStagePayload('STAGE_1', body);
    const device = await activeDevice(user.id);
    const requestFingerprint = stableFingerprint({ stage: 'STAGE_1', data });
    const result = await integrationOperationRepository.createStage1({ ownerId: user.id, apiKeyId, deviceId: device.id, idempotencyKey, data, requestFingerprint });
    if (result.existing) {
      if (!crypto.timingSafeEqual(Buffer.from(result.existing.payload_fingerprint), Buffer.from(requestFingerprint))) throw operationError('A chave de idempotência já foi usada com dados diferentes.', 409);
      await enqueueStage(result.existing, device, 'OPERATION_STAGE_N_S', data);
      return publicResponse(result.existing, 'Etapa 1 já recebida.');
    }
    await enqueueStage(result.created, device, 'OPERATION_STAGE_N_S', data);
    return publicResponse(result.created, 'Etapa 1 recebida.');
  }

  async function enqueueStage(operation, device, taskType, instruction) {
    if (!deviceTaskService) return null;
    try {
      const task = await deviceTaskService.enqueue({ taskId: `${operation.id}:${taskType}`, ownerId: operation.owner_id, deviceId: device.id, operationId: operation.id, taskType, instruction });
      operation.delivery_stage = taskType; operation.delivery_status = 'QUEUED';
      return task;
    } catch (error) {
      await integrationOperationRepository.markDelivery?.(operation.id, operation.owner_id, { stage: taskType, status: 'FAILED' });
      throw error;
    }
  }

  async function advance({ stage, user, operationId, idempotencyKey, body }) {
    idempotencyKey = normalizedIdempotencyKey(idempotencyKey);
    const definition = STAGES[stage];
    const data = validateStagePayload(stage, body);
    const current = await integrationOperationRepository.getForOwner(operationId, user.id);
    if (!current) throw operationError('Operação não encontrada.', 404);
    let phoneNumber = null;
    if (stage === 'STAGE_3' && userRepository) {
      const settings = current.delivery_phone ? null : await userRepository.getSettings(user.id);
      phoneNumber = current.delivery_phone || settings?.emola_number;
      if (typeof phoneNumber !== 'string' || phoneNumber.length === 0) throw operationError('A conta não tem número de telemóvel configurado.', 409);
    }
    let stored = current.operational_data || current.operationalData || {};
    if (!Object.keys(stored).length && current.operational_data_encrypted) stored = decryptOperationalData(current.operational_data_encrypted) || {};
    const merged = { ...stored, ...data };
    const requestFingerprint = stableFingerprint({ stage, data });
    const result = await integrationOperationRepository.advanceStage({ ownerId: user.id, operationId, stage, expectedStatus: definition.expected, nextStatus: definition.next, idempotencyKey, data: merged, phoneNumber, requestFingerprint });
    if (result.existing) {
      if (!crypto.timingSafeEqual(Buffer.from(result.existing.payload_fingerprint), Buffer.from(requestFingerprint))) throw operationError('A chave de idempotência já foi usada com dados diferentes.', 409);
      const taskType = stage === 'STAGE_2' ? 'OPERATION_STAGE_O1' : 'OPERATION_STAGE_O2';
      await enqueueStage(result.existing, { id: result.existing.device_id }, taskType, data);
      if (stage === 'STAGE_3' && userRepository) await enqueueStage(result.existing, { id: result.existing.device_id }, 'OPERATION_ACCOUNT_PHONE', { phoneNumber });
      return publicResponse(result.existing, `${stage === 'STAGE_2' ? 'Etapa 2' : 'Etapa 3'} já recebida.`);
    }
    const taskType = stage === 'STAGE_2' ? 'OPERATION_STAGE_O1' : 'OPERATION_STAGE_O2';
    await enqueueStage(result.created, { id: result.created.device_id }, taskType, data);
    if (stage === 'STAGE_3' && userRepository) {
      await enqueueStage(result.created, { id: result.created.device_id }, 'OPERATION_ACCOUNT_PHONE', { phoneNumber });
    }
    return publicResponse(result.created, stage === 'STAGE_2' ? 'Etapa 2 recebida e encaminhada.' : 'Etapa 3 recebida e encaminhada; aguarda confirmação do Android.');
  }

  return {
    stage1,
    stage2(args) { return advance({ ...args, stage: 'STAGE_2' }); },
    stage3(args) { return advance({ ...args, stage: 'STAGE_3' }); },
    async status(user, operationId) { const operation = await integrationOperationRepository.getForOwner(operationId, user.id); if (!operation) throw operationError('Operação não encontrada.', 404); return publicResponse(operation, 'Estado da operação.'); },
    async list(user, filters) { return integrationOperationRepository.listForOwner(user.id, filters); },
    async dashboard(user, filters) { const scope = user.role === 'ADMIN' ? null : user.id; return { operations: await integrationOperationRepository.listForScope(scope, filters), summary: await integrationOperationRepository.summaryForScope(scope) }; },
    async events(user, operationId) { const operation = await integrationOperationRepository.getForOwner(operationId, user.id); if (!operation) throw operationError('Operação não encontrada.', 404); return integrationOperationRepository.eventsForOwner(operationId, user.id); },
    async deleteData(user, operationId) { const operation = await integrationOperationRepository.getForOwner(operationId, user.id); if (!operation) throw operationError('Operação não encontrada.', 404); const deleted = await integrationOperationRepository.deleteDataForOwner(operationId, user.id); return { success: true, operation_id: operationId, status: operation.status, message: deleted ? 'Dados operacionais eliminados.' : 'Dados operacionais já eliminados.' }; }
  };
}

module.exports = { createIntegrationOperationService, publicResponse };
