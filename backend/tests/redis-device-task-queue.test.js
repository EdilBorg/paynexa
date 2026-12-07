const test = require('node:test');
const assert = require('node:assert/strict');
const { createRedisDeviceTaskQueue } = require('../src/services/redisDeviceTaskQueue');

class FakeRedis {
  constructor() { this.hashes = new Map(); this.zsets = new Map(); this.values = new Map(); this.expirations = new Map(); this.jobs = []; }
  cleanup(key) { if (this.expirations.get(key) <= Date.now()) { this.hashes.delete(key); this.values.delete(key); this.expirations.delete(key); } }
  hset(key, values) { this.cleanup(key); const hash = this.hashes.get(key) || {}; Object.assign(hash, values); this.hashes.set(key, hash); return Promise.resolve(1); }
  hgetall(key) { this.cleanup(key); return Promise.resolve(this.hashes.get(key) || {}); }
  expire(key, seconds) { this.expirations.set(key, Date.now() + seconds * 1000); return Promise.resolve(1); }
  del(key) { this.hashes.delete(key); this.values.delete(key); this.expirations.delete(key); return Promise.resolve(1); }
  zadd(key, score, member) { const set = this.zsets.get(key) || new Map(); set.set(member, Number(score)); this.zsets.set(key, set); return Promise.resolve(1); }
  zrem(key, member) { this.zsets.get(key)?.delete(member); return Promise.resolve(1); }
  zrangebyscore(key, min, max, _limit, _offset, count) { const low = min === '-inf' ? -Infinity : Number(min); const high = max === '+inf' ? Infinity : Number(max); const values = [...(this.zsets.get(key) || new Map())].filter(([, score]) => score >= low && score <= high).sort((a, b) => a[1] - b[1]).slice(0, count).map(([member]) => member); return Promise.resolve(values); }
  set(key, value, _px, _ttl, nx) { this.cleanup(key); if (nx === 'NX' && this.values.has(key)) return Promise.resolve(null); this.values.set(key, value); return Promise.resolve('OK'); }
  eval(_script, _keysCount, key, token) { if (this.values.get(key) === token) this.values.delete(key); return Promise.resolve(1); }
  multi() { const commands = []; const pipeline = {}; for (const name of ['hset', 'expire', 'zadd', 'zrem', 'del']) { pipeline[name] = (...args) => { commands.push(() => this[name](...args)); return pipeline; }; } pipeline.exec = async () => Promise.all(commands.map((command) => command())); return pipeline; }
  ping() { return Promise.resolve('PONG'); }
  quit() { return Promise.resolve('OK'); }
}

function fakeQueue() { return { jobs: [], async add(name, data, options) { this.jobs.push({ name, data, options }); return { id: options.jobId }; }, async getJob() { return null; }, async close() {} }; }
function input(overrides = {}) { return { ownerId: 'owner-1', deviceId: 'device-1', operationId: 'operation-1', taskType: 'CHECK_OPERATION_STATUS', instruction: { command: 'check-status', reference: 'SYNTHETIC-001' }, maxAttempts: 2, ...overrides }; }

test('adapter Redis mantém a tarefa entre instâncias e aplica TTL sem PostgreSQL', async () => {
  const redis = new FakeRedis(); const bullQueue = fakeQueue();
  const first = createRedisDeviceTaskQueue({ redis, queue: bullQueue, taskTtlSeconds: 60 });
  const created = await first.enqueue(input()); const second = createRedisDeviceTaskQueue({ redis, queue: bullQueue, taskTtlSeconds: 60 });
  const claimed = await second.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' });
  assert.equal(claimed.taskId, created.taskId); assert.equal(redis.expirations.get(`paynexa:device-task:${created.taskId}`) > Date.now(), true);
  await second.receive({ ...claimed }); const completed = await second.complete({ ...claimed, result: { status: 'COMPLETED' } });
  assert.equal(completed.status, 'COMPLETED'); assert.equal(JSON.parse(redis.hashes.get(`paynexa:device-task:${created.taskId}`).payload).instruction, null);
});

test('adapter Redis agenda retry com backoff e remove payload após falha definitiva', async () => {
  const redis = new FakeRedis(); const bullQueue = fakeQueue(); const queue = createRedisDeviceTaskQueue({ redis, queue: bullQueue, retryBaseMs: 10 });
  const created = await queue.enqueue(input({ maxAttempts: 2 })); const claimed = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' }); await queue.receive({ ...claimed });
  const retry = await queue.fail({ ...claimed, failureClass: 'TRANSIENT', reasonCode: 'TIMEOUT' }); assert.equal(retry.retryScheduled, true); assert.equal(bullQueue.jobs.at(-1).options.delay >= 0, true);
  await new Promise((resolve) => setTimeout(resolve, 15)); const next = await queue.claimNext({ ownerId: 'owner-1', deviceId: 'device-1' }); await queue.receive({ ...next }); const failed = await queue.fail({ ...next, failureClass: 'TRANSIENT', reasonCode: 'TIMEOUT' });
  assert.equal(failed.retryScheduled, false); assert.equal(JSON.parse(redis.hashes.get(`paynexa:device-task:${created.taskId}`).payload).instruction, null);
});

test('health reporta Redis indisponível sem esconder o erro', async () => {
  const redis = new FakeRedis(); redis.ping = async () => { throw new Error('redis offline'); };
  const queue = createRedisDeviceTaskQueue({ redis, queue: fakeQueue() });
  await assert.rejects(() => queue.health(), /redis offline/);
});
