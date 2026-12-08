const test = require('node:test');
const assert = require('node:assert/strict');
const { createIntegrationOperationService } = require('../src/services/integrationOperationService');

function fixture() {
  const operations = new Map(); const requests = new Map(); const events = new Map(); let sequence = 1;
  const repo = {
    async createStage1(input) { const key = `${input.ownerId}:STAGE_1:${input.idempotencyKey}`; if (requests.has(key)) return { existing: { ...requests.get(key), ...operations.get(requests.get(key).operation_id) } }; const id = `operation-${sequence++}`; const op = { id, owner_id: input.ownerId, status: 'WAITING_STAGE_2', device_id: input.deviceId, operational_data: input.data }; operations.set(id, op); requests.set(key, { operation_id: id, payload_fingerprint: input.requestFingerprint }); events.set(id, ['STAGE_1']); return { created: op }; },
    async getForOwner(id, ownerId) { const op = operations.get(id); return op?.owner_id === ownerId ? op : null; },
    async advanceStage(input) { const key = `${input.ownerId}:${input.stage}:${input.idempotencyKey}`; if (requests.has(key)) return { existing: { ...requests.get(key), ...operations.get(requests.get(key).operation_id) } }; const op = operations.get(input.operationId); if (!op || op.owner_id !== input.ownerId) throw Object.assign(new Error('Operação não encontrada.'), { statusCode: 404 }); if (op.status !== input.expectedStatus) throw Object.assign(new Error('Estado inválido.'), { statusCode: 409 }); op.status = input.nextStatus; op.operational_data = input.data; requests.set(key, { operation_id: op.id, payload_fingerprint: input.requestFingerprint }); events.get(op.id).push(input.stage); return { created: op }; },
    async deleteDataForOwner(id, ownerId) { const op = await this.getForOwner(id, ownerId); if (!op || !op.operational_data_encrypted) return null; op.operational_data_encrypted = null; return { id }; },
    async listForOwner(ownerId) { return [...operations.values()].filter((op) => op.owner_id === ownerId); },
    async eventsForOwner(id, ownerId) { return (await this.getForOwner(id, ownerId)) ? events.get(id) : []; },
    async listForScope() { return []; },
    async summaryForScope() { return {}; }
  };
  const devices = { async listForUser(user) { return user.id === 'owner-1' ? [{ id: 'device-1', status: 'ACTIVE' }] : []; } };
  const tasks = { async enqueue() {} };
  const users = { async getSettings() { return { emola_number: '861234567' }; } };
  return { service: createIntegrationOperationService({ integrationOperationRepository: repo, deviceRepository: devices, deviceTaskService: tasks, userRepository: users }), repo };
}

test('processa as três etapas, preserva zeros e mantém os valores legíveis', async () => {
  const { service, repo } = fixture(); const user = { id: 'owner-1', status: 'ACTIVE' };
  const first = await service.stage1({ user, apiKeyId: 'key-1', idempotencyKey: 'stage-1', body: { N: '0000000001', S: '01' } });
  assert.equal(first.status, 'WAITING_STAGE_2'); assert.equal('N' in first, false);
  const second = await service.stage2({ user, operationId: first.operation_id, idempotencyKey: 'stage-2', body: { O1: '0000000002' } });
  assert.equal(second.status, 'WAITING_STAGE_3');
  const third = await service.stage3({ user, operationId: first.operation_id, idempotencyKey: 'stage-3', body: { O2: '0000000003', PHONE: '86999999999' } });
  assert.equal(third.status, 'WAITING_DELIVERY'); assert.equal(third.delivery_status, 'QUEUED');
  assert.equal(third.intake.all_received, true);
  assert.deepEqual((await repo.getForOwner(first.operation_id, user.id)).operational_data, { N: '0000000001', S: '01', O1: '0000000002', O2: '0000000003', PHONE: '86999999999' });
});

test('isola a operação, rejeita ordem inválida e aplica idempotência', async () => {
  const { service } = fixture(); const owner = { id: 'owner-1' }; const other = { id: 'owner-2' };
  const first = await service.stage1({ user: owner, apiKeyId: 'key-1', idempotencyKey: 'same', body: { N: '1', S: '2' } });
  await assert.rejects(() => service.stage3({ user: owner, operationId: first.operation_id, idempotencyKey: 'wrong-order', body: { O2: '3', PHONE: '86999999999' } }), { statusCode: 409 });
  await assert.rejects(() => service.status(other, first.operation_id), { statusCode: 404 });
  const replay = await service.stage1({ user: owner, apiKeyId: 'key-1', idempotencyKey: 'same', body: { N: '1', S: '2' } }); assert.equal(replay.operation_id, first.operation_id);
  await assert.rejects(() => service.stage1({ user: owner, apiKeyId: 'key-1', idempotencyKey: 'same', body: { N: '9', S: '2' } }), { statusCode: 409 });
  const deleted = await service.deleteData(owner, first.operation_id); assert.equal(deleted.success, true); assert.equal((await service.status(owner, first.operation_id)).status, 'WAITING_STAGE_2');
});
