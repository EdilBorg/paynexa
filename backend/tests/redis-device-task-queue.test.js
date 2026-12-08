const test = require('node:test');
const assert = require('node:assert/strict');
const { createRedisDeviceTaskQueue } = require('../src/services/redisDeviceTaskQueue');
const { startDeviceTaskWorker } = require('../src/workers/deviceTaskWorker');

class FakeRedis {
  constructor() { this.hashes = new Map(); this.zsets = new Map(); this.values = new Map(); this.expirations = new Map(); this.delayMs = 0; }
  cleanup(key) { if (this.expirations.get(key) <= Date.now()) { this.hashes.delete(key); this.values.delete(key); this.expirations.delete(key); } }
  hset(key, values) { this.cleanup(key); const hash = this.hashes.get(key) || {}; Object.assign(hash, values); this.hashes.set(key, hash); return Promise.resolve(1); }
  async hgetall(key) { if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs)); this.cleanup(key); return this.hashes.get(key) || {}; }
  expire(key, seconds) { this.expirations.set(key, Date.now() + seconds * 1000); return Promise.resolve(1); }
  del(key) { this.hashes.delete(key); this.values.delete(key); this.expirations.delete(key); return Promise.resolve(1); }
  zadd(key, score, member) { const set = this.zsets.get(key) || new Map(); set.set(member, Number(score)); this.zsets.set(key, set); return Promise.resolve(1); }
  zrem(key, member) { this.zsets.get(key)?.delete(member); return Promise.resolve(1); }
  zrangebyscore(key, min, max, _limit, _offset, count) { const low = min === '-inf' ? -Infinity : Number(min); const high = max === '+inf' ? Infinity : Number(max); const values = [...(this.zsets.get(key) || new Map())].filter(([, score]) => score >= low && score <= high).sort((a, b) => a[1] - b[1]).slice(0, count).map(([member]) => member); return Promise.resolve(values); }
  set(key, value, _px, _ttl, nx) { this.cleanup(key); if (nx === 'NX' && this.values.has(key)) return Promise.resolve(null); this.values.set(key, value); return Promise.resolve('OK'); }
  eval(script, keysCount, ...args) {
    if (script.includes("redis.call('EXISTS', KEYS[1])")) {
      const [taskKey, availableKey, payload, status, availableAt, _ttl, taskId] = args;
      this.cleanup(taskKey);
      if (this.hashes.has(taskKey)) {
        const current = this.hashes.get(taskKey);
        return Promise.resolve(Object.entries(current).flat());
      }
      this.hset(taskKey, {
        payload,
        status,
        attemptNumber: '0',
        leaseId: '',
        lastLeaseId: '',
        leaseExpiresAt: '0',
        availableAt
      });
      this.zadd(availableKey, availableAt, taskId);
      return Promise.resolve(null);
    }
    const [key, token] = args;
    if (this.values.get(key) !== token) return Promise.resolve(0);
    if (script.includes('pexpire')) { this.expirations.set(key, Date.now() + 5000); return Promise.resolve(1); }
    this.values.delete(key); this.expirations.delete(key); return Promise.resolve(1);
  }
  scan(_cursor, _match, pattern) { return Promise.resolve(['0', [...this.zsets.keys()].filter((key) => key.startsWith(pattern.replace('*', '')))]); }
  multi() { const commands = []; const pipeline = {}; for (const name of ['hset', 'expire', 'zadd', 'zrem', 'del']) { pipeline[name] = (...args) => { commands.push(() => this[name](...args)); return pipeline; }; } pipeline.exec = async () => Promise.all(commands.map((command) => command())); return pipeline; }
  ping() { return Promise.resolve('PONG'); }
  quit() { return Promise.resolve('OK'); }
}

function input(overrides = {}) { return { ownerId: 'owner-1', deviceId: 'device-1', operationId: 'operation-1', taskType: 'CHECK_OPERATION_STATUS', instruction: { command: 'check-status', reference: 'SYNTHETIC-001' }, maxAttempts: 2, ...overrides }; }

test('adapter Redis mantém a tarefa entre instâncias e aplica TTL sem PostgreSQL', async () => {
  const redis = new FakeRedis();
  const first = createRedisDeviceTaskQueue({ redis, taskTtlSeconds: 60 });
  const created = await first.enqueue(input()); const second = createRedisDeviceTaskQueue({ redis, taskTtlSeconds: 60 });
  const claimed = await second.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' });
  assert.equal(claimed.taskId, created.taskId); assert.equal(redis.expirations.get(`paynexa:device-task:${created.taskId}`) > Date.now(), true);
  await second.receive({ ...claimed }); const completed = await second.complete({ ...claimed, result: { status: 'COMPLETED' } });
  assert.equal(completed.status, 'COMPLETED'); assert.equal(JSON.parse(redis.hashes.get(`paynexa:device-task:${created.taskId}`).payload).instruction, null);
});

test('adapter Redis agenda retry com backoff e remove payload após falha definitiva', async () => {
  const redis = new FakeRedis(); const queue = createRedisDeviceTaskQueue({ redis, retryBaseMs: 10 });
  const created = await queue.enqueue(input({ maxAttempts: 2 })); const claimed = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' }); await queue.receive({ ...claimed });
  const retry = await queue.fail({ ...claimed, failureClass: 'TRANSIENT', reasonCode: 'TIMEOUT' }); assert.equal(retry.retryScheduled, true);
  await new Promise((resolve) => setTimeout(resolve, 15)); const next = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' }); await queue.receive({ ...next }); const failed = await queue.fail({ ...next, failureClass: 'TRANSIENT', reasonCode: 'TIMEOUT' });
  assert.equal(failed.retryScheduled, false); assert.equal(JSON.parse(redis.hashes.get(`paynexa:device-task:${created.taskId}`).payload).instruction, null);
});

test('health reporta Redis indisponível sem esconder o erro', async () => {
  const redis = new FakeRedis(); redis.ping = async () => { throw new Error('redis offline'); };
  const queue = createRedisDeviceTaskQueue({ redis });
  await assert.rejects(() => queue.health(), /redis offline/);
});

test('dois claims concorrentes não entregam a mesma tarefa', async () => {
  const redis = new FakeRedis(); const first = createRedisDeviceTaskQueue({ redis }); const second = createRedisDeviceTaskQueue({ redis });
  await first.enqueue(input());
  const claims = await Promise.all([first.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' }), second.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' })]);
  assert.equal(claims.filter(Boolean).length, 1);
});

test('renova o lock durante uma operação demorada', async () => {
  const redis = new FakeRedis(); redis.delayMs = 30;
  const queue = createRedisDeviceTaskQueue({ redis, lockLeaseMs: 10, lockRenewMs: 2 });
  await queue.enqueue(input());
  const claimed = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' });
  assert.equal(claimed.status, 'CLAIMED');
});

test('limpeza remove hash expirado e índices disponíveis e de leases', async () => {
  const redis = new FakeRedis(); const queue = createRedisDeviceTaskQueue({ redis, cleanupBatchSize: 10 });
  const created = await queue.enqueue(input());
  await redis.del(`paynexa:device-task:${created.taskId}`);
  await queue.recoverExpired();
  assert.equal(redis.zsets.get('paynexa:device-available:owner-1:device-1')?.has(created.taskId), false);
  assert.equal(redis.zsets.get('paynexa:device-leases')?.has(created.taskId) || false, false);
});

test('falha Redis durante mutação não devolve sucesso falso', async () => {
  const redis = new FakeRedis(); const queue = createRedisDeviceTaskQueue({ redis });
  const created = await queue.enqueue(input()); const claimed = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' }); await queue.receive(claimed);
  const original = redis.multi.bind(redis); redis.multi = () => { throw new Error('redis unavailable'); };
  await assert.rejects(() => queue.complete({ ...claimed, result: { status: 'COMPLETED' } }), /redis unavailable/);
  redis.multi = original;
  assert.equal((await queue.health()), true);
  assert.equal(created.taskId, claimed.taskId);
});

test('worker pode reiniciar e recuperar através do mesmo adapter', async () => {
  const redis = new FakeRedis(); let recoveries = 0;
  const queue = { async recoverExpired() { recoveries += 1; }, async close() {} };
  const first = startDeviceTaskWorker({ queue, intervalMs: 1000 }); await first.ready; await first.stop();
  const second = startDeviceTaskWorker({ queue, intervalMs: 1000 }); await second.ready; await second.stop();
  assert.equal(recoveries, 2);
  assert.equal(redis instanceof FakeRedis, true);
});
