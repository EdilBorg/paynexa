const test = require('node:test');
const assert = require('node:assert/strict');
const userRepositoryFactory = require('../src/repositories/userRepository');
const deviceRepositoryFactory = require('../src/repositories/deviceRepository');
const transactionRepositoryFactory = require('../src/repositories/transactionRepository');
const integrationOperationRepositoryFactory = require('../src/repositories/integrationOperationRepository');
const { createDeviceTaskService } = require('../src/services/deviceTaskService');
const { createInMemoryDeviceTaskQueue } = require('../src/services/inMemoryDeviceTaskQueue');
const { createOperationService } = require('../src/services/operationService');
const { deviceAuthenticate } = require('../src/middleware/deviceAuth');
const { verifyDatabaseSchema, verifyProductionPersistence, REQUIRED_TABLES } = require('../src/db/readiness');
const { createApp } = require('../src/app');
const authController = require('../src/controllers/authController');

function createMockPool(handler) {
  const queries = [];
  let released = false;
  const client = {
    async query(sql, values = []) {
      queries.push({ sql: String(sql).trim(), values });
      return handler ? handler(String(sql), values, queries) : { rows: [], rowCount: 0 };
    },
    release() {
      released = true;
    }
  };
  return {
    queries,
    get released() { return released; },
    async connect() { return client; },
    async query(sql, values = []) {
      queries.push({ sql: String(sql).trim(), values });
      return handler ? handler(String(sql), values, queries) : { rows: [], rowCount: 0 };
    }
  };
}

test('userRepository.createWithAudit usa BEGIN/COMMIT e faz ROLLBACK se user_settings falhar', async () => {
  const okPool = createMockPool((sql) => {
    if (sql.startsWith('INSERT INTO users')) return { rows: [{ id: 'u-1', name: 'Ana', email: 'ana@example.com', role: 'MERCHANT', status: 'PENDING', token_version: 0 }] };
    return { rows: [], rowCount: 1 };
  });
  const okRepo = userRepositoryFactory(okPool);
  const created = await okRepo.createWithAudit({
    name: 'Ana',
    email: 'ana@example.com',
    passwordHash: 'hash',
    audit: { actorUserId: 'SELF', targetUserId: 'SELF', action: 'REGISTER', entityType: 'USER' }
  });
  assert.equal(created.id, 'u-1');
  assert.equal(okPool.queries[0].sql, 'BEGIN');
  assert.equal(okPool.queries.at(-1).sql, 'COMMIT');
  assert.equal(okPool.released, true);

  const failPool = createMockPool((sql) => {
    if (sql.startsWith('INSERT INTO users')) return { rows: [{ id: 'u-1' }] };
    if (sql.startsWith('INSERT INTO user_settings')) throw new Error('settings insert failed');
    return { rows: [] };
  });
  const failRepo = userRepositoryFactory(failPool);
  await assert.rejects(() => failRepo.create({ name: 'Ana', email: 'ana@example.com', passwordHash: 'hash' }), /settings insert failed/);
  assert.equal(failPool.queries[0].sql, 'BEGIN');
  assert.equal(failPool.queries.at(-1).sql, 'ROLLBACK');
  assert.equal(failPool.released, true);
});

test('authController.register não mascara falha de persistência como HTTP 400', async () => {
  const ctrl = authController({
    userRepository: {
      async createWithAudit() { throw new Error('database connection terminated'); }
    },
    auditRepository: { async record() {} }
  });
  let forwardedError = null;
  await ctrl.register(
    { body: { name: 'Ana Maria', email: 'ana@example.com', password: 'correct horse battery staple' } },
    { status() { throw new Error('unexpected direct response'); } },
    (error) => { forwardedError = error; }
  );
  assert.equal(forwardedError.message, 'database connection terminated');
  assert.equal(forwardedError.statusCode, undefined);
});

test('deviceRepository e deviceAuthenticate atualizam updated_at e last_seen_at no PostgreSQL', async () => {
  const pool = createMockPool((sql) => {
    if (sql.includes('credential_hash')) return { rows: [{ id: 'dev-1', owner_id: 'owner-1', status: 'ACTIVE' }] };
    return { rows: [{ id: 'dev-1', display_name: 'Novo', status: 'REVOKED' }] };
  });
  const repo = deviceRepositoryFactory(pool);
  await repo.updateForUser('dev-1', { id: 'owner-1', role: 'MERCHANT' }, { displayName: 'Novo' });
  await repo.revokeForUser('dev-1', { id: 'owner-1', role: 'MERCHANT' });
  assert.match(pool.queries[0].sql, /updated_at = now\(\)/);
  assert.match(pool.queries[1].sql, /updated_at = now\(\)/);

  const middleware = deviceAuthenticate(repo);
  const req = { get(name) { return name.toLowerCase() === 'authorization' ? 'Device secret-token' : ''; } };
  let calledNext = false;
  await middleware(req, { status() { return { json() {} }; } }, (err) => { assert.ifError(err); calledNext = true; });
  assert.equal(calledNext, true);
  assert.equal(req.device.id, 'dev-1');
  assert.equal(pool.queries.some((q) => q.sql.includes('UPDATE devices SET last_seen_at = now()')), true);
});

test('transactionRepository.createWithEvent persiste operação, evento e auditoria numa única transação', async () => {
  const pool = createMockPool((sql) => {
    if (sql.startsWith('INSERT INTO transactions')) return { rows: [{ id: 'tx-1', status: 'PENDING', operational_data_fingerprint: Buffer.from('fp') }] };
    return { rows: [], rowCount: 1 };
  });
  const txRepo = transactionRepositoryFactory(pool);
  const service = createOperationService({ transactionRepository: txRepo, auditRepository: {} });
  const result = await service.receive({
    merchantId: 'owner-1',
    idempotencyKey: 'atomic-1',
    operation: { N: '01', S: '02', O1: '03', O2: '04' }
  });
  assert.equal(result.created, true);
  assert.equal(pool.queries[1].sql, 'BEGIN');
  assert.equal(pool.queries.some((q) => q.sql.includes('INSERT INTO transaction_events')), true);
  assert.equal(pool.queries.some((q) => q.sql.includes('INSERT INTO audit_logs')), true);
  assert.equal(pool.queries.at(-1).sql, 'COMMIT');
});

test('integrationOperationRepository valida filtros de consulta e sincroniza delivery_status na advanceStage', async () => {
  const pool = createMockPool((sql, values) => {
    if (sql.includes('FROM integration_operation_requests')) return { rows: [] };
    if (sql.includes('FOR UPDATE')) return { rows: [{ id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', status: 'WAITING_STAGE_3', operational_data: { N: '1', S: '2', O1: '3' } }] };
    if (sql.startsWith('UPDATE integration_operations\n       SET status = $1,\n           delivery_stage')) {
      return { rows: [{ id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', status: values[0], delivery_stage: values[1], delivery_status: values[2] }] };
    }
    if (sql.startsWith('UPDATE integration_operations')) return { rows: [{ id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', status: 'WAITING_DELIVERY', delivery_stage: 'OPERATION_STAGE_O1', delivery_status: 'QUEUED' }] };
    if (sql.startsWith('INSERT INTO integration_operation_deliveries')) return { rows: [{ id: 'del-new' }] };
    if (sql.includes('FROM integration_operation_deliveries')) {
      return {
        rows: [
          { id: 'd1', task_id: 'op-1:OPERATION_STAGE_N_S', task_type: 'OPERATION_STAGE_N_S', status: 'COMPLETED', attempt_count: 1 },
          { id: 'd2', task_id: 'op-1:OPERATION_STAGE_O1', task_type: 'OPERATION_STAGE_O1', status: 'QUEUED', attempt_count: 0 },
          { id: 'd3', task_id: 'op-1:OPERATION_STAGE_O2', task_type: 'OPERATION_STAGE_O2', status: 'PENDING', attempt_count: 0 },
          { id: 'd4', task_id: 'op-1:OPERATION_ACCOUNT_PHONE', task_type: 'OPERATION_ACCOUNT_PHONE', status: 'PENDING', attempt_count: 0 }
        ]
      };
    }
    return { rows: [] };
  });

  const repo = integrationOperationRepositoryFactory(pool);
  await assert.rejects(() => repo.listForScope('owner-1', { from: 'invalid-date' }), { statusCode: 400 });
  await assert.rejects(() => repo.listForScope('owner-1', { status: 'INVALID' }), { statusCode: 400 });

  const advanced = await repo.advanceStage({
    ownerId: 'owner-1',
    operationId: 'op-1',
    stage: 'STAGE_3',
    expectedStatus: 'WAITING_STAGE_3',
    nextStatus: 'WAITING_DELIVERY',
    idempotencyKey: 's3',
    data: { N: '1', S: '2', O1: '3', O2: '4' },
    phoneNumber: '861234567',
    requestFingerprint: Buffer.from('fp')
  });
  assert.equal(advanced.created.delivery_stage, 'OPERATION_ACCOUNT_PHONE');
  assert.equal(advanced.created.delivery_status, 'QUEUED');
  const syncUpdate = pool.queries.filter((q) => q.sql.startsWith('UPDATE integration_operations')).at(-1);
  assert.equal(syncUpdate.values[0], 'WAITING_DELIVERY');
  assert.equal(syncUpdate.values[1], 'OPERATION_ACCOUNT_PHONE');
  assert.equal(syncUpdate.values[2], 'QUEUED');
});

test('deviceTaskService.next sincroniza leases expirados durante claimNext para PostgreSQL', async () => {
  let now = 1000;
  const queue = createInMemoryDeviceTaskQueue({ clock: () => now, leaseMs: 10, retryDelayMs: 5, maxAttempts: 1 });
  const transitions = [];
  const deviceTaskService = createDeviceTaskService({
    queue,
    deviceRepository: { async findForOwner(id, ownerId) { return { id, owner_id: ownerId, status: 'ACTIVE' }; } },
    transactionRepository: { async findForUser() { return null; } },
    integrationOperationRepository: {
      async getForOwner(id, ownerId) { return { id, owner_id: ownerId, status: 'WAITING_DELIVERY' }; },
      async recordDeliveryTransition(entry) { transitions.push(entry); }
    },
    auditRepository: { async record() {} }
  });

  await deviceTaskService.enqueue({
    taskId: 'op-1:OPERATION_STAGE_O2',
    ownerId: 'owner-1',
    deviceId: 'dev-1',
    operationId: 'op-1',
    taskType: 'OPERATION_STAGE_O2',
    instruction: { O2: '123' },
    maxAttempts: 1
  });
  const claimed = await deviceTaskService.next({ id: 'dev-1', ownerId: 'owner-1' });
  assert.equal(claimed.attemptNumber, 1);

  now += 20; // Lease expires and maxAttempts=1 -> FAILED during next()
  const nextResult = await deviceTaskService.next({ id: 'dev-1', ownerId: 'owner-1' });
  assert.equal(nextResult, null);
  assert.equal(transitions.at(-1).status, 'FAILED');
  assert.equal(transitions.at(-1).reasonCode, 'LEASE_EXPIRED');
  assert.equal(transitions.at(-1).failureClass, 'DEFINITIVE');
});

test('readiness e /health bloqueiam arranque ou estado saudável com PostgreSQL incompleto em produção', async (t) => {
  await assert.rejects(
    () => verifyProductionPersistence({ nodeEnv: 'production', databaseUrl: '', redisUrl: 'redis://localhost:6379' }),
    /DATABASE_URL/
  );
  await assert.rejects(
    () => verifyProductionPersistence({ nodeEnv: 'production', databaseUrl: 'postgres://db', redisUrl: '' }),
    /REDIS_URL/
  );
  const incompletePool = createMockPool((sql) => {
    if (sql.includes('FROM pg_tables')) return { rows: REQUIRED_TABLES.filter((t) => t !== 'integration_delivery_outbox').map((tablename) => ({ tablename })) };
    return { rows: [{ '?column?': 1 }] };
  });
  await assert.rejects(() => verifyDatabaseSchema(incompletePool), /integration_delivery_outbox/);

  const app = createApp({
    deviceTaskQueue: { async health() { return true; } },
    checkDatabase: async () => false
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/health`);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { status: 'degraded', database: 'unavailable' });
});
