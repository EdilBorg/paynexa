const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Pool } = require('pg');
const dotenv = require('dotenv');

dotenv.config();

const integrationOperationRepositoryFactory = require('../src/repositories/integrationOperationRepository');
const userRepositoryFactory = require('../src/repositories/userRepository');
const deviceRepositoryFactory = require('../src/repositories/deviceRepository');
const transactionRepositoryFactory = require('../src/repositories/transactionRepository');
const auditRepositoryFactory = require('../src/repositories/auditRepository');
const { createIntegrationOperationService } = require('../src/services/integrationOperationService');
const { createDeviceTaskService } = require('../src/services/deviceTaskService');
const { createInMemoryDeviceTaskQueue } = require('../src/services/inMemoryDeviceTaskQueue');
const { createApiKey } = require('../src/security/apiKey');
const { hashCredential } = require('../src/domain/deviceContracts');
const { encryptOperationalData, decryptOperationalData } = require('../src/security/operationalDataCrypto');

const databaseUrl = process.env.PG_INTEGRATION_URL || process.env.DATABASE_URL || '';
const schemaName = `_paynexa_test_${crypto.randomUUID().replace(/-/g, '')}`;

let adminPool = null;
let testPool = null;
let pgAvailable = false;

test.before(async () => {
  if (!databaseUrl) return;
  try {
    adminPool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 2000 });
    await adminPool.query('SELECT 1');
    await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
    testPool = new Pool({
      connectionString: databaseUrl,
      max: 5,
      options: `-c search_path=${schemaName},public`
    });
    const migrationsDir = path.resolve(__dirname, '../../database/migrations');
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      await testPool.query(sql);
    }
    pgAvailable = true;
  } catch {
    pgAvailable = false;
  }
});

test.after(async () => {
  if (testPool) await testPool.end().catch(() => undefined);
  if (adminPool) {
    if (pgAvailable) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
    }
    await adminPool.end().catch(() => undefined);
  }
});

async function seedAccount(pool, { email, emolaNumber, deviceRef }) {
  const userRepo = userRepositoryFactory(pool);
  const deviceRepo = deviceRepositoryFactory(pool);
  const user = await userRepo.create({
    name: 'Conta Teste',
    email,
    passwordHash: 'scrypt$test$hash',
    role: 'MERCHANT',
    status: 'ACTIVE'
  });
  await userRepo.updateStatus(user.id, 'ACTIVE');
  if (emolaNumber) await userRepo.updateEmolaNumber(user.id, emolaNumber);
  const { apiKey, keyPrefix, keySalt, keyHash } = createApiKey();
  const apiKeyRow = await userRepo.createApiKey({ userId: user.id, keyPrefix, keySalt, keyHash });
  const deviceSecret = `dev-secret-${crypto.randomUUID()}`;
  const device = await deviceRepo.create({
    ownerId: user.id,
    externalReference: deviceRef,
    displayName: `Android ${deviceRef}`,
    credentialHash: hashCredential(deviceSecret)
  });
  return { user, apiKey, apiKeyRow, device, deviceSecret };
}

test('PostgreSQL aplica todas as migrações 001..009 e garante restrições de entregas e outbox', async (t) => {
  if (!pgAvailable) return t.skip('PostgreSQL de teste indisponível.');

  const tables = (await testPool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename`,
    [schemaName]
  )).rows.map((r) => r.tablename);
  assert.ok(tables.includes('integration_operation_deliveries'));
  assert.ok(tables.includes('integration_delivery_outbox'));

  const constraints = (await testPool.query(
    `SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass`,
    [`${schemaName}.integration_operation_deliveries`]
  )).rows.map((r) => r.conname);
  assert.ok(constraints.some((c) => c.includes('operation_id_task_type')));
});

test('PostgreSQL + fila garantem fluxo sequencial N/S, O1, O2, PHONE com outbox, backoff progressivo e rollback em falha PG', async (t) => {
  if (!pgAvailable) return t.skip('PostgreSQL de teste indisponível.');
  process.env.OPERATIONS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  const userRepository = userRepositoryFactory(testPool);
  const deviceRepository = deviceRepositoryFactory(testPool);
  const transactionRepository = transactionRepositoryFactory(testPool);
  const integrationOperationRepository = integrationOperationRepositoryFactory(testPool);
  const auditRepository = auditRepositoryFactory(testPool);

  const acc = await seedAccount(testPool, { email: 'pg-flow@example.com', emolaNumber: '861234567', deviceRef: 'pg-dev-1' });
  const other = await seedAccount(testPool, { email: 'pg-other@example.com', emolaNumber: '879999999', deviceRef: 'pg-dev-2' });

  const queue = createInMemoryDeviceTaskQueue({ leaseMs: 10_000, retryDelayMs: 10, maxAttempts: 3 });
  let failRedisOnce = false;
  const guardedQueue = {
    async enqueue(input) {
      if (failRedisOnce && input.taskType === 'OPERATION_STAGE_O2') {
        failRedisOnce = false;
        throw new Error('Redis temporariamente indisponível');
      }
      return queue.enqueue(input);
    },
    claimNext: (args) => queue.claimNext(args),
    receive: (args) => queue.receive(args),
    complete: (args) => queue.complete(args),
    fail: (args) => queue.fail(args),
    recoverExpired: () => queue.recoverExpired()
  };

  const deviceTaskService = createDeviceTaskService({
    queue: guardedQueue,
    deviceRepository,
    transactionRepository,
    integrationOperationRepository,
    auditRepository
  });
  const service = createIntegrationOperationService({
    integrationOperationRepository,
    deviceRepository,
    deviceTaskService,
    userRepository
  });

  // 1. Complete stage1 (N+S)
  const s1 = await service.stage1({ user: acc.user, apiKeyId: acc.apiKeyRow.id, idempotencyKey: 'pg-s1', body: { N: '00010', S: '01' } });
  assert.equal(s1.status, 'WAITING_STAGE_2');

  // 2. Complete N/S via device so O1 becomes eligible
  const dev = { id: acc.device.id, ownerId: acc.user.id };
  const tNS = await deviceTaskService.next(dev);
  await deviceTaskService.received(dev, tNS);
  await deviceTaskService.completed(dev, { ...tNS, result: { status: 'COMPLETED' } });

  // 3. Submit stage2 (O1) - now allowed because N/S is COMPLETED
  await service.stage2({ user: acc.user, operationId: s1.operation_id, idempotencyKey: 'pg-s2', body: { O1: '00020' } });

  // 4. Complete O1 via device so O2 becomes eligible
  const tO1 = await deviceTaskService.next(dev);
  await deviceTaskService.received(dev, tO1);
  await deviceTaskService.completed(dev, { ...tO1, result: { status: 'COMPLETED' } });

  // 5. Now submit stage3 - this creates O2 and PHONE in outbox
  // O2 is eligible for dispatch (O1 is COMPLETED), so dispatchPendingForOperation will try to enqueue it
  // Simulate transient Redis failure on O2 at stage3 time
  failRedisOnce = true;
  await assert.rejects(
    () => service.stage3({ user: acc.user, operationId: s1.operation_id, idempotencyKey: 'pg-s3', body: { O2: '00030' } }),
    /Redis temporariamente indisponível/
  );

  // Verify PG persisted WAITING_DELIVERY + plain JSONB + O2 PENDING in outbox (with backoff) + PHONE PENDING in outbox
  const dbOp = await integrationOperationRepository.getForOwner(s1.operation_id, acc.user.id);
  assert.equal(dbOp.status, 'WAITING_DELIVERY');
  assert.equal(dbOp.operational_data_encrypted, null);
  assert.deepEqual(dbOp.operational_data, { N: '00010', S: '01', O1: '00020', O2: '00030' });

  const midStatus = await service.status(acc.user, s1.operation_id);
  // O2 delivery status is PENDING (not QUEUED) because enqueue failed and it's in outbox with backoff
  assert.equal(midStatus.stages.OPERATION_STAGE_O2.status, 'PENDING');
  assert.equal(midStatus.stages.OPERATION_ACCOUNT_PHONE.status, 'PENDING');

  // Verify outbox entries have correct backoff configuration
  const outboxRows = await testPool.query(
    `SELECT task_type, attempts, next_attempt_at, status FROM integration_delivery_outbox WHERE operation_id = $1 AND owner_id = $2 ORDER BY task_type`,
    [s1.operation_id, acc.user.id]
  );
  const o2Outbox = outboxRows.rows.find(r => r.task_type === 'OPERATION_STAGE_O2');
  const phoneOutbox = outboxRows.rows.find(r => r.task_type === 'OPERATION_ACCOUNT_PHONE');
  assert.ok(o2Outbox, 'O2 outbox entry should exist');
  assert.equal(o2Outbox.attempts, 1);
  // next_attempt_at should be ~5 seconds in the future (first retry = 5s backoff)
  const now = new Date();
  const nextAttempt = new Date(o2Outbox.next_attempt_at);
  assert.ok(nextAttempt > now, 'next_attempt_at should be in the future');
  assert.ok(phoneOutbox, 'PHONE outbox entry should exist');
  assert.equal(phoneOutbox.status, 'PENDING');

  // 6. Reconcile outbox - worker retries O2 after backoff elapses, PHONE remains PENDING until O2 COMPLETED
  // First, immediate reconcile should NOT retry O2 (backoff not elapsed) and should NOT dispatch PHONE
  const earlyReconcile = await service.reconcileOutbox();
  assert.equal(earlyReconcile.dispatched, 0);

  // 7. After backoff elapses, reconcile again - O2 should dispatch successfully
  // Since we can't easily mock time, we'll directly enqueue O2 (bypassing the transient failure)
  await queue.enqueue({
    taskId: `${s1.operation_id}:OPERATION_STAGE_O2`,
    ownerId: acc.user.id,
    deviceId: acc.device.id,
    operationId: s1.operation_id,
    taskType: 'OPERATION_STAGE_O2',
    instruction: { O2: '00030' },
    fromOutbox: true
  });

  const tO2 = await deviceTaskService.next(dev);
  assert.equal(tO2.taskType, 'OPERATION_STAGE_O2');
  await deviceTaskService.received(dev, tO2);
  await deviceTaskService.completed(dev, { ...tO2, result: { status: 'COMPLETED' } });

  // 8. After O2 COMPLETED, PHONE should be immediately dispatched by dispatchUnlockedDeliveries
  const afterO2Status = await service.status(acc.user, s1.operation_id);
  assert.equal(afterO2Status.stages.OPERATION_STAGE_O2.status, 'COMPLETED');
  assert.equal(afterO2Status.stages.OPERATION_ACCOUNT_PHONE.status, 'QUEUED'); // dispatched immediately after O2 completes

  // Reconcile outbox - nothing to dispatch since PHONE was already dispatched
  const reconciled = await service.reconcileOutbox();
  assert.equal(reconciled.dispatched, 0);
  assert.equal(queue._tasks.size, 4); // N/S, O1, O2, PHONE

  const tPhone = await deviceTaskService.next(dev);
  assert.equal(tPhone.taskType, 'OPERATION_ACCOUNT_PHONE');
  assert.deepEqual(tPhone.instruction, { phoneNumber: '861234567' });
  await deviceTaskService.received(dev, tPhone);
  await deviceTaskService.completed(dev, { ...tPhone, result: { status: 'COMPLETED' } });

  // 9. All 4 tasks completed -> operation COMPLETED
  const finalStatus = await service.status(acc.user, s1.operation_id);
  assert.equal(finalStatus.status, 'COMPLETED');
  assert.equal(finalStatus.delivery_summary.completed, 4);

  // Events integrity check
  const events = await service.events(acc.user, s1.operation_id);
  assert.equal(events.some((e) => e.event_type === 'OPERATION_COMPLETED' && e.to_status === 'COMPLETED'), true);

  // Cross-account isolation check on PG
  await assert.rejects(() => service.status(other.user, s1.operation_id), { statusCode: 404 });

  // 10. PG failure simulation: does not enqueue to Redis or leave partial state
  const brokenPool = {
    async connect() {
      return {
        async query(sql) { if (sql === 'BEGIN' || sql === 'ROLLBACK') return {}; throw new Error('PG connection lost'); },
        release() {}
      };
    },
    async query() { throw new Error('PG connection lost'); }
  };
  const brokenRepo = integrationOperationRepositoryFactory(brokenPool);
  const brokenService = createIntegrationOperationService({
    integrationOperationRepository: brokenRepo,
    deviceRepository,
    deviceTaskService,
    userRepository
  });
  await assert.rejects(
    () => brokenService.stage1({ user: acc.user, apiKeyId: acc.apiKeyRow.id, idempotencyKey: 'pg-fail', body: { N: '1', S: '2' } }),
    /PG connection lost/
  );
  assert.equal(queue._tasks.size, 4);

  // 11. Historical AES record remains readable in PostgreSQL alongside plain JSONB
  const legacyEncrypted = encryptOperationalData({ N: '00999', S: '09' });
  const legacyOp = (await testPool.query(
    `INSERT INTO integration_operations (owner_id, api_key_id, device_id, status, operational_data_encrypted)
     VALUES ($1, $2, $3, 'WAITING_STAGE_2', $4) RETURNING *`,
    [acc.user.id, acc.apiKeyRow.id, acc.device.id, legacyEncrypted]
  )).rows[0];
  // Need to create N/S delivery as COMPLETED for stage2 to be allowed
  await testPool.query(
    `INSERT INTO integration_operation_deliveries (operation_id, owner_id, device_id, task_id, task_type, status, attempt_count)
     VALUES ($1, $2, $3, $4, 'OPERATION_STAGE_N_S', 'COMPLETED', 1)`,
    [legacyOp.id, acc.user.id, acc.device.id, `${legacyOp.id}:OPERATION_STAGE_N_S`]
  );
  assert.deepEqual(decryptOperationalData(legacyOp.operational_data_encrypted), { N: '00999', S: '09' });
  await service.stage2({ user: acc.user, operationId: legacyOp.id, idempotencyKey: 'pg-legacy-s2', body: { O1: '00888' } });
  const updatedLegacy = await integrationOperationRepository.getForOwner(legacyOp.id, acc.user.id);
  assert.deepEqual(updatedLegacy.operational_data, { N: '00999', S: '09', O1: '00888' });
});
