const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const IORedis = require('ioredis');
const { createRedisDeviceTaskQueue } = require('../src/services/redisDeviceTaskQueue');
const { startDeviceTaskWorker } = require('../src/workers/deviceTaskWorker');

const redisUrl = process.env.REDIS_INTEGRATION_URL;
const redisPort = Number(process.env.REDIS_INTEGRATION_PORT);
const redisDir = process.env.REDIS_INTEGRATION_DIR;
const basePrefix = `paynexa:integration:${crypto.randomUUID()}`;
let prefix;
const integration = (name, fn) => test(name, { skip: !redisUrl }, fn);

function input(overrides = {}) {
  return { ownerId: `owner-synthetic-${crypto.randomUUID()}`, deviceId: `device-synthetic-${crypto.randomUUID()}`, operationId: `operation-synthetic-${crypto.randomUUID()}`, taskType: 'CHECK_OPERATION_STATUS', instruction: { command: 'check-status', reference: `SYNTHETIC-${crypto.randomUUID()}` }, maxAttempts: 2, ...overrides };
}
function client() { const redis = new IORedis(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 1000 }); redis.on('error', () => {}); return redis; }
function queue(redis, options = {}) { return createRedisDeviceTaskQueue({ redis, prefix, ...options }); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function keys(redis) { let cursor = '0'; const found = []; do { const result = await redis.scan(cursor, 'MATCH', `${basePrefix}:*`, 'COUNT', 100); cursor = result[0]; found.push(...result[1]); } while (cursor !== '0'); return found; }
async function removeTestKeys(redis) { const found = await keys(redis); if (found.length) await redis.del(...found); }

test.before(async () => {
  if (!redisUrl) return;
  assert.match(redisUrl || '', /^redis:\/\/127\.0\.0\.1:/, 'a suíte exige o Redis temporário do runner');
  assert.ok(redisPort > 0); assert.ok(redisDir);
  const redis = client(); await redis.ping(); await removeTestKeys(redis); await redis.quit();
});
test.beforeEach(() => { if (redisUrl) prefix = `${basePrefix}:${crypto.randomUUID()}`; });

test.after(async () => {
  if (!redisUrl) return;
  const redis = client(); await removeTestKeys(redis); await redis.quit();
  const { spawn } = require('node:child_process');
  await new Promise((resolve) => { const shutdown = spawn('redis-cli', ['-h', '127.0.0.1', '-p', String(redisPort), 'shutdown', 'nosave'], { stdio: 'ignore' }); shutdown.once('exit', resolve); shutdown.once('error', resolve); });
});

integration('Redis real impede dois claims simultâneos da mesma tarefa', async () => {
  const redis = client(); const first = queue(redis); const second = queue(client());
  try { const created = await first.enqueue(input()); const claims = await Promise.all([first.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }), second.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId })]); assert.equal(claims.filter(Boolean).length, 1); } finally { await first.close(); await second.close(); }
});

integration('Redis real mantém isolamento entre dispositivos', async () => {
  const redis = client(); const q = queue(redis);
  try { const created = await q.enqueue(input({ ownerId: 'owner-synthetic-isolation', deviceId: 'device-synthetic-a' })); assert.equal(await q.claimNext({ ownerId: created.ownerId, deviceId: 'device-synthetic-b' }), null); const own = await q.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }); assert.equal(own.deviceId, 'device-synthetic-a'); } finally { await q.close(); }
});

integration('Redis real mantém a tarefa após recriar o adapter', async () => {
  const firstRedis = client(); const first = queue(firstRedis); const created = await first.enqueue(input()); await first.close();
  const secondRedis = client(); const second = queue(secondRedis);
  try { const claimed = await second.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }); assert.equal(claimed.taskId, created.taskId); } finally { await second.close(); }
});

integration('Redis real recupera dados persistidos em AOF após reinício', async () => {
  const redis = client(); const q = queue(redis); const created = await q.enqueue(input()); assert.equal(await redis.exists(`${prefix}:device-task:${created.taskId}`), 1); await q.close();
  const { spawn } = require('node:child_process');
  const shutdown = spawn('redis-cli', ['-p', String(redisPort), 'shutdown', 'nosave']); await new Promise((resolve, reject) => { shutdown.once('error', reject); shutdown.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`redis-cli shutdown exited ${code}`))); });
  const restarted = spawn('redis-server', ['--port', String(redisPort), '--bind', '127.0.0.1', '--dir', redisDir, '--dbfilename', 'appendonly.aof', '--appendonly', 'yes', '--appendfsync', 'always', '--save', '']);
  restarted.unref();
  try {
    const check = client(); for (let attempt = 0; attempt < 50; attempt += 1) { try { if (await check.ping()) break; } catch { await sleep(20); } } const restored = queue(check); const claimed = await restored.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }); assert.equal(claimed.taskId, created.taskId); await restored.close();
  } finally { /* O runner encerra a instância reiniciada no finally global. */ }
});

integration('Redis real recupera lease expirado e não reabre tarefa concluída', async () => {
  const redis = client(); const q = queue(redis, { leaseMs: 500, retryBaseMs: 10 });
  try { const abandoned = await q.enqueue(input()); const claim = await q.claimNext({ ownerId: abandoned.ownerId, deviceId: abandoned.deviceId }); await sleep(550); await q.recoverExpired(); const recovered = await q.claimNext({ ownerId: abandoned.ownerId, deviceId: abandoned.deviceId }); assert.equal(recovered.taskId, abandoned.taskId); await q.receive(recovered); await q.complete({ ...recovered, result: { status: 'COMPLETED' } }); await q.recoverExpired(); assert.equal(await q.claimNext({ ownerId: abandoned.ownerId, deviceId: abandoned.deviceId }), null); } finally { await q.close(); }
});

integration('Redis real aplica retry, backoff e limite de tentativas', async () => {
  const redis = client(); const q = queue(redis, { retryBaseMs: 200 });
  try { const created = await q.enqueue(input({ maxAttempts: 2 })); const first = await q.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }); await q.receive(first); const retry = await q.fail({ ...first, failureClass: 'TRANSIENT', reasonCode: 'TIMEOUT' }); assert.equal(retry.retryScheduled, true); assert.equal(retry.task.status, 'AVAILABLE'); assert.ok(new Date(retry.task.availableAt).getTime() > Date.now()); await sleep(250); const second = await q.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }); await q.receive(second); const final = await q.fail({ ...second, failureClass: 'TRANSIENT', reasonCode: 'TIMEOUT' }); assert.equal(final.retryScheduled, false); assert.equal(final.task.status, 'FAILED'); assert.equal(await q.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }), null); } finally { await q.close(); }
});

integration('Redis real expira a tarefa e a limpeza remove referências órfãs', async () => {
  const redis = client(); const q = queue(redis, { taskTtlSeconds: 1 });
  try { const created = await q.enqueue(input()); await sleep(1200); await q.recoverExpired(); const exists = await redis.exists(`${prefix}:device-task:${created.taskId}`); const available = await redis.zrangebyscore(`${prefix}:device-available:${created.ownerId}:${created.deviceId}`, '-inf', '+inf'); const leases = await redis.zrangebyscore(`${prefix}:device-leases`, '-inf', '+inf'); assert.equal(exists, 0); assert.deepEqual(available, []); assert.deepEqual(leases, []); } finally { await q.close(); }
});

integration('Redis real respeita libertação condicional e renovação de lock', async () => {
  const redis = client(); const lock = `${prefix}:device-lock:manual`; const token = crypto.randomUUID(); await redis.set(lock, token, 'PX', 5000, 'NX'); const wrong = await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, lock, 'wrong'); const existsBefore = await redis.exists(lock); const renewed = await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end", 1, lock, token, '10000'); const ttl = await redis.pttl(lock); assert.equal(wrong, 0); assert.equal(existsBefore, 1); assert.equal(renewed, 1); assert.ok(ttl > 1000); const released = await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, lock, token); assert.equal(released, 1); assert.equal(await redis.exists(lock), 0); await redis.quit();
});

integration('Redis indisponível não produz sucesso falso e o estado permanece recuperável', async () => {
  const redis = client(); const q = queue(redis); const created = await q.enqueue(input()); const claimed = await q.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }); await q.receive(claimed); await redis.disconnect(); await assert.rejects(() => q.complete({ ...claimed, result: { status: 'COMPLETED' } })); const check = client(); try { const raw = await check.hgetall(`${prefix}:device-task:${created.taskId}`); assert.equal(raw.status, 'RECEIVED'); } finally { await check.quit(); }
});

integration('worker Redis real recupera lease após reinício', async () => {
  const producer = client(); const producerQueue = queue(producer, { leaseMs: 40, retryBaseMs: 10 }); const created = await producerQueue.enqueue(input()); const claimed = await producerQueue.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }); assert.equal(claimed.status, 'CLAIMED');
  const workerRedis = client(); const worker = startDeviceTaskWorker({ queue: queue(workerRedis, { leaseMs: 40, retryBaseMs: 10 }), intervalMs: 15 });
  try { await sleep(100); await worker.stop(); const recovered = await producerQueue.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }); assert.equal(recovered.taskId, created.taskId); } finally { await producerQueue.close(); }
});

integration('Redis real garante enqueue atómico concorrente e nunca reabre tarefa concluída ou falhada', async () => {
  const firstClient = client();
  const secondClient = client();
  const q1 = queue(firstClient);
  const q2 = queue(secondClient);
  try {
    const taskInput = input({ taskId: `op-atomic-${crypto.randomUUID()}:OPERATION_STAGE_O2` });
    const [r1, r2] = await Promise.all([q1.enqueue(taskInput), q2.enqueue(taskInput)]);
    assert.equal(r1.taskId, taskInput.taskId);
    assert.equal(r2.taskId, taskInput.taskId);
    assert.equal(await firstClient.zcard(`${prefix}:device-available:${taskInput.ownerId}:${taskInput.deviceId}`), 1);

    const claimed = await q1.claimNext({ ownerId: taskInput.ownerId, deviceId: taskInput.deviceId });
    // Concurrent enqueue while CLAIMED must NOT reset status or attemptNumber
    const duringClaim = await q2.enqueue(taskInput);
    assert.equal(duringClaim.status, 'CLAIMED');
    assert.equal(duringClaim.attemptNumber, 1);

    await q1.receive(claimed);
    await q1.complete({ ...claimed, result: { status: 'COMPLETED' } });

    // Enqueue replay after COMPLETED must NOT recreate or reopen
    const afterComplete = await q2.enqueue(taskInput);
    assert.equal(afterComplete.status, 'COMPLETED');
    assert.equal(await q1.claimNext({ ownerId: taskInput.ownerId, deviceId: taskInput.deviceId }), null);

    // Separate task that fails definitively must NOT reopen on enqueue replay
    const failInput = input({ taskId: `op-atomic-fail-${crypto.randomUUID()}:OPERATION_ACCOUNT_PHONE` });
    await q1.enqueue(failInput);
    const fc = await q1.claimNext({ ownerId: failInput.ownerId, deviceId: failInput.deviceId });
    await q1.receive(fc);
    await q1.fail({ ...fc, failureClass: 'DEFINITIVE', reasonCode: 'REJECTED' });
    const afterFail = await q2.enqueue(failInput);
    assert.equal(afterFail.status, 'FAILED');
    assert.equal(await q1.claimNext({ ownerId: failInput.ownerId, deviceId: failInput.deviceId }), null);
  } finally {
    await q1.close();
    await q2.close();
  }
});

integration('Redis real aplica backoff exponencial na expiração de lease, respeita maxAttempts e rejeita confirmação atrasada', async () => {
  const redis = client();
  const q = queue(redis, { leaseMs: 120, retryBaseMs: 80 });
  try {
    const created = await q.enqueue(input({ maxAttempts: 2 }));
    const attempt1 = await q.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId });
    assert.equal(attempt1.attemptNumber, 1);
    await sleep(160);

    // Delayed confirmation from attempt 1 must be rejected even before recovery ticks
    await assert.rejects(() => q.receive(attempt1), /lease/i);
    await assert.rejects(() => q.complete({ ...attempt1, result: { status: 'COMPLETED' } }), /lease/i);

    const recovered1 = await q.recoverExpired();
    assert.equal(recovered1.length, 1);
    assert.equal(recovered1[0].retryScheduled, true);

    // Wait past 80ms backoff -> claim attempt 2
    await sleep(100);
    const attempt2 = await q.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId });
    assert.equal(attempt2.attemptNumber, 2);
    assert.notEqual(attempt2.leaseId, attempt1.leaseId);

    // Expire attempt 2 -> maxAttempts reached -> must mark FAILED, no infinite retries
    await sleep(160);
    const recovered2 = await q.recoverExpired();
    assert.equal(recovered2.length, 1);
    assert.equal(recovered2[0].retryScheduled, false);
    assert.equal(recovered2[0].task.status, 'FAILED');
    assert.equal(recovered2[0].task.result.reasonCode, 'LEASE_EXPIRED');
    assert.equal(await q.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }), null);

    // Delayed confirmation from attempt 1 or 2 after FAILED must be rejected
    await assert.rejects(() => q.complete({ ...attempt1, result: { status: 'COMPLETED' } }), /lease/i);
    await assert.rejects(() => q.complete({ ...attempt2, result: { status: 'COMPLETED' } }), /lease|terminal/i);
  } finally {
    await q.close();
  }
});

integration('PostgreSQL + Redis real + worker: fluxo completo N/S, O1, O2, PHONE e recuperação de outbox e lease', async (t) => {
  const dotenv = require('dotenv');
  dotenv.config();
  const databaseUrl = process.env.PG_INTEGRATION_URL || process.env.DATABASE_URL || '';
  if (!databaseUrl) return t.skip('DATABASE_URL indisponível.');

  const fs = require('node:fs/promises');
  const path = require('node:path');
  const { Pool } = require('pg');
  const schemaName = `_paynexa_redis_pg_${crypto.randomUUID().replace(/-/g, '')}`;
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 2000 });
  let testPool = null;

  try {
    await adminPool.query('SELECT 1');
    await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
    testPool = new Pool({ connectionString: databaseUrl, max: 5, options: `-c search_path=${schemaName},public` });
    const migrationsDir = path.resolve(__dirname, '../../database/migrations');
    const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      await testPool.query(await fs.readFile(path.join(migrationsDir, file), 'utf8'));
    }

    const userRepo = require('../src/repositories/userRepository')(testPool);
    const deviceRepo = require('../src/repositories/deviceRepository')(testPool);
    const txRepo = require('../src/repositories/transactionRepository')(testPool);
    const opRepo = require('../src/repositories/integrationOperationRepository')(testPool);
    const auditRepo = require('../src/repositories/auditRepository')(testPool);
    const { createDeviceTaskService } = require('../src/services/deviceTaskService');
    const { createIntegrationOperationService } = require('../src/services/integrationOperationService');
    const { createApiKey } = require('../src/security/apiKey');
    const { hashCredential } = require('../src/domain/deviceContracts');

    const user = await userRepo.create({ name: 'PG Redis', email: `pgredis-${crypto.randomUUID()}@example.com`, passwordHash: 'scrypt$x$y', role: 'MERCHANT', status: 'ACTIVE' });
    await userRepo.updateStatus(user.id, 'ACTIVE');
    await userRepo.updateEmolaNumber(user.id, '871234567');
    const { keyPrefix, keySalt, keyHash } = createApiKey();
    const apiKeyRow = await userRepo.createApiKey({ userId: user.id, keyPrefix, keySalt, keyHash });
    const device = await deviceRepo.create({ ownerId: user.id, externalReference: 'pg-redis-dev', displayName: 'Android Real', credentialHash: hashCredential('secret-pg-redis') });

    const redis = client();
    const q = queue(redis, { leaseMs: 400, retryBaseMs: 20 });
    const deviceTaskService = createDeviceTaskService({ queue: q, deviceRepository: deviceRepo, transactionRepository: txRepo, integrationOperationRepository: opRepo, auditRepository: auditRepo });
    const service = createIntegrationOperationService({ integrationOperationRepository: opRepo, deviceRepository: deviceRepo, deviceTaskService, userRepository: userRepo });

    try {
      const s1 = await service.stage1({ user, apiKeyId: apiKeyRow.id, idempotencyKey: 'rpg-1', body: { N: '001', S: '02' } });
      await service.stage2({ user, operationId: s1.operation_id, idempotencyKey: 'rpg-2', body: { O1: '003' } });
      const s3 = await service.stage3({ user, operationId: s1.operation_id, idempotencyKey: 'rpg-3', body: { O2: '004' } });
      assert.equal(s3.status, 'WAITING_DELIVERY');
      assert.equal(s3.delivery_summary.queued, 4);

      const dev = { id: device.id, ownerId: user.id };
      const tNS = await deviceTaskService.next(dev);
      // Wait for N/S lease to expire before claiming the others
      await sleep(450);

      const worker = startDeviceTaskWorker({ queue: q, deviceTaskService, integrationOperationService: service, intervalMs: 50_000 });
      await worker.ready;

      const mid = await service.status(user, s1.operation_id);
      assert.equal(mid.stages.OPERATION_STAGE_N_S.status, 'RETRYING');
      assert.equal(mid.stages.OPERATION_STAGE_N_S.last_error_code, 'LEASE_EXPIRED');
      assert.equal(mid.stages.OPERATION_STAGE_O1.status, 'QUEUED');
      assert.equal(mid.stages.OPERATION_STAGE_O2.status, 'QUEUED');
      assert.equal(mid.stages.OPERATION_ACCOUNT_PHONE.status, 'QUEUED');

      await sleep(30);
      // Claim and complete all 4 remaining tasks (O1, O2, PHONE, and N/S attempt 2)
      for (let i = 0; i < 4; i += 1) {
        const task = await deviceTaskService.next(dev);
        assert.ok(task);
        await deviceTaskService.received(dev, task);
        await deviceTaskService.completed(dev, { ...task, result: { status: 'COMPLETED' } });
      }
      await worker.stop();

      const done = await service.status(user, s1.operation_id);
      assert.equal(done.status, 'COMPLETED');
      assert.equal(done.delivery_summary.completed, 4);
      assert.equal(done.stages.OPERATION_STAGE_N_S.attempt_count, 2);
    } finally {
      await q.close().catch(() => undefined);
    }
  } finally {
    if (testPool) await testPool.end().catch(() => undefined);
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
    await adminPool.end().catch(() => undefined);
  }
});
