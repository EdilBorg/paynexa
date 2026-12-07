const crypto = require('node:crypto');
const { TASK_STATES, FAILURE_CLASSES, validateTaskInput, validateTaskResult, assertFailureClass, toTaskResponse, taskError } = require('../domain/deviceTaskContracts');

function createInMemoryDeviceTaskQueue(options = {}) {
  const clock = options.clock || (() => Date.now());
  const leaseMs = options.leaseMs || 30_000;
  const retryDelayMs = options.retryDelayMs || 1_000;
  const defaultMaxAttempts = options.maxAttempts || 3;
  const tasks = new Map();

  function expireLeases() {
    const now = clock();
    for (const task of tasks.values()) {
      if ([TASK_STATES.CLAIMED, TASK_STATES.RECEIVED].includes(task.status) && task.leaseExpiresAt <= now) {
        task.status = TASK_STATES.AVAILABLE; task.leaseId = null; task.leaseExpiresAt = null; task.availableAt = now;
      }
    }
  }
  function findOwned(input) {
    const task = tasks.get(input.taskId);
    if (!task || task.ownerId !== input.ownerId || task.deviceId !== input.deviceId) throw taskError('Tarefa não encontrada.', 404);
    if ([TASK_STATES.COMPLETED, TASK_STATES.FAILED].includes(task.status)) return task;
    if (task.leaseId !== input.leaseId) throw taskError('Lease da tarefa inválido ou expirado.', 409);
    return task;
  }
  return {
    async enqueue(input) {
      const values = validateTaskInput(input); const now = clock();
      const existing = values.taskId ? tasks.get(values.taskId) : null;
      if (existing) return toTaskResponse(existing);
      const task = { id: values.taskId || crypto.randomUUID(), ...values, maxAttempts: values.maxAttempts || defaultMaxAttempts, status: TASK_STATES.AVAILABLE, attemptNumber: 0, availableAt: now, leaseId: null, leaseExpiresAt: null, result: null };
      tasks.set(task.id, task); return toTaskResponse(task);
    },
    async claimNext({ ownerId, deviceId }) {
      expireLeases(); const now = clock();
      const task = [...tasks.values()].find((item) => item.ownerId === ownerId && item.deviceId === deviceId && item.status === TASK_STATES.AVAILABLE && item.availableAt <= now);
      if (!task) return null;
      task.status = TASK_STATES.CLAIMED; task.attemptNumber += 1; task.leaseId = crypto.randomBytes(24).toString('base64url'); task.leaseExpiresAt = now + leaseMs;
      return toTaskResponse(task);
    },
    async receive(input) {
      expireLeases(); const task = findOwned(input);
      if (task.status === TASK_STATES.RECEIVED) return toTaskResponse(task);
      if (task.status !== TASK_STATES.CLAIMED) throw taskError('Tarefa não está disponível para receção.', 409);
      task.status = TASK_STATES.RECEIVED; return toTaskResponse(task);
    },
    async complete(input) {
      expireLeases(); const task = findOwned(input);
      if (task.status === TASK_STATES.COMPLETED) return toTaskResponse(task);
      if (task.status !== TASK_STATES.RECEIVED) throw taskError('Tarefa não está disponível para conclusão.', 409);
      task.result = validateTaskResult(input.result || {}); task.status = TASK_STATES.COMPLETED; task.leaseId = null; task.leaseExpiresAt = null; return toTaskResponse(task);
    },
    async fail(input) {
      expireLeases(); const task = findOwned(input); assertFailureClass(input.failureClass);
      if (task.status === TASK_STATES.FAILED) return { task: toTaskResponse(task), retryScheduled: false };
      if (task.status !== TASK_STATES.RECEIVED) throw taskError('Tarefa não está disponível para falha.', 409);
      const retry = input.failureClass === FAILURE_CLASSES.TRANSIENT && task.attemptNumber < task.maxAttempts;
      task.leaseId = null; task.leaseExpiresAt = null; task.availableAt = clock() + (retry ? retryDelayMs : 0); task.status = retry ? TASK_STATES.AVAILABLE : TASK_STATES.FAILED; task.result = { failureClass: retry ? input.failureClass : FAILURE_CLASSES.DEFINITIVE, reasonCode: String(input.reasonCode || '').slice(0, 80) || null };
      return { task: toTaskResponse(task), retryScheduled: retry };
    },
    _tasks: tasks
  };
}

module.exports = { createInMemoryDeviceTaskQueue };
