const crypto = require('node:crypto');
const { TASK_STATES, FAILURE_CLASSES, validateTaskInput, validateTaskResult, assertFailureClass, toTaskResponse, taskError } = require('../domain/deviceTaskContracts');

function createInMemoryDeviceTaskQueue(options = {}) {
  const clock = options.clock || (() => Date.now());
  const leaseMs = options.leaseMs || 30_000;
  const retryDelayMs = options.retryDelayMs || 1_000;
  const defaultMaxAttempts = options.maxAttempts || 3;
  const tasks = new Map();
  const pendingRecovered = [];

  function expireLeases() {
    const now = clock();
    const recovered = [];
    for (const task of tasks.values()) {
      if ([TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(task.status) && task.leaseExpiresAt <= now) {
        const retryScheduled = task.attemptNumber < task.maxAttempts;
        const backoffMs = retryDelayMs * (2 ** Math.max(task.attemptNumber - 1, 0));
        task.lastLeaseId = task.lastLeaseId || task.leaseId || null;
        task.leaseId = null;
        task.availableAt = retryScheduled ? Math.max(task.leaseExpiresAt || now, 0) + backoffMs : now;
        task.leaseExpiresAt = null;
        task.status = retryScheduled ? TASK_STATES.AVAILABLE : TASK_STATES.FAILED;
        task.result = {
          failureClass: retryScheduled ? FAILURE_CLASSES.TRANSIENT : FAILURE_CLASSES.DEFINITIVE,
          reasonCode: 'LEASE_EXPIRED'
        };
        if (!retryScheduled) task.instruction = null;
        recovered.push({ task: toTaskResponse(task), retryScheduled, reasonCode: 'LEASE_EXPIRED' });
      }
    }
    return recovered;
  }

  function findOwned(input, actionName) {
    if (typeof input?.leaseId !== 'string' || input.leaseId.length === 0) {
      throw taskError('Lease da tarefa inválido ou expirado.', 409);
    }
    const task = tasks.get(input.taskId);
    if (!task || task.ownerId !== input.ownerId || task.deviceId !== input.deviceId) {
      throw taskError('Tarefa não encontrada.', 404);
    }
    if (task.status === TASK_STATES.COMPLETED) {
      if (task.lastLeaseId !== input.leaseId) throw taskError('Lease da tarefa inválido ou expirado.', 409);
      if (actionName === 'complete') return task;
      throw taskError('Tarefa não está disponível; já se encontra em estado terminal.', 409);
    }
    if (task.status === TASK_STATES.FAILED) {
      if (task.lastLeaseId !== input.leaseId) throw taskError('Lease da tarefa inválido ou expirado.', 409);
      if (actionName === 'fail') return task;
      throw taskError('Tarefa não está disponível; já se encontra em estado terminal.', 409);
    }
    if (task.leaseId !== input.leaseId) {
      throw taskError('Lease da tarefa inválido ou expirado.', 409);
    }
    if (task.leaseExpiresAt && task.leaseExpiresAt <= clock()) {
      throw taskError('Lease da tarefa inválido ou expirado.', 409);
    }
    return task;
  }

  return {
    async enqueue(input) {
      const values = validateTaskInput(input);
      const now = clock();
      const existing = values.taskId ? tasks.get(values.taskId) : null;
      if (existing) {
        if (existing.ownerId !== values.ownerId || existing.deviceId !== values.deviceId || existing.operationId !== values.operationId || existing.taskType !== values.taskType) {
          throw taskError('Identificador de tarefa já associado a outra operação ou dispositivo.', 409);
        }
        return toTaskResponse(existing);
      }
      const task = {
        id: values.taskId || crypto.randomUUID(),
        ...values,
        maxAttempts: values.maxAttempts || defaultMaxAttempts,
        status: TASK_STATES.AVAILABLE,
        attemptNumber: 0,
        availableAt: now,
        leaseId: null,
        lastLeaseId: null,
        leaseExpiresAt: null,
        result: null
      };
      tasks.set(task.id, task);
      return toTaskResponse(task);
    },

    async claimNext({ ownerId, deviceId }) {
      const expired = expireLeases();
      if (expired.length) pendingRecovered.push(...expired);
      const now = clock();
      const task = [...tasks.values()].find((item) => item.ownerId === ownerId && item.deviceId === deviceId && item.status === TASK_STATES.AVAILABLE && item.availableAt <= now);
      if (!task) return null;
      task.status = TASK_STATES.CLAIMED;
      task.attemptNumber += 1;
      task.leaseId = crypto.randomBytes(24).toString('base64url');
      task.lastLeaseId = task.leaseId;
      task.leaseExpiresAt = now + leaseMs;
      return toTaskResponse(task);
    },

    async receive(input) {
      const task = findOwned(input, 'receive');
      if (task.status === TASK_STATES.RECEIVED) return toTaskResponse(task);
      if (task.status !== TASK_STATES.CLAIMED) throw taskError('Tarefa não está disponível para receção.', 409);
      task.status = TASK_STATES.RECEIVED;
      return toTaskResponse(task);
    },

    async complete(input) {
      const task = findOwned(input, 'complete');
      if (task.status === TASK_STATES.COMPLETED) return toTaskResponse(task);
      if (task.status !== TASK_STATES.RECEIVED) throw taskError('Tarefa não está disponível para conclusão.', 409);
      task.result = validateTaskResult(input.result || {});
      task.status = TASK_STATES.COMPLETED;
      task.lastLeaseId = task.leaseId;
      task.leaseId = null;
      task.leaseExpiresAt = null;
      task.instruction = null;
      return toTaskResponse(task);
    },

    async fail(input) {
      assertFailureClass(input.failureClass);
      const task = findOwned(input, 'fail');
      if (task.status === TASK_STATES.FAILED) return { task: toTaskResponse(task), retryScheduled: false };
      if (![TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(task.status)) {
        throw taskError('Tarefa não está disponível para falha.', 409);
      }
      const retry = input.failureClass === FAILURE_CLASSES.TRANSIENT && task.attemptNumber < task.maxAttempts;
      const backoffMs = retryDelayMs * (2 ** Math.max(task.attemptNumber - 1, 0));
      task.lastLeaseId = task.leaseId;
      task.leaseId = null;
      task.leaseExpiresAt = null;
      task.availableAt = clock() + (retry ? backoffMs : 0);
      task.status = retry ? TASK_STATES.AVAILABLE : TASK_STATES.FAILED;
      task.result = {
        failureClass: retry ? input.failureClass : FAILURE_CLASSES.DEFINITIVE,
        reasonCode: String(input.reasonCode || '').slice(0, 80) || null
      };
      if (!retry) task.instruction = null;
      return { task: toTaskResponse(task), retryScheduled: retry };
    },

    async renew(input) {
      const task = findOwned(input, 'renew');
      if (task.status === TASK_STATES.COMPLETED) {
        throw taskError('Tarefa já concluída; não é possível renovar o lease.', 409);
      }
      if (task.status === TASK_STATES.FAILED) {
        throw taskError('Tarefa já falhou; não é possível renovar o lease.', 409);
      }
      if (task.status === TASK_STATES.AVAILABLE) {
        throw taskError('Tarefa não está atribuída; não é possível renovar o lease.', 409);
      }
      if (![TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(task.status)) {
        throw taskError('Tarefa não está num estado que permita renovação do lease.', 409);
      }
      const now = clock();
      if (task.leaseExpiresAt && task.leaseExpiresAt <= now) {
        throw taskError('Lease expirado; não é possível renovar.', 409);
      }
      task.leaseExpiresAt = now + leaseMs;
      return toTaskResponse(task);
    },

    async recoverExpired() {
      const drained = pendingRecovered.splice(0, pendingRecovered.length);
      return [...drained, ...expireLeases()];
    },

    async drainRecovered() {
      return pendingRecovered.splice(0, pendingRecovered.length);
    },

    async close() {},

    async deleteTasksForOperation(operationId, ownerId) {
      for (const [taskId, task] of tasks.entries()) {
        if (task.operationId === operationId && task.ownerId === ownerId) {
          tasks.delete(taskId);
        }
      }
    },

    _tasks: tasks
  };
}

module.exports = { createInMemoryDeviceTaskQueue };
