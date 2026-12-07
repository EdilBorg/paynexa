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
  const redis = client(); const q = queue(redis, { leaseMs: 40 });
  try { const abandoned = await q.enqueue(input()); const claim = await q.claimNext({ ownerId: abandoned.ownerId, deviceId: abandoned.deviceId }); await sleep(70); await q.recoverExpired(); const recovered = await q.claimNext({ ownerId: abandoned.ownerId, deviceId: abandoned.deviceId }); assert.equal(recovered.taskId, abandoned.taskId); await q.receive(recovered); await q.complete({ ...recovered, result: { status: 'COMPLETED' } }); await q.recoverExpired(); assert.equal(await q.claimNext({ ownerId: abandoned.ownerId, deviceId: abandoned.deviceId }), null); } finally { await q.close(); }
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
  const producer = client(); const producerQueue = queue(producer, { leaseMs: 40 }); const created = await producerQueue.enqueue(input()); const claimed = await producerQueue.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }); assert.equal(claimed.status, 'CLAIMED');
  const workerRedis = client(); const worker = startDeviceTaskWorker({ queue: queue(workerRedis, { leaseMs: 40 }), intervalMs: 15 });
  try { await sleep(100); await worker.stop(); const recovered = await producerQueue.claimNext({ ownerId: created.ownerId, deviceId: created.deviceId }); assert.equal(recovered.taskId, created.taskId); } finally { await producerQueue.close(); }
});
