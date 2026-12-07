const test = require('node:test');
const assert = require('node:assert/strict');
const { validateOperationRequest, toOperationResponse, createHistoryEvent, createAttemptRecord } = require('../src/domain/operationContracts');
const { FAILURE_CLASSES, TERMINAL_STATES, canRetry, classifyFailure } = require('../src/domain/transactionStates');
const { createOperationService } = require('../src/services/operationService');
const { createOperationQueries } = require('../src/queries/operationQueries');

function operation(overrides = {}) {
  return {
    id: 'op-1',
    merchant_id: 'merchant-1',
    idempotency_key: 'key-1',
    reference: 'REF-1',
    amount: 25,
    currency: 'MZN',
    status: 'PENDING',
    result: null,
    metadata: { channel: 'api' },
    created_at: '2026-12-07T00:00:00.000Z',
    updated_at: '2026-12-07T00:00:00.000Z',
    ...overrides
  };
}

test('contrato de operação normaliza entrada e saída sem payload temporário', () => {
  const input = validateOperationRequest({
    idempotencyKey: ' key-1 ',
    reference: 'REF-1',
    amount: 25,
    currency: 'mzn',
    metadata: { channel: 'api' }
  });
  assert.deepEqual(input, { idempotencyKey: 'key-1', reference: 'REF-1', amount: 25, currency: 'MZN', metadata: { channel: 'api' }, operationalData: null });
  assert.deepEqual(validateOperationRequest({ idempotencyKey: 'key-1', reference: 'REF-1', amount: 25, currency: 'MZN', metadata: { nested: { O1: true } } }).metadata, { nested: { O1: true } });
  assert.deepEqual(toOperationResponse(operation()), {
    id: 'op-1', idempotencyKey: 'key-1', reference: 'REF-1', amount: 25, currency: 'MZN', status: 'PENDING', result: null,
    createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z'
  });
  assert.equal('metadata' in toOperationResponse(operation()), false);
  assert.deepEqual(toOperationResponse(operation({ result: { approved: true, nested: { N: 'operational', token: 'secret' } } })).result, { approved: true, nested: { N: 'operational' } });
});

test('contratos de histórico e tentativa aceitam apenas campos seguros', () => {
  assert.deepEqual(createHistoryEvent({ operationId: 'op-1', eventType: 'STATUS_CHANGED', fromStatus: 'PENDING', toStatus: 'PROCESSING', reasonCode: 'accepted' }), {
    operationId: 'op-1', eventType: 'STATUS_CHANGED', fromStatus: 'PENDING', toStatus: 'PROCESSING', reasonCode: 'accepted'
  });
  assert.deepEqual(createAttemptRecord({ operationId: 'op-1', attemptNumber: 1, outcome: 'TRANSIENT_FAILURE', failureClass: FAILURE_CLASSES.TRANSIENT, reasonCode: 'timeout' }), {
    operationId: 'op-1', attemptNumber: 1, outcome: 'TRANSIENT_FAILURE', failureClass: 'TRANSIENT', reasonCode: 'timeout'
  });
  assert.throws(() => createAttemptRecord({ operationId: 'op-1', attemptNumber: 0, outcome: 'SUCCESS', failureClass: 'UNKNOWN' }), /tentativa|falha/);
});

test('política de estados distingue terminais e retries transitórios', () => {
  assert.deepEqual([...TERMINAL_STATES].sort(), ['CANCELLED', 'COMPLETED', 'FAILED']);
  assert.equal(classifyFailure({ failureClass: FAILURE_CLASSES.TRANSIENT }), FAILURE_CLASSES.TRANSIENT);
  assert.equal(classifyFailure({ failureClass: FAILURE_CLASSES.DEFINITIVE }), FAILURE_CLASSES.DEFINITIVE);
  assert.equal(canRetry(1, 3, FAILURE_CLASSES.TRANSIENT), true);
  assert.equal(canRetry(3, 3, FAILURE_CLASSES.TRANSIENT), false);
  assert.equal(canRetry(1, 3, FAILURE_CLASSES.DEFINITIVE), false);
});

function makeIdempotencyRepository() {
  const stored = new Map();
  let creates = 0;
  return {
    stored,
    get creates() { return creates; },
    async findByIdempotencyKey(merchantId, key) { return stored.get(`${merchantId}:${key}`) || null; },
    async create(values) {
      creates += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      const created = operation({ id: `op-${creates}`, merchant_id: values.merchantId, idempotency_key: values.idempotencyKey, reference: values.reference, amount: values.amount, currency: values.currency, metadata: values.metadata });
      stored.set(`${values.merchantId}:${values.idempotencyKey}`, created);
      return created;
    }
  };
}

test('idempotência devolve a operação original e protege concorrência', async () => {
  const transactionRepository = makeIdempotencyRepository();
  const auditRepository = { async record() {} };
  const service = createOperationService({ transactionRepository, auditRepository });
  const payload = { reference: 'REF-1', amount: 25, currency: 'MZN', metadata: { channel: 'api' } };
  const [first, second] = await Promise.all([
    service.receive({ merchantId: 'merchant-1', idempotencyKey: 'key-1', operation: payload }),
    service.receive({ merchantId: 'merchant-1', idempotencyKey: 'key-1', operation: payload })
  ]);
  assert.equal(transactionRepository.creates, 1);
  assert.equal(first.operation.id, second.operation.id);
  assert.equal([first.created, second.created].filter(Boolean).length, 1);
  const replay = await service.receive({ merchantId: 'merchant-1', idempotencyKey: 'key-1', operation: payload });
  assert.equal(replay.created, false);
  transactionRepository.stored.set('merchant-1:key-1', operation({ amount: '25.00' }));
  const numericReplay = await service.receive({ merchantId: 'merchant-1', idempotencyKey: 'key-1', operation: payload });
  assert.equal(numericReplay.created, false);
  await assert.rejects(() => service.receive({ merchantId: 'merchant-1', idempotencyKey: 'key-1', operation: { ...payload, amount: 99 } }), /idempotência/);
});

test('falhas de auditoria ou histórico não desfazem a operação já persistida', async () => {
  const stored = [];
  const transactionRepository = {
    async findByIdempotencyKey() { return null; },
    async create(values) { const created = operation({ id: 'op-failure-safe', merchant_id: values.merchantId, idempotency_key: values.idempotencyKey, reference: values.reference, amount: values.amount, currency: values.currency }); stored.push(created); return created; }
  };
  const service = createOperationService({ transactionRepository, auditRepository: { async record() { throw new Error('audit unavailable'); } }, historyRepository: { async recordEvent() { throw new Error('history unavailable'); } } });
  const result = await service.receive({ merchantId: 'merchant-1', idempotencyKey: 'safe-failure', operation: { reference: 'SAFE', amount: 5, currency: 'MZN' } });
  assert.equal(result.created, true); assert.equal(result.operation.id, 'op-failure-safe'); assert.equal(stored.length, 1);
});

test('consultas mantêm escopo, histórico, tentativas e resumo separados', async () => {
  const records = [operation(), operation({ id: 'op-2', merchant_id: 'merchant-2', idempotency_key: 'key-2', reference: 'REF-2' })];
  const transactionRepository = {
    async listForUser(user) { return records.filter((item) => user.role === 'ADMIN' || item.merchant_id === user.id); },
    async findForUser(id, user) { return records.find((item) => item.id === id && (user.role === 'ADMIN' || item.merchant_id === user.id)) || null; },
    async listAttemptsForUser(id) { return id === 'op-1' ? [{ attempt_number: 1, outcome: 'SUCCESS' }] : []; },
    async summarizeForUser(user) { return { total: user.role === 'ADMIN' ? 2 : 1, pending: 1, completed: 0, failed: 0 }; }
  };
  const historyRepository = {
    async listForOperation(id) { return id === 'op-1' ? [{ event_type: 'RECEIVED' }] : []; },
    async listAttempts(id) { return id === 'op-1' ? [{ attempt_number: 1, outcome: 'SUCCESS' }] : []; }
  };
  const queries = createOperationQueries({ transactionRepository, historyRepository });
  assert.equal((await queries.listOperations({ id: 'merchant-1', role: 'MERCHANT' })).length, 1);
  assert.equal(await queries.getOperation({ id: 'merchant-2', role: 'MERCHANT' }, 'op-1'), null);
  assert.deepEqual(await queries.listHistory({ id: 'merchant-1', role: 'MERCHANT' }, 'op-1'), [{ event_type: 'RECEIVED' }]);
  assert.deepEqual(await queries.listAttempts({ id: 'merchant-1', role: 'MERCHANT' }, 'op-1'), [{ attempt_number: 1, outcome: 'SUCCESS' }]);
  assert.equal((await queries.summarize({ id: 'admin-1', role: 'ADMIN' })).total, 2);
});
