const crypto = require('node:crypto');
const IORedis = require('ioredis');
const { validateTaskInput, validateTaskResult, assertFailureClass, FAILURE_CLASSES, TASK_STATES, toTaskResponse, taskError } = require('../domain/deviceTaskContracts');
const { redisPrefix, redisTaskTtlSeconds, redisLeaseMs, redisRetryBaseMs, redisUrl, redisConnectionOptions, redisLockLeaseMs, redisLockRenewMs, redisCleanupBatchSize } = require('../config/redis');

const ENQUEUE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return redis.call('HGETALL', KEYS[1])
end
redis.call('HSET', KEYS[1],
  'payload', ARGV[1],
  'status', ARGV[2],
  'attemptNumber', '0',
  'leaseId', '',
  'lastLeaseId', '',
  'leaseExpiresAt', '0',
  'availableAt', ARGV[3]
)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
redis.call('ZADD', KEYS[2], tonumber(ARGV[3]), ARGV[5])
return nil
`;

function hgetallToObject(raw) {
  if (!raw) return null;
  if (!Array.isArray(raw)) return raw;
  const obj = {};
  for (let i = 0; i < raw.length; i += 2) {
    obj[raw[i]] = raw[i + 1];
  }
  return obj;
}

function createRedisDeviceTaskQueue(options = {}) {
  const prefix = options.prefix || redisPrefix;
  const taskTtlSeconds = options.taskTtlSeconds || redisTaskTtlSeconds;
  const leaseMs = options.leaseMs || redisLeaseMs;
  const retryBaseMs = options.retryBaseMs || redisRetryBaseMs;
  const lockLeaseMs = options.lockLeaseMs || redisLockLeaseMs;
  const lockRenewMs = options.lockRenewMs || redisLockRenewMs;
  const cleanupBatchSize = options.cleanupBatchSize || redisCleanupBatchSize;
  const clock = options.clock || (() => Date.now());
  const redis = options.redis || new IORedis(options.redisUrl || redisUrl, options.connectionOptions || redisConnectionOptions());
  const pendingRecovered = [];
  const key = (name, id) => `${prefix}:${name}:${id}`;
  const taskKey = (id) => key('device-task', id);
  const availableKey = (ownerId, deviceId) => `${prefix}:device-available:${ownerId}:${deviceId}`;
  const leaseKey = `${prefix}:device-leases`;
  const lockKey = (name) => `${prefix}:device-lock:${name}`;

  function serialize(task) {
    return JSON.stringify({
      id: task.id,
      ownerId: task.ownerId,
      deviceId: task.deviceId,
      operationId: task.operationId,
      taskType: task.taskType,
      instruction: task.instruction,
      maxAttempts: task.maxAttempts,
      result: task.result ?? null
    });
  }

  function parse(raw) {
    if (!raw || !raw.payload) return null;
    const payload = JSON.parse(raw.payload);
    return {
      ...payload,
      status: raw.status,
      attemptNumber: Number(raw.attemptNumber || 0),
      leaseId: raw.leaseId || null,
      lastLeaseId: raw.lastLeaseId || null,
      leaseExpiresAt: Number(raw.leaseExpiresAt || 0) || null,
      availableAt: Number(raw.availableAt || 0)
    };
  }

  async function read(id) { return parse(await redis.hgetall(taskKey(id))); }
  async function execOrThrow(multi) { const results = await multi.exec(); for (const result of results || []) if (result && result[0]) throw result[0]; return results; }
  async function releaseLock(lock, token) { await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, lock, token); }
  async function renewLock(lock, token) { return redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end", 1, lock, token, String(lockLeaseMs)); }

  async function withLock(name, action) {
    const lock = lockKey(name);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const token = crypto.randomBytes(16).toString('hex');
      if (await redis.set(lock, token, 'PX', lockLeaseMs, 'NX')) {
        let lost = false;
        const timer = setInterval(() => {
          renewLock(lock, token).then((result) => { if (Number(result) !== 1) lost = true; }).catch(() => { lost = true; });
        }, lockRenewMs);
        try {
          const assertOwned = () => { if (lost) throw taskError('Lock da fila expirou durante a operação.', 503); };
          assertOwned();
          return await action(assertOwned);
        } finally {
          clearInterval(timer);
          await releaseLock(lock, token).catch(() => undefined);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(lockRenewMs, 15)));
    }
    throw taskError('Não foi possível reservar a fila temporariamente.', 503);
  }

  async function cleanupStaleIndexes(limit = cleanupBatchSize) {
    let cursor = '0';
    let inspected = 0;
    do {
      if (typeof redis.scan !== 'function') break;
      const result = await redis.scan(cursor, 'MATCH', `${prefix}:device-available:*`, 'COUNT', limit);
      cursor = result[0];
      for (const index of result[1]) {
        const ids = await redis.zrangebyscore(index, '-inf', '+inf', 'LIMIT', 0, limit);
        for (const id of ids) {
          if (inspected++ >= limit) return;
          const task = await read(id);
          if (!task || task.status !== TASK_STATES.AVAILABLE) await redis.zrem(index, id);
        }
      }
    } while (cursor !== '0' && inspected < limit);
    const leaseIds = await redis.zrangebyscore(leaseKey, '-inf', '+inf', 'LIMIT', 0, limit);
    for (const id of leaseIds) {
      const task = await read(id);
      if (!task || ![TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(task.status)) await redis.zrem(leaseKey, id);
    }
  }

  async function recoverExpiredLeases(now, assertOwned = () => {}) {
    const recovered = [];
    const ids = await redis.zrangebyscore(leaseKey, '-inf', now, 'LIMIT', 0, cleanupBatchSize);
    for (const id of ids) {
      assertOwned();
      const outcome = await withLock(`task:${id}`, async (assertTaskOwned) => {
        assertOwned();
        assertTaskOwned();
        const task = await read(id);
        if (!task) {
          await redis.zrem(leaseKey, id);
          return null;
        }
        if ([TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(task.status) && task.leaseExpiresAt <= now) {
          const retryScheduled = task.attemptNumber < task.maxAttempts;
          const backoffMs = retryBaseMs * (2 ** Math.max(task.attemptNumber - 1, 0));
          const availableAt = retryScheduled ? Math.max(task.leaseExpiresAt || now, 0) + backoffMs : now;
          const failure = {
            failureClass: retryScheduled ? FAILURE_CLASSES.TRANSIENT : FAILURE_CLASSES.DEFINITIVE,
            reasonCode: 'LEASE_EXPIRED'
          };
          const updated = {
            ...task,
            status: retryScheduled ? TASK_STATES.AVAILABLE : TASK_STATES.FAILED,
            leaseId: null,
            lastLeaseId: task.lastLeaseId || task.leaseId || null,
            leaseExpiresAt: null,
            availableAt,
            result: failure,
            instruction: retryScheduled ? task.instruction : null
          };
          const commands = redis.multi()
            .hset(taskKey(id), {
              payload: serialize(updated),
              status: updated.status,
              attemptNumber: String(updated.attemptNumber),
              leaseId: '',
              lastLeaseId: updated.lastLeaseId || '',
              leaseExpiresAt: '0',
              availableAt: String(availableAt)
            })
            .expire(taskKey(id), taskTtlSeconds)
            .zrem(leaseKey, id);
          if (retryScheduled) {
            commands.zadd(availableKey(task.ownerId, task.deviceId), availableAt, id);
          } else {
            commands.zrem(availableKey(task.ownerId, task.deviceId), id);
          }
          await execOrThrow(commands);
          return { task: toTaskResponse(updated), retryScheduled, reasonCode: 'LEASE_EXPIRED' };
        }
        if ([TASK_STATES.COMPLETED, TASK_STATES.FAILED, TASK_STATES.AVAILABLE].includes(task.status)) {
          await redis.zrem(leaseKey, id);
        }
        return null;
      });
      if (outcome) recovered.push(outcome);
    }
    return recovered;
  }

  async function mutate(input, actionName, operation) {
    if (typeof input?.leaseId !== 'string' || input.leaseId.length === 0) {
      throw taskError('Lease da tarefa inválido ou expirado.', 409);
    }
    return withLock(`task:${input.taskId}`, async (assertOwned) => {
      const task = await read(input.taskId);
      if (!task || task.ownerId !== input.ownerId || task.deviceId !== input.deviceId) {
        throw taskError('Tarefa não encontrada.', 404);
      }
      if (task.status === TASK_STATES.COMPLETED) {
        if (task.lastLeaseId !== input.leaseId) throw taskError('Lease da tarefa inválido ou expirado.', 409);
        if (actionName === 'complete') return toTaskResponse(task);
        throw taskError('Tarefa não está disponível; já se encontra em estado terminal.', 409);
      }
      if (task.status === TASK_STATES.FAILED) {
        if (task.lastLeaseId !== input.leaseId) throw taskError('Lease da tarefa inválido ou expirado.', 409);
        if (actionName === 'fail') return toTaskResponse(task);
        throw taskError('Tarefa não está disponível; já se encontra em estado terminal.', 409);
      }
      if (task.leaseId !== input.leaseId) {
        throw taskError('Lease da tarefa inválido ou expirado.', 409);
      }
      if (task.leaseExpiresAt && task.leaseExpiresAt <= clock()) {
        throw taskError('Lease da tarefa inválido ou expirado.', 409);
      }
      const updated = operation(task);
      if (!updated) return toTaskResponse(task);
      assertOwned();
      const commands = redis.multi()
        .hset(taskKey(task.id), {
          payload: serialize(updated),
          status: updated.status,
          attemptNumber: String(updated.attemptNumber),
          leaseId: updated.leaseId || '',
          lastLeaseId: updated.lastLeaseId || '',
          leaseExpiresAt: String(updated.leaseExpiresAt || 0),
          availableAt: String(updated.availableAt)
        })
        .expire(taskKey(task.id), taskTtlSeconds);
      if (updated.status === TASK_STATES.AVAILABLE) {
        commands.zrem(leaseKey, updated.id);
        commands.zadd(availableKey(updated.ownerId, updated.deviceId), updated.availableAt, updated.id);
      } else if ([TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(updated.status)) {
        commands.zadd(leaseKey, updated.leaseExpiresAt, updated.id);
      } else {
        commands.zrem(leaseKey, updated.id);
        commands.zrem(availableKey(updated.ownerId, updated.deviceId), updated.id);
      }
      await execOrThrow(commands);
      return toTaskResponse(updated);
    });
  }

  return {
    async enqueue(input) {
      const values = validateTaskInput(input);
      const now = clock();
      const task = {
        id: values.taskId || crypto.randomUUID(),
        ...values,
        status: TASK_STATES.AVAILABLE,
        attemptNumber: 0,
        leaseId: null,
        lastLeaseId: null,
        leaseExpiresAt: null,
        availableAt: now,
        result: null
      };
      const rawExisting = await redis.eval(
        ENQUEUE_SCRIPT,
        2,
        taskKey(task.id),
        availableKey(task.ownerId, task.deviceId),
        serialize(task),
        task.status,
        String(now),
        String(taskTtlSeconds),
        task.id
      );
      if (rawExisting) {
        const existing = parse(hgetallToObject(rawExisting));
        if (!existing) throw taskError('Estado inconsistente da tarefa na fila.', 503);
        if (existing.ownerId !== values.ownerId || existing.deviceId !== values.deviceId || existing.operationId !== values.operationId || existing.taskType !== values.taskType) {
          throw taskError('Identificador de tarefa já associado a outra operação ou dispositivo.', 409);
        }
        return toTaskResponse(existing);
      }
      return toTaskResponse(task);
    },

    async claimNext({ ownerId, deviceId }) {
      return withLock(`available:${ownerId}:${deviceId}`, async (assertOwned) => {
        const now = clock();
        const expired = await recoverExpiredLeases(now, assertOwned);
        if (expired.length) pendingRecovered.push(...expired);
        await cleanupStaleIndexes(cleanupBatchSize);
        const candidates = await redis.zrangebyscore(availableKey(ownerId, deviceId), '-inf', now, 'LIMIT', 0, Math.min(cleanupBatchSize, 20));
        for (const candidateId of candidates) {
          assertOwned();
          const claimed = await withLock(`task:${candidateId}`, async (assertTaskOwned) => {
            assertOwned();
            assertTaskOwned();
            const task = await read(candidateId);
            if (!task || task.status !== TASK_STATES.AVAILABLE) {
              await redis.zrem(availableKey(ownerId, deviceId), candidateId);
              return null;
            }
            if (task.availableAt > now) return null;
            task.status = TASK_STATES.CLAIMED;
            task.attemptNumber += 1;
            task.leaseId = crypto.randomBytes(24).toString('base64url');
            task.lastLeaseId = task.leaseId;
            task.leaseExpiresAt = now + leaseMs;
            assertOwned();
            assertTaskOwned();
            await execOrThrow(
              redis.multi()
                .hset(taskKey(task.id), {
                  payload: serialize(task),
                  status: task.status,
                  attemptNumber: String(task.attemptNumber),
                  leaseId: task.leaseId,
                  lastLeaseId: task.lastLeaseId,
                  leaseExpiresAt: String(task.leaseExpiresAt),
                  availableAt: String(task.availableAt)
                })
                .expire(taskKey(task.id), taskTtlSeconds)
                .zrem(availableKey(ownerId, deviceId), task.id)
                .zadd(leaseKey, task.leaseExpiresAt, task.id)
            );
            return toTaskResponse(task);
          });
          if (claimed) return claimed;
        }
        return null;
      });
    },

    async receive(input) {
      return mutate(input, 'receive', (current) => {
        if (current.status === TASK_STATES.RECEIVED) return null;
        if (current.status !== TASK_STATES.CLAIMED) throw taskError('Tarefa não está disponível para receção.', 409);
        return { ...current, status: TASK_STATES.RECEIVED };
      });
    },

    async complete(input) {
      const result = validateTaskResult(input.result || {});
      return mutate(input, 'complete', (current) => {
        if (current.status === TASK_STATES.COMPLETED) return null;
        if (current.status !== TASK_STATES.RECEIVED) throw taskError('Tarefa não está disponível para conclusão.', 409);
        return {
          ...current,
          status: TASK_STATES.COMPLETED,
          result,
          instruction: null,
          lastLeaseId: current.leaseId,
          leaseId: null,
          leaseExpiresAt: null
        };
      });
    },

    async fail(input) {
      assertFailureClass(input.failureClass);
      let retryScheduled = false;
      const updated = await mutate(input, 'fail', (current) => {
        if (current.status === TASK_STATES.FAILED) return null;
        if (![TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(current.status)) {
          throw taskError('Tarefa não está disponível para falha.', 409);
        }
        retryScheduled = input.failureClass === FAILURE_CLASSES.TRANSIENT && current.attemptNumber < current.maxAttempts;
        const failure = {
          failureClass: retryScheduled ? input.failureClass : FAILURE_CLASSES.DEFINITIVE,
          reasonCode: String(input.reasonCode || '').slice(0, 80) || null
        };
        const availableAt = clock() + (retryScheduled ? retryBaseMs * (2 ** Math.max(current.attemptNumber - 1, 0)) : 0);
        return {
          ...current,
          status: retryScheduled ? TASK_STATES.AVAILABLE : TASK_STATES.FAILED,
          result: failure,
          instruction: retryScheduled ? current.instruction : null,
          availableAt,
          lastLeaseId: current.leaseId,
          leaseId: null,
          leaseExpiresAt: null
        };
      });
      return { task: updated, retryScheduled };
    },

    async renew(input) {
      return mutate(input, 'renew', (current) => {
        if (current.status === TASK_STATES.COMPLETED) {
          throw taskError('Tarefa já concluída; não é possível renovar o lease.', 409);
        }
        if (current.status === TASK_STATES.FAILED) {
          throw taskError('Tarefa já falhou; não é possível renovar o lease.', 409);
        }
        if (current.status === TASK_STATES.AVAILABLE) {
          throw taskError('Tarefa não está atribuída; não é possível renovar o lease.', 409);
        }
        if (![TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(current.status)) {
          throw taskError('Tarefa não está num estado que permita renovação do lease.', 409);
        }
        const now = clock();
        if (current.leaseExpiresAt && current.leaseExpiresAt <= now) {
          throw taskError('Lease expirado; não é possível renovar.', 409);
        }
        return {
          ...current,
          leaseExpiresAt: now + leaseMs
        };
      });
    },

    async recoverExpired() {
      return withLock('lease-recovery', async (assertOwned) => {
        const drained = pendingRecovered.splice(0, pendingRecovered.length);
        const recovered = await recoverExpiredLeases(clock(), assertOwned);
        await cleanupStaleIndexes(cleanupBatchSize);
        return [...drained, ...recovered];
      });
    },

    async drainRecovered() {
      return pendingRecovered.splice(0, pendingRecovered.length);
    },

    async health() { return (await redis.ping()) === 'PONG'; },
    async close() { if (typeof redis.quit === 'function') await redis.quit(); },

    async deleteTasksForOperation(operationId, ownerId) {
      let cursor = '0';
      const taskPrefix = `${prefix}:device-task:`;
      do {
        const result = await redis.scan(cursor, 'MATCH', `${taskPrefix}*`, 'COUNT', 100);
        cursor = result[0];
        for (const key of result[1]) {
          const task = await redis.hgetall(key);
          if (task && task.payload) {
            try {
              const payload = JSON.parse(task.payload);
              if (payload.operationId === operationId && payload.ownerId === ownerId) {
                const taskId = payload.id;
                await redis.del(key);
                await redis.zrem(availableKey(ownerId, payload.deviceId), taskId);
                await redis.zrem(leaseKey, taskId);
              }
            } catch {
              // Ignore parse errors
            }
          }
        }
      } while (cursor !== '0');
    }
  };
}

module.exports = { createRedisDeviceTaskQueue };
