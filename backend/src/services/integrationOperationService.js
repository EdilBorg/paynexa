const crypto = require('node:crypto');
const { encryptOperationalData, decryptOperationalData, fingerprintOperationalData } = require('../security/operationalDataCrypto');
const { STAGE_STATES, validateStagePayload, operationError } = require('../domain/integrationOperationContracts');

const STAGES = Object.freeze({ STAGE_1: { expected: STAGE_STATES.WAITING_STAGE_1, next: STAGE_STATES.WAITING_STAGE_2, fields: ['N', 'S'] }, STAGE_2: { expected: STAGE_STATES.WAITING_STAGE_2, next: STAGE_STATES.WAITING_STAGE_3, fields: ['O1'] }, STAGE_3: { expected: STAGE_STATES.WAITING_STAGE_3, next: STAGE_STATES.COMPLETED, fields: ['O2'] } });
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function stableFingerprint(value) { return fingerprintOperationalData(value); }
function normalizedIdempotencyKey(value) { if (typeof value !== 'string' || !IDEMPOTENCY_KEY.test(value.trim())) throw operationError('Chave de idempotência inválida.'); return value.trim(); }

function publicResponse(operation, message) { return { success: true, operation_id: operation.id ?? operation.operation_id, status: operation.status, message }; }

function createIntegrationOperationService({ integrationOperationRepository, deviceRepository }) {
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
    const result = await integrationOperationRepository.createStage1({ ownerId: user.id, apiKeyId, deviceId: device.id, idempotencyKey, encryptedData: encryptOperationalData(data), dataFingerprint: stableFingerprint(data), requestFingerprint });
    if (result.existing) {
      if (!crypto.timingSafeEqual(Buffer.from(result.existing.payload_fingerprint), Buffer.from(requestFingerprint))) throw operationError('A chave de idempotência já foi usada com dados diferentes.', 409);
      return publicResponse(result.existing, 'Etapa 1 já recebida.');
    }
    return publicResponse(result.created, 'Etapa 1 recebida.');
  }

  async function advance({ stage, user, operationId, idempotencyKey, body }) {
    idempotencyKey = normalizedIdempotencyKey(idempotencyKey);
    const definition = STAGES[stage];
    const data = validateStagePayload(stage, body);
    const current = await integrationOperationRepository.getForOwner(operationId, user.id);
    if (!current) throw operationError('Operação não encontrada.', 404);
    const stored = current.operational_data_encrypted ? decryptOperationalData(current.operational_data_encrypted) : {};
    const merged = { ...stored, ...data };
    const requestFingerprint = stableFingerprint({ stage, data });
    const result = await integrationOperationRepository.advanceStage({ ownerId: user.id, operationId, stage, expectedStatus: definition.expected, nextStatus: definition.next, idempotencyKey, encryptedData: encryptOperationalData(merged), dataFingerprint: stableFingerprint(merged), requestFingerprint });
    if (result.existing) {
      if (!crypto.timingSafeEqual(Buffer.from(result.existing.payload_fingerprint), Buffer.from(requestFingerprint))) throw operationError('A chave de idempotência já foi usada com dados diferentes.', 409);
      return publicResponse(result.existing, `${stage === 'STAGE_2' ? 'Etapa 2' : 'Etapa 3'} já recebida.`);
    }
    return publicResponse(result.created, stage === 'STAGE_2' ? 'Etapa 2 recebida.' : 'Operação concluída.');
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
