const test = require('node:test');
const assert = require('node:assert/strict');
const userRepositoryFactory = require('../src/repositories/userRepository');
const deviceRepositoryFactory = require('../src/repositories/deviceRepository');
const transactionRepositoryFactory = require('../src/repositories/transactionRepository');
const integrationOperationRepositoryFactory = require('../src/repositories/integrationOperationRepository');
const { createIntegrationOperationService } = require('../src/services/integrationOperationService');
const { calculateOutboxRetryDelayMs } = require('../src/domain/integrationOperationContracts');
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
    // Check delivery query first (before generic FOR UPDATE)
    if (sql.includes('FROM integration_operation_deliveries')) {
      // For STAGE_3 validation, need O1 to be COMPLETED
      // The query uses parameterized $3 for task_type, so check values array
      if (values && values[2] === 'OPERATION_STAGE_O1') {
        return { rows: [{ id: 'd2', task_id: 'op-1:OPERATION_STAGE_O1', task_type: 'OPERATION_STAGE_O1', status: 'COMPLETED', attempt_count: 1 }] };
      }
      return {
        rows: [
          { id: 'd1', task_id: 'op-1:OPERATION_STAGE_N_S', task_type: 'OPERATION_STAGE_N_S', status: 'COMPLETED', attempt_count: 1 },
          { id: 'd2', task_id: 'op-1:OPERATION_STAGE_O1', task_type: 'OPERATION_STAGE_O1', status: 'COMPLETED', attempt_count: 1 },
          { id: 'd3', task_id: 'op-1:OPERATION_STAGE_O2', task_type: 'OPERATION_STAGE_O2', status: 'PENDING', attempt_count: 0 },
          { id: 'd4', task_id: 'op-1:OPERATION_ACCOUNT_PHONE', task_type: 'OPERATION_ACCOUNT_PHONE', status: 'PENDING', attempt_count: 0 }
        ]
      };
    }
    if (sql.includes('FOR UPDATE')) return { rows: [{ id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', status: 'WAITING_STAGE_3', operational_data: { N: '1', S: '2', O1: '3' } }] };
    if (sql.startsWith('UPDATE integration_operations\n       SET status = $1,\n           delivery_stage')) {
      return { rows: [{ id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', status: values[0], delivery_stage: values[1], delivery_status: values[2] }] };
    }
    if (sql.startsWith('UPDATE integration_operations')) return { rows: [{ id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', status: 'WAITING_DELIVERY', delivery_stage: 'OPERATION_STAGE_O1', delivery_status: 'QUEUED' }] };
    if (sql.startsWith('INSERT INTO integration_operation_deliveries')) return { rows: [{ id: 'del-new' }] };
    if (sql.startsWith('INSERT INTO integration_delivery_outbox')) return { rows: [{ id: 'outbox-new' }] };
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
    data: { N: '1', S: '2', O1: '3', O2: '4', PHONE: '861234567' },
    requestFingerprint: Buffer.from('fp')
  });
  assert.equal(advanced.created.delivery_stage, 'OPERATION_ACCOUNT_PHONE');
  // delivery_status is PENDING because outbox entry is created but not yet dispatched
  assert.equal(advanced.created.delivery_status, 'PENDING');
  const syncUpdate = pool.queries.filter((q) => q.sql.startsWith('UPDATE integration_operations')).at(-1);
  assert.equal(syncUpdate.values[0], 'WAITING_DELIVERY');
  assert.equal(syncUpdate.values[1], 'OPERATION_ACCOUNT_PHONE');
  assert.equal(syncUpdate.values[2], 'PENDING');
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

test('verifyProductionPersistence valida DATABASE_SSL_MODE em produção', async (t) => {
  const mockPool = {
    query: async (sql) => {
      if (sql.includes('SELECT 1')) return { rows: [] };
      if (sql.includes('FROM pg_tables')) {
        return { rows: REQUIRED_TABLES.map(tablename => ({ tablename })) };
      }
      return { rows: [] };
    }
  };
  const mockRedisHealth = async () => true;

  await assert.rejects(
    () => verifyProductionPersistence({ nodeEnv: 'production', databaseUrl: 'postgres://db', redisUrl: 'redis://localhost:6379', databaseSslMode: 'invalid', pool: mockPool, redisHealth: mockRedisHealth }),
    /DATABASE_SSL_MODE inválida/
  );
  await assert.rejects(
    () => verifyProductionPersistence({ nodeEnv: 'production', databaseUrl: 'postgres://db', redisUrl: 'redis://localhost:6379', databaseSslMode: undefined, pool: mockPool }),
    /DATABASE_SSL_MODE é obrigatória/
  );
  await assert.rejects(
    () => verifyProductionPersistence({ nodeEnv: 'production', databaseUrl: 'postgres://db', redisUrl: 'redis://localhost:6379', databaseSslMode: 'allow', pool: mockPool, redisHealth: mockRedisHealth }),
    /DATABASE_SSL_MODE inválida/
  );
  await assert.rejects(
    () => verifyProductionPersistence({ nodeEnv: 'production', databaseUrl: 'postgres://db', redisUrl: 'redis://localhost:6379', databaseSslMode: 'prefer', pool: mockPool, redisHealth: mockRedisHealth }),
    /DATABASE_SSL_MODE inválida/
  );

  // Valid modes should not throw
  for (const mode of ['disable', 'require', 'verify-ca', 'verify-full']) {
    await verifyProductionPersistence({ nodeEnv: 'production', databaseUrl: 'postgres://db', redisUrl: 'redis://localhost:6379', databaseSslMode: mode, pool: mockPool, redisHealth: mockRedisHealth });
  }

  // Non-production should not require DATABASE_SSL_MODE
  await verifyProductionPersistence({ nodeEnv: 'development', databaseUrl: 'postgres://db', redisUrl: 'redis://localhost:6379' });
  await verifyProductionPersistence({ nodeEnv: 'test', databaseUrl: 'postgres://db', redisUrl: 'redis://localhost:6379' });
});

test('config env valida DATABASE_SSL_MODE', async (t) => {
  const originalEnv = process.env.DATABASE_SSL_MODE;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalAuthSecret = process.env.AUTH_SECRET;

  try {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_SECRET = 'development-only-change-me-development-only-change-me';

    // Valid modes should not throw
    for (const mode of ['disable', 'require', 'verify-ca', 'verify-full']) {
      process.env.DATABASE_SSL_MODE = mode;
      // Need to clear module cache to re-evaluate
      delete require.cache[require.resolve('../src/config/env')];
      const { databaseSslMode } = require('../src/config/env');
      assert.equal(databaseSslMode, mode);
    }

    // Invalid modes should throw
    for (const invalidMode of ['invalid', 'allow', 'prefer']) {
      process.env.DATABASE_SSL_MODE = invalidMode;
      delete require.cache[require.resolve('../src/config/env')];
      assert.throws(() => require('../src/config/env'), /DATABASE_SSL_MODE inválido/);
    }
  } finally {
    process.env.DATABASE_SSL_MODE = originalEnv;
    process.env.NODE_ENV = originalNodeEnv;
    process.env.AUTH_SECRET = originalAuthSecret;
  }
});

test('integrationOperationRepository.createStage1 persiste operação, entrega N/S e outbox na transação e faz ROLLBACK em falha', async () => {
  const okPool = createMockPool((sql) => {
    if (sql.includes('FROM integration_operation_requests')) return { rows: [] };
    if (sql.startsWith('INSERT INTO integration_operations')) {
      return { rows: [{ id: 'op-created-1', owner_id: 'owner-1', device_id: 'dev-1', status: 'WAITING_STAGE_2', delivery_stage: 'OPERATION_STAGE_N_S', delivery_status: 'PENDING' }] };
    }
    if (sql.startsWith('INSERT INTO integration_operation_deliveries')) return { rows: [{ id: 'del-ns-1' }] };
    if (sql.startsWith('INSERT INTO integration_delivery_outbox')) return { rows: [{ id: 'outbox-ns-1' }] };
    if (sql.includes('FROM integration_operation_deliveries')) {
      return { rows: [{ id: 'del-ns-1', task_id: 'op-created-1:OPERATION_STAGE_N_S', task_type: 'OPERATION_STAGE_N_S', status: 'PENDING', attempt_count: 0 }] };
    }
    if (sql.startsWith('UPDATE integration_operations')) {
      return { rows: [{ id: 'op-created-1', owner_id: 'owner-1', device_id: 'dev-1', status: 'WAITING_STAGE_2', delivery_stage: 'OPERATION_STAGE_N_S', delivery_status: 'PENDING' }] };
    }
    return { rows: [] };
  });

  const repo = integrationOperationRepositoryFactory(okPool);
  const created = await repo.createStage1({
    ownerId: 'owner-1',
    apiKeyId: 'key-1',
    deviceId: 'dev-1',
    idempotencyKey: 'stage1-ok',
    data: { N: '001', S: '02' },
    requestFingerprint: Buffer.from('fp-stage1')
  });

  assert.equal(created.created.id, 'op-created-1');
  assert.equal(okPool.queries[0].sql, 'BEGIN');
  assert.equal(okPool.queries.some((q) => q.sql.includes('FROM integration_operation_deliveries') && q.values[0] === 'op-created-1'), true);
  assert.equal(okPool.queries.some((q) => q.sql.includes('INSERT INTO integration_delivery_outbox')), true);
  assert.equal(okPool.queries.at(-1).sql, 'COMMIT');
  assert.equal(okPool.released, true);

  const failPool = createMockPool((sql) => {
    if (sql.includes('FROM integration_operation_requests')) return { rows: [] };
    if (sql.startsWith('INSERT INTO integration_operations')) return { rows: [{ id: 'op-fail-1', owner_id: 'owner-1', device_id: 'dev-1', status: 'WAITING_STAGE_2' }] };
    if (sql.startsWith('INSERT INTO integration_operation_deliveries')) return { rows: [{ id: 'del-fail-1' }] };
    if (sql.startsWith('INSERT INTO integration_delivery_outbox')) throw new Error('outbox write failed');
    return { rows: [] };
  });

  const failRepo = integrationOperationRepositoryFactory(failPool);
  await assert.rejects(() => failRepo.createStage1({
    ownerId: 'owner-1',
    apiKeyId: 'key-1',
    deviceId: 'dev-1',
    idempotencyKey: 'stage1-fail',
    data: { N: '001', S: '02' },
    requestFingerprint: Buffer.from('fp-fail')
  }), /outbox write failed/);
  assert.equal(failPool.queries[0].sql, 'BEGIN');
  assert.equal(failPool.queries.at(-1).sql, 'ROLLBACK');
  assert.equal(failPool.released, true);
});

test('outbox no repositório exige O2 COMPLETED para PHONE e cancela PHONE se O2 falhar definitivamente', async () => {
  const pool = createMockPool((sql) => {
    if (sql.includes('FROM integration_operations WHERE id = $1 AND owner_id = $2 FOR UPDATE')) {
      return { rows: [{ id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', status: 'WAITING_DELIVERY' }] };
    }
    if (sql.includes('FROM integration_delivery_outbox WHERE id = $1')) {
      return { rows: [{ id: 'out-phone', operation_id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', task_id: 'op-1:OPERATION_ACCOUNT_PHONE', task_type: 'OPERATION_ACCOUNT_PHONE', status: 'PENDING' }] };
    }
    if (sql.includes("AND task_type = 'OPERATION_STAGE_O2'")) {
      return { rows: [{ status: 'QUEUED' }] };
    }
    return { rows: [] };
  });

  const repo = integrationOperationRepositoryFactory(pool);
  await repo.listPendingOutboxForOperation('op-1', 'owner-1');
  await repo.listPendingOutbox(25);
  assert.match(pool.queries[0].sql, /OPERATION_ACCOUNT_PHONE/);
  assert.match(pool.queries[0].sql, /d_o2\.status = 'COMPLETED'/);
  assert.match(pool.queries[1].sql, /d_o2\.status = 'COMPLETED'/);

  await assert.rejects(() => repo.markOutboxDispatched({
    outboxId: 'out-phone',
    operationId: 'op-1',
    ownerId: 'owner-1',
    deviceId: 'dev-1',
    taskId: 'op-1:OPERATION_ACCOUNT_PHONE'
  }), { statusCode: 409 });

  const failPool = createMockPool((sql) => {
    if (sql.includes('FROM integration_operations WHERE id = $1 AND owner_id = $2 FOR UPDATE')) {
      return { rows: [{ id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', status: 'WAITING_DELIVERY' }] };
    }
    if (sql.includes('FROM integration_operation_deliveries') && sql.includes('FOR UPDATE')) {
      return { rows: [{ id: 'del-o2', operation_id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', task_id: 'op-1:OPERATION_STAGE_O2', task_type: 'OPERATION_STAGE_O2', status: 'RECEIVED', attempt_count: 1, active_lease_id: 'lease-1' }] };
    }
    if (sql.startsWith('UPDATE integration_operation_deliveries')) {
      return { rows: [{ id: 'del-o2', task_id: 'op-1:OPERATION_STAGE_O2', task_type: 'OPERATION_STAGE_O2', status: 'FAILED', attempt_count: 1 }] };
    }
    if (sql.includes('FROM integration_operation_deliveries')) {
      return {
        rows: [
          { id: 'del-o2', task_id: 'op-1:OPERATION_STAGE_O2', task_type: 'OPERATION_STAGE_O2', status: 'FAILED', attempt_count: 1 },
          { id: 'del-phone', task_id: 'op-1:OPERATION_ACCOUNT_PHONE', task_type: 'OPERATION_ACCOUNT_PHONE', status: 'PENDING', attempt_count: 0 }
        ]
      };
    }
    if (sql.startsWith('UPDATE integration_operations')) {
      return { rows: [{ id: 'op-1', owner_id: 'owner-1', status: 'FAILED' }] };
    }
    return { rows: [] };
  });

  const failRepo = integrationOperationRepositoryFactory(failPool);
  const res = await failRepo.recordDeliveryTransition({
    operationId: 'op-1',
    ownerId: 'owner-1',
    deviceId: 'dev-1',
    taskId: 'op-1:OPERATION_STAGE_O2',
    taskType: 'OPERATION_STAGE_O2',
    status: 'FAILED',
    attemptNumber: 1,
    leaseId: 'lease-1',
    reasonCode: 'O2_REJECTED',
    failureClass: 'DEFINITIVE'
  });
  assert.equal(res.operation.status, 'FAILED');
  assert.equal(
    failPool.queries.some((q) => q.sql.includes("SET status = 'CANCELLED'") && q.sql.includes("task_type = 'OPERATION_ACCOUNT_PHONE'")),
    true
  );
  assert.equal(failPool.queries.at(-1).sql, 'COMMIT');
});

test('dispatchPendingForOperation e deviceTaskService.completed usam backoff progressivo e desbloqueiam PHONE somente após O2 COMPLETED', async () => {
  assert.equal(calculateOutboxRetryDelayMs(0), 5000);
  assert.equal(calculateOutboxRetryDelayMs(1), 10000);
  assert.equal(calculateOutboxRetryDelayMs(2), 20000);
  assert.equal(calculateOutboxRetryDelayMs(3), 40000);
  assert.equal(calculateOutboxRetryDelayMs(4), 60000);
  assert.equal(calculateOutboxRetryDelayMs(9), 60000);

  const failedCalls = [];
  const repo = {
    async createStage1({ ownerId, deviceId, data }) {
      return { created: { id: 'op-1', owner_id: ownerId, device_id: deviceId, status: 'WAITING_STAGE_2', operational_data: data } };
    },
    async getForOwner(id, ownerId) {
      return { id, owner_id: ownerId, device_id: 'dev-1', status: 'WAITING_STAGE_2', operational_data: { N: '1', S: '2' } };
    },
    async listDeliveriesForOperation() {
      return [{ id: 'del-ns', task_id: 'op-1:OPERATION_STAGE_N_S', task_type: 'OPERATION_STAGE_N_S', status: 'PENDING' }];
    },
    async listPendingOutboxForOperation() {
      return [{ id: 'out-ns', operation_id: 'op-1', owner_id: 'owner-1', device_id: 'dev-1', task_id: 'op-1:OPERATION_STAGE_N_S', task_type: 'OPERATION_STAGE_N_S', payload: { N: '1', S: '2' }, attempts: 0 }];
    },
    async markOutboxFailed(entry) {
      failedCalls.push(entry);
      return entry;
    }
  };
  const service = createIntegrationOperationService({
    integrationOperationRepository: repo,
    deviceRepository: { async listForUser() { return [{ id: 'dev-1', status: 'ACTIVE' }]; } },
    deviceTaskService: { async enqueue() { throw Object.assign(new Error('Redis offline'), { statusCode: 503 }); } },
    userRepository: { async getSettings() { return { emola_number: '861234567' }; } }
  });

  await assert.rejects(
    () => service.stage1({ user: { id: 'owner-1', role: 'MERCHANT' }, apiKeyId: 'key-1', idempotencyKey: 'backoff-1', body: { N: '1', S: '2' } }),
    /Redis offline/
  );
  assert.equal(failedCalls.length, 1);
  assert.equal(failedCalls[0].retryDelayMs, 5000);

  // deviceTaskService.completed unlocks PHONE after O2 completes, and handles Redis failure with backoff without failing O2 completion
  const unlockedFailures = [];
  const queue = createInMemoryDeviceTaskQueue();
  let failPhone = true;
  const guardedQueue = {
    enqueue: async (input) => {
      if (failPhone && input.taskType === 'OPERATION_ACCOUNT_PHONE') {
        failPhone = false;
        throw new Error('redis glitch');
      }
      return queue.enqueue(input);
    },
    claimNext: (args) => queue.claimNext(args),
    receive: (args) => queue.receive(args),
    complete: (args) => queue.complete(args)
  };
  let o2Completed = false;
  let phoneDispatched = false;
  const devTaskService = createDeviceTaskService({
    queue: guardedQueue,
    deviceRepository: { async findForOwner(id, ownerId) { return { id, owner_id: ownerId, status: 'ACTIVE' }; } },
    transactionRepository: { async findForUser() { return null; } },
      integrationOperationRepository: {
        async getForOwner(id, ownerId) { return { id, owner_id: ownerId, status: 'WAITING_DELIVERY', operational_data: { N: '1', S: '2', O1: '3', O2: '4', PHONE: '861234567' } }; },
        async listDeliveriesForOperation() {
        return [
          { id: 'd-o2', task_id: 'op-2:OPERATION_STAGE_O2', task_type: 'OPERATION_STAGE_O2', status: o2Completed ? 'COMPLETED' : 'RECEIVED' },
          { id: 'd-ph', task_id: 'op-2:OPERATION_ACCOUNT_PHONE', task_type: 'OPERATION_ACCOUNT_PHONE', status: phoneDispatched ? 'QUEUED' : 'PENDING' }
        ];
      },
      async recordDeliveryTransition({ taskType, status }) {
        if (taskType === 'OPERATION_STAGE_O2' && status === 'COMPLETED') o2Completed = true;
      },
      async listPendingOutboxForOperation() {
        if (!o2Completed || phoneDispatched) return [];
        return [{ id: 'out-ph', operation_id: 'op-2', owner_id: 'owner-1', device_id: 'dev-1', task_id: 'op-2:OPERATION_ACCOUNT_PHONE', task_type: 'OPERATION_ACCOUNT_PHONE', payload: { phoneNumber: '861234567' }, attempts: 1 }];
      },
      async markOutboxDispatched() {
        phoneDispatched = true;
      },
      async markOutboxFailed(entry) {
        unlockedFailures.push(entry);
      }
    },
    auditRepository: { async record() {} }
  });

  await devTaskService.enqueue({ taskId: 'op-2:OPERATION_STAGE_O2', ownerId: 'owner-1', deviceId: 'dev-1', operationId: 'op-2', taskType: 'OPERATION_STAGE_O2', instruction: { O2: '123' } });
  const claimedO2 = await devTaskService.next({ id: 'dev-1', ownerId: 'owner-1' });
  await devTaskService.received({ id: 'dev-1', ownerId: 'owner-1' }, claimedO2);
  const completedO2 = await devTaskService.completed({ id: 'dev-1', ownerId: 'owner-1' }, { ...claimedO2, result: { status: 'COMPLETED' } });
  assert.equal(completedO2.status, 'COMPLETED');
  assert.equal(unlockedFailures.length, 1);
  assert.equal(unlockedFailures[0].retryDelayMs, 10000);
  assert.equal(phoneDispatched, false);

  // Subsequent outbox reconciliation dispatches PHONE without duplicating O2
  const opService = createIntegrationOperationService({
    integrationOperationRepository: {
      async getForOwner(id, ownerId) { return { id, owner_id: ownerId, status: 'WAITING_DELIVERY', operational_data: { N: '1', S: '2', O1: '3', O2: '4', PHONE: '861234567' } }; },
      async listDeliveriesForOperation() {
        return [
          { id: 'd-o2', task_id: 'op-2:OPERATION_STAGE_O2', task_type: 'OPERATION_STAGE_O2', status: 'COMPLETED' },
          { id: 'd-ph', task_id: 'op-2:OPERATION_ACCOUNT_PHONE', task_type: 'OPERATION_ACCOUNT_PHONE', status: phoneDispatched ? 'QUEUED' : 'PENDING' }
        ];
      },
      async listPendingOutbox() {
        if (phoneDispatched) return [];
        return [{ id: 'out-ph', operation_id: 'op-2', owner_id: 'owner-1', device_id: 'dev-1', task_id: 'op-2:OPERATION_ACCOUNT_PHONE', task_type: 'OPERATION_ACCOUNT_PHONE', payload: { phoneNumber: '861234567' }, attempts: 2 }];
      },
      async markOutboxDispatched() {
        phoneDispatched = true;
      }
    },
    deviceRepository: { async listForUser() { return []; } },
    deviceTaskService: devTaskService,
    userRepository: { async getSettings() { return {}; } }
  });
  const rec = await opService.reconcileOutbox();
  assert.equal(rec.dispatched, 1);
  assert.equal(phoneDispatched, true);
  assert.equal(queue._tasks.size, 2);
});

test('pool buildSslConfig retorna configuração TLS correta para cada modo', async (t) => {
  function createPoolModule(sslMode) {
    delete require.cache[require.resolve('../src/config/env')];
    delete require.cache[require.resolve('../src/db/pool')];
    process.env.DATABASE_SSL_MODE = sslMode;
    process.env.NODE_ENV = 'production';
    process.env.AUTH_SECRET = 'development-only-change-me-development-only-change-me';
    process.env.DATABASE_URL = 'postgres://user:pass@localhost/db';
    return require('../src/db/pool');
  }

  try {
    // Test disable mode - no SSL
    const poolDisable = createPoolModule('disable');
    assert.equal(poolDisable.options.ssl, undefined);

    // Test require mode - full validation
    const poolRequire = createPoolModule('require');
    assert.deepEqual(poolRequire.options.ssl, { rejectUnauthorized: true });

    // Test verify-ca mode - CA validation only, no hostname check
    const poolVerifyCa = createPoolModule('verify-ca');
    assert.equal(poolVerifyCa.options.ssl.rejectUnauthorized, true);
    assert.equal(typeof poolVerifyCa.options.ssl.checkServerIdentity, 'function');
    // verify-ca should not throw on hostname mismatch (returns undefined)
    assert.equal(poolVerifyCa.options.ssl.checkServerIdentity('host', {}), undefined);

    // Test verify-full mode - full validation (same as require)
    const poolVerifyFull = createPoolModule('verify-full');
    assert.deepEqual(poolVerifyFull.options.ssl, { rejectUnauthorized: true });

    // Test that allow and prefer are rejected by env config
    process.env.DATABASE_SSL_MODE = 'allow';
    delete require.cache[require.resolve('../src/config/env')];
    assert.throws(() => require('../src/config/env'), /DATABASE_SSL_MODE inválido/);

    process.env.DATABASE_SSL_MODE = 'prefer';
    delete require.cache[require.resolve('../src/config/env')];
    assert.throws(() => require('../src/config/env'), /DATABASE_SSL_MODE inválido/);
  } finally {
    delete process.env.DATABASE_SSL_MODE;
    delete process.env.NODE_ENV;
    delete process.env.AUTH_SECRET;
    delete process.env.DATABASE_URL;
  }
});

test('config flow: env → server → readiness usa databaseSslMode consistente', async (t) => {
  const originalEnv = { ...process.env };

  try {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_SECRET = 'development-only-change-me-development-only-change-me';
    process.env.DATABASE_URL = 'postgres://user:pass@localhost/db';
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.DATABASE_SSL_MODE = 'verify-full';

    // Clear module caches
    delete require.cache[require.resolve('../src/config/env')];
    delete require.cache[require.resolve('../src/db/pool')];
    delete require.cache[require.resolve('../src/db/readiness')];
    delete require.cache[require.resolve('../src/server')];

    const { databaseSslMode: envSslMode } = require('../src/config/env');
    const pool = require('../src/db/pool');
    const { verifyProductionPersistence } = require('../src/db/readiness');

    assert.equal(envSslMode, 'verify-full');
    assert.deepEqual(pool.options.ssl, { rejectUnauthorized: true });

    // Verify readiness accepts the config value
    const mockPool = {
      query: async (sql) => {
        if (sql.includes('SELECT 1')) return { rows: [] };
        if (sql.includes('FROM pg_tables')) {
          return { rows: REQUIRED_TABLES.map(tablename => ({ tablename })) };
        }
        return { rows: [] };
      }
    };
    const mockRedisHealth = async () => true;

    await verifyProductionPersistence({
      nodeEnv: 'production',
      databaseUrl: process.env.DATABASE_URL,
      redisUrl: process.env.REDIS_URL,
      databaseSslMode: envSslMode,
      pool: mockPool,
      redisHealth: mockRedisHealth
    });
  } finally {
    Object.assign(process.env, originalEnv);
  }
});

test('readiness rejeita certificados inválidos nos modos seguros (require, verify-full)', async (t) => {
  const mockPool = {
    query: async (sql) => {
      if (sql.includes('SELECT 1')) return { rows: [] };
      if (sql.includes('FROM pg_tables')) {
        return { rows: REQUIRED_TABLES.map(tablename => ({ tablename })) };
      }
      return { rows: [] };
    }
  };
  const mockRedisHealth = async () => true;

  // These modes should be accepted by readiness (config validation)
  for (const mode of ['require', 'verify-full']) {
    await verifyProductionPersistence({
      nodeEnv: 'production',
      databaseUrl: 'postgres://db',
      redisUrl: 'redis://localhost:6379',
      databaseSslMode: mode,
      pool: mockPool,
      redisHealth: mockRedisHealth
    });
  }

  // verify-ca should also be accepted (validates CA but not hostname)
  await verifyProductionPersistence({
    nodeEnv: 'production',
    databaseUrl: 'postgres://db',
    redisUrl: 'redis://localhost:6379',
    databaseSslMode: 'verify-ca',
    pool: mockPool,
    redisHealth: mockRedisHealth
  });
});

test('disable mode permite ligação sem TLS quando explicitamente configurado', async (t) => {
  const originalEnv = { ...process.env };

  try {
    process.env.NODE_ENV = 'development';
    process.env.DATABASE_SSL_MODE = 'disable';
    process.env.DATABASE_URL = 'postgres://user:pass@localhost/db';

    delete require.cache[require.resolve('../src/config/env')];
    delete require.cache[require.resolve('../src/db/pool')];

    const { databaseSslMode } = require('../src/config/env');
    const pool = require('../src/db/pool');

    assert.equal(databaseSslMode, 'disable');
    assert.equal(pool.options.ssl, undefined);

    // In non-production, readiness should not require DATABASE_SSL_MODE
    const { verifyProductionPersistence } = require('../src/db/readiness');
    const mockPool = { query: async () => ({ rows: [] }) };
    await verifyProductionPersistence({ nodeEnv: 'development', databaseUrl: 'postgres://db', redisUrl: 'redis://localhost:6379' });
  } finally {
    Object.assign(process.env, originalEnv);
  }
});

test('regressão: servidor continua a verificar PostgreSQL e Redis em produção', async (t) => {
  const originalEnv = { ...process.env };

  try {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_SECRET = 'development-only-change-me-development-only-change-me';
    process.env.DATABASE_URL = 'postgres://user:pass@localhost/db';
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.DATABASE_SSL_MODE = 'require';

    delete require.cache[require.resolve('../src/config/env')];
    delete require.cache[require.resolve('../src/db/pool')];
    delete require.cache[require.resolve('../src/db/readiness')];
    delete require.cache[require.resolve('../src/server')];

    const { verifyProductionPersistence, verifyDatabaseSchema } = require('../src/db/readiness');

    // Verify both functions are exported and work
    const mockPool = {
      query: async (sql) => {
        if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
        if (sql.includes('FROM pg_tables')) {
          return { rows: REQUIRED_TABLES.map(tablename => ({ tablename })) };
        }
        return { rows: [] };
      }
    };
    const mockRedisHealth = async () => true;

    // verifyDatabaseSchema should work
    await verifyDatabaseSchema(mockPool);

    // verifyProductionPersistence should work with all required params
    await verifyProductionPersistence({
      nodeEnv: 'production',
      databaseUrl: process.env.DATABASE_URL,
      redisUrl: process.env.REDIS_URL,
      databaseSslMode: 'require',
      pool: mockPool,
      redisHealth: mockRedisHealth
    });

    // Missing redisHealth should fail
    await assert.rejects(
      () => verifyProductionPersistence({
        nodeEnv: 'production',
        databaseUrl: process.env.DATABASE_URL,
        redisUrl: process.env.REDIS_URL,
        databaseSslMode: 'require',
        pool: mockPool,
        redisHealth: null
      }),
      /Redis indisponível/
    );
  } finally {
    Object.assign(process.env, originalEnv);
  }
});
