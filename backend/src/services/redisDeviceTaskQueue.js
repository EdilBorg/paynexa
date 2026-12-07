const crypto = require('node:crypto');
const IORedis = require('ioredis');
const { validateTaskInput, validateTaskResult, assertFailureClass, FAILURE_CLASSES, TASK_STATES, toTaskResponse, taskError } = require('../domain/deviceTaskContracts');
const { redisPrefix, redisTaskTtlSeconds, redisLeaseMs, redisRetryBaseMs, redisUrl, redisConnectionOptions, redisLockLeaseMs, redisLockRenewMs, redisCleanupBatchSize } = require('../config/redis');

function createRedisDeviceTaskQueue(options = {}) {
  const prefix = options.prefix || redisPrefix;
  const taskTtlSeconds = options.taskTtlSeconds || redisTaskTtlSeconds;
  const leaseMs = options.leaseMs || redisLeaseMs;
  const retryBaseMs = options.retryBaseMs || redisRetryBaseMs;
  const lockLeaseMs = options.lockLeaseMs || redisLockLeaseMs;
  const lockRenewMs = options.lockRenewMs || redisLockRenewMs;
  const cleanupBatchSize = options.cleanupBatchSize || redisCleanupBatchSize;
  const redis = options.redis || new IORedis(options.redisUrl || redisUrl, options.connectionOptions || redisConnectionOptions());
  const key = (name, id) => `${prefix}:${name}:${id}`;
  const taskKey = (id) => key('device-task', id);
  const availableKey = (ownerId, deviceId) => `${prefix}:device-available:${ownerId}:${deviceId}`;
  const leaseKey = `${prefix}:device-leases`;
  const lockKey = (name) => `${prefix}:device-lock:${name}`;

  function serialize(task) { return JSON.stringify({ id: task.id, ownerId: task.ownerId, deviceId: task.deviceId, operationId: task.operationId, taskType: task.taskType, instruction: task.instruction, maxAttempts: task.maxAttempts, result: task.result ?? null }); }
  function parse(raw) { if (!raw || !raw.payload) return null; const payload = JSON.parse(raw.payload); return { ...payload, status: raw.status, attemptNumber: Number(raw.attemptNumber || 0), leaseId: raw.leaseId || null, leaseExpiresAt: Number(raw.leaseExpiresAt || 0) || null, availableAt: Number(raw.availableAt || 0) }; }
  async function read(id) { return parse(await redis.hgetall(taskKey(id))); }
  async function execOrThrow(multi) { const results = await multi.exec(); for (const result of results || []) if (result && result[0]) throw result[0]; return results; }
  async function releaseLock(lock, token) { await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, lock, token); }
  async function renewLock(lock, token) { return redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end", 1, lock, token, String(lockLeaseMs)); }
  async function withLock(name, action) {
    const lock = lockKey(name);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const token = crypto.randomBytes(16).toString('hex');
      if (await redis.set(lock, token, 'PX', lockLeaseMs, 'NX')) {
        let lost = false;
        const timer = setInterval(() => { renewLock(lock, token).then((result) => { if (Number(result) !== 1) lost = true; }).catch(() => { lost = true; }); }, lockRenewMs);
        try { const assertOwned = () => { if (lost) throw taskError('Lock da fila expirou durante a operação.', 503); }; assertOwned(); return await action(assertOwned); }
        finally { clearInterval(timer); await releaseLock(lock, token); }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(lockRenewMs, 10)));
    }
    throw taskError('Não foi possível reservar a fila temporariamente.', 503);
  }
  async function cleanupStaleIndexes(limit = cleanupBatchSize) {
    let cursor = '0'; let inspected = 0;
    do {
      if (typeof redis.scan !== 'function') break;
      const result = await redis.scan(cursor, 'MATCH', `${prefix}:device-available:*`, 'COUNT', limit); cursor = result[0];
      for (const index of result[1]) {
        const ids = await redis.zrangebyscore(index, '-inf', '+inf', 'LIMIT', 0, limit);
        for (const id of ids) { if (inspected++ >= limit) return; const task = await read(id); if (!task || task.status !== TASK_STATES.AVAILABLE) await redis.zrem(index, id); }
      }
    } while (cursor !== '0' && inspected < limit);
    const leaseIds = await redis.zrangebyscore(leaseKey, '-inf', '+inf', 'LIMIT', 0, limit);
    for (const id of leaseIds) { const task = await read(id); if (!task || ![TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(task.status)) await redis.zrem(leaseKey, id); }
  }
  async function recoverExpiredLeases(now, assertOwned = () => {}) {
    const ids = await redis.zrangebyscore(leaseKey, '-inf', now, 'LIMIT', 0, cleanupBatchSize);
    for (const id of ids) {
      assertOwned(); const task = await read(id);
      if (!task) { await redis.zrem(leaseKey, id); continue; }
      if ([TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(task.status) && task.leaseExpiresAt <= now) {
        const updated = { ...task, status: TASK_STATES.AVAILABLE, leaseId: null, leaseExpiresAt: null, availableAt: now };
        await execOrThrow(redis.multi().hset(taskKey(id), { payload: serialize(updated), status: updated.status, leaseId: '', leaseExpiresAt: '0', availableAt: String(now) }).expire(taskKey(id), taskTtlSeconds).zrem(leaseKey, id).zadd(availableKey(task.ownerId, task.deviceId), now, id));
      } else if ([TASK_STATES.COMPLETED, TASK_STATES.FAILED].includes(task.status)) await redis.zrem(leaseKey, id);
    }
  }
  async function mutate(input, operation) {
    return withLock(`task:${input.taskId}`, async (assertOwned) => {
      const task = await read(input.taskId);
      if (!task || task.ownerId !== input.ownerId || task.deviceId !== input.deviceId) throw taskError('Tarefa não encontrada.', 404);
      if (![TASK_STATES.COMPLETED, TASK_STATES.FAILED].includes(task.status) && task.leaseId !== input.leaseId) throw taskError('Lease da tarefa inválido ou expirado.', 409);
      const updated = operation(task); if (!updated) return toTaskResponse(task); assertOwned();
      const commands = redis.multi().hset(taskKey(task.id), { payload: serialize(updated), status: updated.status, attemptNumber: String(updated.attemptNumber), leaseId: updated.leaseId || '', leaseExpiresAt: String(updated.leaseExpiresAt || 0), availableAt: String(updated.availableAt) }).expire(taskKey(task.id), taskTtlSeconds);
      if (updated.status === TASK_STATES.AVAILABLE) commands.zadd(availableKey(updated.ownerId, updated.deviceId), updated.availableAt, updated.id); else commands.zrem(leaseKey, updated.id);
      if ([TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(updated.status)) commands.zadd(leaseKey, updated.leaseExpiresAt, updated.id);
      await execOrThrow(commands); return toTaskResponse(updated);
    });
  }
  return {
    async enqueue(input) { const values = validateTaskInput(input); const now = Date.now(); if (values.taskId) { const existing = await read(values.taskId); if (existing) return toTaskResponse(existing); } const task = { id: values.taskId || crypto.randomUUID(), ...values, status: TASK_STATES.AVAILABLE, attemptNumber: 0, leaseId: null, leaseExpiresAt: null, availableAt: now, result: null }; await execOrThrow(redis.multi().hset(taskKey(task.id), { payload: serialize(task), status: task.status, attemptNumber: '0', leaseId: '', leaseExpiresAt: '0', availableAt: String(now) }).expire(taskKey(task.id), taskTtlSeconds).zadd(availableKey(task.ownerId, task.deviceId), now, task.id)); return toTaskResponse(task); },
    async claimNext({ ownerId, deviceId }) { return withLock(`available:${ownerId}:${deviceId}`, async (assertOwned) => { const now = Date.now(); await recoverExpiredLeases(now, assertOwned); await cleanupStaleIndexes(cleanupBatchSize); const ids = await redis.zrangebyscore(availableKey(ownerId, deviceId), '-inf', now, 'LIMIT', 0, 1); if (!ids.length) return null; const task = await read(ids[0]); if (!task || task.status !== TASK_STATES.AVAILABLE) { await redis.zrem(availableKey(ownerId, deviceId), ids[0]); return null; } task.status = TASK_STATES.CLAIMED; task.attemptNumber += 1; task.leaseId = crypto.randomBytes(24).toString('base64url'); task.leaseExpiresAt = now + leaseMs; assertOwned(); await execOrThrow(redis.multi().hset(taskKey(task.id), { payload: serialize(task), status: task.status, attemptNumber: String(task.attemptNumber), leaseId: task.leaseId, leaseExpiresAt: String(task.leaseExpiresAt), availableAt: String(task.availableAt) }).expire(taskKey(task.id), taskTtlSeconds).zrem(availableKey(ownerId, deviceId), task.id).zadd(leaseKey, task.leaseExpiresAt, task.id)); return toTaskResponse(task); }); },
    async receive(input) { return mutate(input, (current) => { if (current.status === TASK_STATES.RECEIVED) return null; if (current.status !== TASK_STATES.CLAIMED) throw taskError('Tarefa não está disponível para receção.', 409); return { ...current, status: TASK_STATES.RECEIVED }; }); },
    async complete(input) { const result = validateTaskResult(input.result || {}); return mutate(input, (current) => { if (current.status === TASK_STATES.COMPLETED) return null; if (current.status !== TASK_STATES.RECEIVED) throw taskError('Tarefa não está disponível para conclusão.', 409); return { ...current, status: TASK_STATES.COMPLETED, result, instruction: null, leaseId: null, leaseExpiresAt: null }; }); },
    async fail(input) { assertFailureClass(input.failureClass); let retryScheduled = false; const updated = await mutate(input, (current) => { if (current.status === TASK_STATES.FAILED) return null; if (current.status !== TASK_STATES.RECEIVED) throw taskError('Tarefa não está disponível para falha.', 409); retryScheduled = input.failureClass === FAILURE_CLASSES.TRANSIENT && current.attemptNumber < current.maxAttempts; const failure = { failureClass: retryScheduled ? input.failureClass : FAILURE_CLASSES.DEFINITIVE, reasonCode: String(input.reasonCode || '').slice(0, 80) || null }; const availableAt = Date.now() + (retryScheduled ? retryBaseMs * (2 ** Math.max(current.attemptNumber - 1, 0)) : 0); return { ...current, status: retryScheduled ? TASK_STATES.AVAILABLE : TASK_STATES.FAILED, result: failure, instruction: retryScheduled ? current.instruction : null, availableAt, leaseId: null, leaseExpiresAt: null }; }); return { task: updated, retryScheduled }; },
    async recoverExpired() { return withLock('lease-recovery', async (assertOwned) => { await recoverExpiredLeases(Date.now(), assertOwned); return cleanupStaleIndexes(cleanupBatchSize); }); },
    async health() { return (await redis.ping()) === 'PONG'; },
    async close() { if (typeof redis.quit === 'function') await redis.quit(); }
  };
}

module.exports = { createRedisDeviceTaskQueue };
