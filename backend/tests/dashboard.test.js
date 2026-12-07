const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createOperationQueries, validateOperationQuery } = require('../src/queries/operationQueries');
const transactionRepositoryFactory = require('../src/repositories/transactionRepository');

function makeQueries() {
  const transactions = [
    { id: 'tx-1', merchant_id: 'merchant-1', reference: 'ORDER-001', amount: '10.00', currency: 'MZN', status: 'COMPLETED', created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:05:00.000Z' },
    { id: 'tx-2', merchant_id: 'merchant-1', reference: 'ORDER-002', amount: '20.00', currency: 'MZN', status: 'PENDING', created_at: '2026-12-02T10:00:00.000Z', updated_at: '2026-12-02T10:00:00.000Z' },
    { id: 'tx-3', merchant_id: 'merchant-2', reference: 'ORDER-003', amount: '30.00', currency: 'MZN', status: 'FAILED', created_at: '2026-12-02T11:00:00.000Z', updated_at: '2026-12-02T11:05:00.000Z' }
  ];
  const history = new Map([['tx-1', [{ event_type: 'COMPLETED', from_status: 'PROCESSING', to_status: 'COMPLETED', created_at: '2026-12-01T10:05:00.000Z' }]]]);
  const attempts = new Map([['tx-1', [{ attempt_number: 1, outcome: 'SUCCESS', started_at: '2026-12-01T10:01:00.000Z', completed_at: '2026-12-01T10:05:00.000Z' }]]]);
  return createOperationQueries({
    transactionRepository: {
      async listForUser(user) { return transactions.filter((item) => user.role === 'ADMIN' || item.merchant_id === user.id); },
      async findForUser(id, user) { return transactions.find((item) => item.id === id && (user.role === 'ADMIN' || item.merchant_id === user.id)) || null; }
    },
    historyRepository: {
      async listForOperation(id) { return history.get(id) || []; },
      async listAttempts(id) { return attempts.get(id) || []; }
    }
  });
}

test('valida filtros, paginação e datas das consultas', () => {
  assert.deepEqual(validateOperationQuery({ status: 'PENDING', limit: '10', offset: '20', q: 'ORDER', from: '2026-12-01', to: '2026-12-31' }), {
    status: 'PENDING', limit: 10, offset: 20, q: 'ORDER', from: '2026-12-01T00:00:00.000Z', to: '2026-12-31T23:59:59.999Z', sort: 'created_at', order: 'desc'
  });
  assert.throws(() => validateOperationQuery({ limit: '0' }), /limite/i);
  assert.throws(() => validateOperationQuery({ status: 'UNKNOWN' }), /estado/i);
  assert.throws(() => validateOperationQuery({ from: 'not-a-date' }), /data/i);
});

test('lista operações com isolamento, pesquisa, ordenação e paginação', async () => {
  const queries = makeQueries();
  const result = await queries.searchOperations({ id: 'merchant-1', role: 'MERCHANT' }, { q: 'ORDER', limit: 1, offset: 0 });
  assert.equal(result.total, 2);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].id, 'tx-2');
  assert.equal(result.pagination.hasNext, true);
  const admin = await queries.searchOperations({ id: 'admin', role: 'ADMIN' }, { status: 'FAILED' });
  assert.equal(admin.total, 1);
  assert.equal(admin.rows[0].id, 'tx-3');
});

test('calcula resumo e evolução apenas no âmbito autorizado', async () => {
  const queries = makeQueries();
  const summary = await queries.dashboard({ id: 'merchant-1', role: 'MERCHANT' });
  assert.equal(summary.total, 2);
  assert.equal(summary.completed, 1);
  assert.equal(summary.pending, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.volume, 30);
  assert.equal(summary.successRate, 50);
  assert.deepEqual(summary.byPeriod.map((item) => item.total), [1, 1]);
});

test('detalhes devolvem histórico seguro e não atravessam o isolamento', async () => {
  const queries = makeQueries();
  const own = await queries.getOperationDetails({ id: 'merchant-1', role: 'MERCHANT' }, 'tx-1');
  assert.equal(own.transaction.id, 'tx-1');
  assert.equal(own.history.length, 1);
  assert.equal(own.attempts.length, 1);
  assert.equal('metadata' in own.transaction, false);
  await assert.rejects(() => queries.getOperationDetails({ id: 'merchant-1', role: 'MERCHANT' }, 'tx-3'), /não encontrada/i);
});

test('detalhes expõem apenas campos seguros das tentativas', async () => {
  const queries = createOperationQueries({
    transactionRepository: { async findForUser() { return { id: 'tx-1', reference: 'SAFE', amount: 10, currency: 'MZN', status: 'FAILED' }; } },
    historyRepository: {
      async listForOperation() { return [{ event_type: 'FAILED', created_at: '2026-12-01T10:00:00.000Z', N: 'temporary' }]; },
      async listAttempts() { return [{ attempt_number: 2, outcome: 'DEFINITIVE_FAILURE', failure_class: 'DEFINITIVE', reason_code: 'rejected', started_at: '2026-12-01T10:00:00.000Z', completed_at: '2026-12-01T10:01:00.000Z', O1: 'temporary', password: 'secret' }]; }
    }
  });
  const details = await queries.getOperationDetails({ id: 'merchant-1', role: 'MERCHANT' }, 'tx-1');
  assert.deepEqual(details.attempts, [{ attempt_number: 2, outcome: 'DEFINITIVE_FAILURE', failure_class: 'DEFINITIVE', reason_code: 'rejected', started_at: '2026-12-01T10:00:00.000Z', completed_at: '2026-12-01T10:01:00.000Z' }]);
  assert.equal(JSON.stringify(details).includes('temporary'), false);
  assert.equal(JSON.stringify(details).includes('password'), false);
});

test('consulta SQL mantém o total correto quando o offset produz página vazia', async () => {
  const calls = [];
  const repository = transactionRepositoryFactory({
    async query(sql, values) {
      calls.push({ sql, values });
      if (calls.length === 1) return { rows: [{ total: 3 }] };
      return { rows: [] };
    }
  });
  const result = await repository.searchForUser({ id: 'merchant-1', role: 'MERCHANT' }, { limit: 2, offset: 10, sort: 'created_at', order: 'desc', status: 'PENDING' });
  assert.deepEqual(result, { rows: [], total: 3 });
  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /^SELECT count\(\*\)::int AS total FROM transactions WHERE/);
  assert.match(calls[1].sql, /LIMIT \$3 OFFSET \$4/);
  assert.deepEqual(calls[0].values, ['merchant-1', 'PENDING']);
  assert.deepEqual(calls[1].values, ['merchant-1', 'PENDING', 2, 10]);
  assert.doesNotMatch(calls[1].sql, /DROP|;|--/i);
});

test('interface apresenta tentativas apenas através de campos seguros', () => {
  const frontend = fs.readFileSync(path.resolve(__dirname, '../../frontend/public/js/app.js'), 'utf8');
  for (const field of ['attempt_number', 'outcome', 'failure_class', 'reason_code', 'started_at', 'completed_at']) assert.match(frontend, new RegExp(field));
  assert.doesNotMatch(frontend, /['"](?:N|S|O1|O2)['"]/);
});
