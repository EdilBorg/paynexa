const test = require('node:test');
const assert = require('node:assert/strict');
const { validateOperationRequest } = require('../src/domain/operationContracts');
const { encryptOperationalData, decryptOperationalData, fingerprintOperationalData } = require('../src/security/operationalDataCrypto');
const { createOperationService } = require('../src/services/operationService');
const { createOperationQueries } = require('../src/queries/operationQueries');
const transactionRepositoryFactory = require('../src/repositories/transactionRepository');

const validData = { N: '012345678', S: '000001', O1: '123456', O2: '654321' };

test('aceita N, S, O1 e O2 como strings e preserva zeros à esquerda', () => {
  const operation = validateOperationRequest({ idempotencyKey: 'op-1', reference: 'REF-1', amount: 10, currency: 'MZN', ...validData });
  assert.deepEqual(operation.operationalData, validData);
});

test('rejeita dados operacionais incompletos, com comprimento inválido ou não numéricos', () => {
  for (const [field, value] of [['N', '12345678'], ['N', '1234567890'], ['S', '12345'], ['S', '1234567'], ['O1', '12345'], ['O1', '1234567'], ['O2', '12345a'], ['O2', '1234567']]) assert.throws(() => validateOperationRequest({ idempotencyKey: 'op-1', reference: 'REF-1', amount: 10, currency: 'MZN', ...validData, [field]: value }), /9 dígitos|6 dígitos|numéricos/i);
  assert.throws(() => validateOperationRequest({ idempotencyKey: 'op-1', reference: 'REF-1', amount: 10, currency: 'MZN', ...validData, N: 123456789 }), /9 dígitos|numéricos/i);
  assert.throws(() => validateOperationRequest({ idempotencyKey: 'op-1', reference: 'REF-1', amount: 10, currency: 'MZN', ...validData, N: '123456789', S: undefined }), /quatro|N, S, O1 e O2/i);
  assert.throws(
    () => validateOperationRequest({ idempotencyKey: 'op-2', reference: 'REF-2', amount: 10, currency: 'MZN', N: validData.N }),
    /quatro|N, S, O1 e O2/i
  );
});

test('serviço inclui dados operacionais na persistência sem os devolver na resposta pública', async () => {
  process.env.OPERATIONS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  let createdValues;
  const transactionRepository = { async findByIdempotencyKey() { return null; }, async create(values) { createdValues = values; return { id: 'op-1', reference: values.reference, amount: values.amount, currency: values.currency, status: 'PENDING', operational_data_fingerprint: values.operationalDataFingerprint }; } };
  const result = await createOperationService({ transactionRepository, auditRepository: { async record() {} } }).receive({ merchantId: 'owner-1', idempotencyKey: 'op-1', operation: { reference: 'REF-1', amount: 10, currency: 'MZN', ...validData } });
  assert.deepEqual(createdValues.operationalData, validData);
  assert.ok(Buffer.isBuffer(createdValues.operationalDataFingerprint));
  assert.equal('operationalData' in result.operation, false);
});

test('detalhes desencriptam apenas para o proprietário e a eliminação mantém o histórico', async () => {
  process.env.OPERATIONS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const encrypted = encryptOperationalData(validData);
  let deleted = false;
  const transactionRepository = {
    async findForUser(id, user) { return id === 'op-1' && user.id === 'owner-1' ? { id, merchant_id: 'owner-1', reference: 'REF-1', amount: 10, currency: 'MZN', status: 'COMPLETED' } : null; },
    async findOperationalDataForOwner(id, user) { return id === 'op-1' && user.id === 'owner-1' ? { id, operational_data_encrypted: deleted ? null : encrypted, operational_data_deleted_at: deleted ? '2026-12-07T01:00:00.000Z' : null } : null; },
    async deleteOperationalDataForOwner(id, user) { if (id !== 'op-1' || user.id !== 'owner-1') return null; deleted = true; return { id, operational_data_deleted_at: '2026-12-07T01:00:00.000Z' }; }
  };
  const queries = createOperationQueries({ transactionRepository, historyRepository: { async listForOperation() { return [{ event_type: 'RECEIVED' }]; }, async listAttempts() { return []; } } });
  const own = await queries.getOperationDetails({ id: 'owner-1', role: 'MERCHANT' }, 'op-1');
  assert.deepEqual(own.transaction.operationalData, validData); assert.equal(own.history.length, 1);
  await assert.rejects(() => queries.getOperationalData({ id: 'other-1', role: 'MERCHANT' }, 'op-1'), /não encontrada/i);
  await assert.rejects(() => queries.getOperationalData({ id: 'admin-1', role: 'ADMIN' }, 'op-1'), /não encontrada/i);
  assert.equal((await queries.deleteOperationalData({ id: 'owner-1', role: 'MERCHANT' }, 'op-1')).deleted, true);
  const after = await queries.getOperationDetails({ id: 'owner-1', role: 'MERCHANT' }, 'op-1');
  assert.equal(after.transaction.operationalData, null); assert.ok(after.transaction.operationalDataDeletedAt); assert.equal(after.history.length, 1);
});

test('repository envia apenas ciphertext e fingerprint para PostgreSQL', async () => {
  process.env.OPERATIONS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  let call;
  const repository = transactionRepositoryFactory({ async query(sql, values) { call = { sql, values }; return { rows: [{ id: 'op-1' }] }; } });
  await repository.create({ merchantId: 'owner-1', reference: 'REF-1', amount: 10, currency: 'MZN', metadata: {}, idempotencyKey: 'op-1', operationalData: validData, operationalDataFingerprint: fingerprintOperationalData(validData) });
  assert.match(call.sql, /operational_data_encrypted/); assert.ok(Buffer.isBuffer(call.values[6])); assert.ok(Buffer.isBuffer(call.values[7])); assert.equal(call.values[6].toString('utf8').includes(validData.N), false);
});

test('encripta os dados operacionais com autenticidade e preserva o conteúdo', () => {
  process.env.OPERATIONS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const encrypted = encryptOperationalData(validData);
  assert.ok(Buffer.isBuffer(encrypted));
  assert.notEqual(encrypted.toString('utf8').includes(validData.N), true);
  assert.deepEqual(decryptOperationalData(encrypted), validData);
  assert.notEqual(fingerprintOperationalData(validData), fingerprintOperationalData({ ...validData, O2: '654320' }));
});
