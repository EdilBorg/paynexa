const crypto = require('node:crypto');
const { Queue } = require('bullmq');
const IORedis = require('ioredis');
const { validateTaskInput, validateTaskResult, assertFailureClass, FAILURE_CLASSES, TASK_STATES, toTaskResponse, taskError } = require('../domain/deviceTaskContracts');
const { redisPrefix, redisTaskTtlSeconds, redisLeaseMs, redisRetryBaseMs, redisUrl, redisConnectionOptions } = require('../config/redis');

function createRedisDeviceTaskQueue(options = {}) {
  const prefix = options.prefix || redisPrefix;
  const taskTtlSeconds = options.taskTtlSeconds || redisTaskTtlSeconds;
  const leaseMs = options.leaseMs || redisLeaseMs;
  const retryBaseMs = options.retryBaseMs || redisRetryBaseMs;
  const redis = options.redis || new IORedis(options.redisUrl || redisUrl, options.connectionOptions || redisConnectionOptions());
  const queue = options.queue || new Queue(options.queueName || `${prefix}-device-tasks`, { connection: redis, prefix, defaultJobOptions: { removeOnComplete: true, removeOnFail: true } });
  const key = (name, id) => `${prefix}:${name}:${id}`;
  const taskKey = (id) => key('device-task', id);
  const availableKey = (ownerId, deviceId) => `${prefix}:device-available:${ownerId}:${deviceId}`;
  const leaseKey = `${prefix}:device-leases`;
  const lockKey = `${prefix}:device-claim-lock`;

  function serialize(task) { return JSON.stringify({ id: task.id, ownerId: task.ownerId, deviceId: task.deviceId, operationId: task.operationId, taskType: task.taskType, instruction: task.instruction, maxAttempts: task.maxAttempts, result: task.result ?? null }); }
  function parse(raw) {
    if (!raw || !raw.payload) return null;
    const payload = JSON.parse(raw.payload);
    return { ...payload, status: raw.status, attemptNumber: Number(raw.attemptNumber || 0), leaseId: raw.leaseId || null, leaseExpiresAt: Number(raw.leaseExpiresAt || 0) || null, availableAt: Number(raw.availableAt || 0) };
  }
  async function read(id) { return parse(await redis.hgetall(taskKey(id))); }
  async function refresh(id) { await redis.expire(taskKey(id), taskTtlSeconds); }
  async function removeJob(id) { try { const job = await queue.getJob(id); if (job) await job.remove(); } catch { /* A limpeza pode ser repetida pelo TTL. */ } }
  async function removeTaskJobs(task) { await removeJob(task.id); for (let attempt = 1; attempt <= task.maxAttempts; attempt += 1) await removeJob(`${task.id}:retry:${attempt}`); }
  async function releaseLock(token) { await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, lockKey, token); }
  async function withClaimLock(action) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const token = crypto.randomBytes(16).toString('hex');
      if (await redis.set(lockKey, token, 'PX', 2000, 'NX')) {
        try { return await action(); } finally { await releaseLock(token); }
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw taskError('Não foi possível reservar a fila temporariamente.', 503);
  }
  async function recoverExpiredLeases(now) {
    const ids = await redis.zrangebyscore(leaseKey, '-inf', now, 'LIMIT', 0, 100);
    for (const id of ids) {
      const task = await read(id); if (!task) { await redis.zrem(leaseKey, id); continue; }
      if ([TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(task.status) && task.leaseExpiresAt <= now) {
        task.status = TASK_STATES.AVAILABLE; task.leaseId = null; task.leaseExpiresAt = null; task.availableAt = now;
        await redis.multi().hset(taskKey(id), { payload: serialize(task), status: task.status, leaseId: '', leaseExpiresAt: '0', availableAt: String(now) }).expire(taskKey(id), taskTtlSeconds).zrem(leaseKey, id).zadd(availableKey(task.ownerId, task.deviceId), now, id).exec();
      } else if (task.status === TASK_STATES.COMPLETED || task.status === TASK_STATES.FAILED) await redis.zrem(leaseKey, id);
    }
  }
  async function mutate(input, operation) {
    return withClaimLock(async () => {
      const task = await read(input.taskId);
      if (!task || task.ownerId !== input.ownerId || task.deviceId !== input.deviceId) throw taskError('Tarefa não encontrada.', 404);
      if (![TASK_STATES.COMPLETED, TASK_STATES.FAILED].includes(task.status) && task.leaseId !== input.leaseId) throw taskError('Lease da tarefa inválido ou expirado.', 409);
      const updated = operation(task); if (!updated) return toTaskResponse(task);
      const commands = redis.multi().hset(taskKey(task.id), { payload: serialize(updated), status: updated.status, attemptNumber: String(updated.attemptNumber), leaseId: updated.leaseId || '', leaseExpiresAt: String(updated.leaseExpiresAt || 0), availableAt: String(updated.availableAt) }).expire(taskKey(task.id), taskTtlSeconds);
      if (updated.status === TASK_STATES.AVAILABLE) commands.zadd(availableKey(updated.ownerId, updated.deviceId), updated.availableAt, updated.id);
      else commands.zrem(leaseKey, updated.id);
      if ([TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(updated.status)) commands.zadd(leaseKey, updated.leaseExpiresAt, updated.id);
      await commands.exec();
      if ([TASK_STATES.COMPLETED, TASK_STATES.FAILED].includes(updated.status)) await removeTaskJobs(updated);
      return toTaskResponse(updated);
    });
  }

  return {
    async enqueue(input) {
      const values = validateTaskInput(input); const now = Date.now(); const task = { id: crypto.randomUUID(), ...values, status: TASK_STATES.AVAILABLE, attemptNumber: 0, leaseId: null, leaseExpiresAt: null, availableAt: now, result: null };
      await redis.multi().hset(taskKey(task.id), { payload: serialize(task), status: task.status, attemptNumber: '0', leaseId: '', leaseExpiresAt: '0', availableAt: String(now) }).expire(taskKey(task.id), taskTtlSeconds).zadd(availableKey(task.ownerId, task.deviceId), now, task.id).exec();
      try { await queue.add('device-task', { taskId: task.id }, { jobId: task.id, removeOnComplete: true, removeOnFail: true }); } catch (error) { await redis.del(taskKey(task.id)); await redis.zrem(availableKey(task.ownerId, task.deviceId), task.id); throw error; }
      return toTaskResponse(task);
    },
    async claimNext({ ownerId, deviceId }) {
      return withClaimLock(async () => {
        const now = Date.now(); await recoverExpiredLeases(now); const ids = await redis.zrangebyscore(availableKey(ownerId, deviceId), '-inf', now, 'LIMIT', 0, 1); if (!ids.length) return null;
        const task = await read(ids[0]); if (!task || task.status !== TASK_STATES.AVAILABLE) { await redis.zrem(availableKey(ownerId, deviceId), ids[0]); return null; }
        task.status = TASK_STATES.CLAIMED; task.attemptNumber += 1; task.leaseId = crypto.randomBytes(24).toString('base64url'); task.leaseExpiresAt = now + leaseMs;
        const result = await redis.multi().hset(taskKey(task.id), { payload: serialize(task), status: task.status, attemptNumber: String(task.attemptNumber), leaseId: task.leaseId, leaseExpiresAt: String(task.leaseExpiresAt), availableAt: String(task.availableAt) }).expire(taskKey(task.id), taskTtlSeconds).zrem(availableKey(ownerId, deviceId), task.id).zadd(leaseKey, task.leaseExpiresAt, task.id).exec();
        if (result === null) throw taskError('A tarefa foi alterada concorrentemente.', 409); return toTaskResponse(task);
      });
    },
    async receive(input) {
      return mutate(input, (current) => { if (current.status === TASK_STATES.RECEIVED) return null; if (current.status !== TASK_STATES.CLAIMED) throw taskError('Tarefa não está disponível para receção.', 409); return { ...current, status: TASK_STATES.RECEIVED }; });
    },
    async complete(input) {
      const result = validateTaskResult(input.result || {});
      return mutate(input, (current) => { if (current.status === TASK_STATES.COMPLETED) return null; if (current.status !== TASK_STATES.RECEIVED) throw taskError('Tarefa não está disponível para conclusão.', 409); return { ...current, status: TASK_STATES.COMPLETED, result, instruction: null, leaseId: null, leaseExpiresAt: null }; });
    },
    async fail(input) {
      assertFailureClass(input.failureClass);
      let retryScheduled = false; let retryJob;
      const updated = await mutate(input, (current) => {
        if (current.status === TASK_STATES.FAILED) return null;
        if (current.status !== TASK_STATES.RECEIVED) throw taskError('Tarefa não está disponível para falha.', 409);
        retryScheduled = input.failureClass === FAILURE_CLASSES.TRANSIENT && current.attemptNumber < current.maxAttempts;
        const failure = { failureClass: retryScheduled ? input.failureClass : FAILURE_CLASSES.DEFINITIVE, reasonCode: String(input.reasonCode || '').slice(0, 80) || null };
        const availableAt = Date.now() + (retryScheduled ? retryBaseMs * (2 ** Math.max(current.attemptNumber - 1, 0)) : 0);
        retryJob = { id: current.id, attempt: current.attemptNumber, availableAt };
        return { ...current, status: retryScheduled ? TASK_STATES.AVAILABLE : TASK_STATES.FAILED, result: failure, instruction: retryScheduled ? current.instruction : null, availableAt, leaseId: null, leaseExpiresAt: null };
      });
      if (retryScheduled) await queue.add('device-task-retry', { taskId: updated.taskId }, { jobId: `${updated.taskId}:retry:${retryJob.attempt}`, delay: Math.max(retryJob.availableAt - Date.now(), 0), removeOnComplete: true, removeOnFail: true });
      return { task: updated, retryScheduled };
    },
    async recoverExpired() { return withClaimLock(async () => recoverExpiredLeases(Date.now())); },
    async health() { const pong = await redis.ping(); return pong === 'PONG'; },
    async close() { await queue.close(); if (typeof redis.quit === 'function') await redis.quit(); }
  };
}

module.exports = { createRedisDeviceTaskQueue };
