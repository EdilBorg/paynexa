const { dispatchOutboxRecord, recordOutboxFailure } = require('./outboxDispatcher');

function createDeviceTaskService({ queue, deviceRepository, transactionRepository, integrationOperationRepository = null, auditRepository = null }) {
  function requireQueue() {
    if (!queue) throw Object.assign(new Error('Adapter de tarefas de produção não configurado.'), { statusCode: 503 });
    return queue;
  }

  async function audit(entry) {
    if (!auditRepository) return;
    try { await auditRepository.record(entry); } catch { /* Histórico de entrega não bloqueia a fila temporária. */ }
  }

  async function mark(task, status, extras = {}) {
    if (!task?.operationId || !integrationOperationRepository) return null;
    if (typeof integrationOperationRepository.recordDeliveryTransition === 'function') {
      const result = await integrationOperationRepository.recordDeliveryTransition({
        operationId: task.operationId,
        ownerId: task.ownerId,
        deviceId: task.deviceId,
        taskId: task.taskId || task.id,
        taskType: task.taskType,
        status,
        attemptNumber: task.attemptNumber ?? 0,
        leaseId: extras.leaseId ?? task.leaseId ?? null,
        reasonCode: extras.reasonCode ?? task.result?.reasonCode ?? null,
        failureClass: extras.failureClass ?? task.result?.failureClass ?? null
      });
      return result;
    }
    await integrationOperationRepository.markDelivery?.(task.operationId, task.ownerId, { stage: task.taskType, status });
    return null;
  }

  async function assertAssociation({ ownerId, deviceId, operationId }) {
    const device = await deviceRepository.findByOwner?.(deviceId, ownerId)
      || await deviceRepository.findForOwner?.(deviceId, ownerId)
      || await deviceRepository.findForUser?.(deviceId, { id: ownerId, role: 'MERCHANT' });
    if (!device || device.status !== 'ACTIVE') throw Object.assign(new Error('Dispositivo não encontrado.'), { statusCode: 404 });
    const operation = await transactionRepository.findForUser(operationId, { id: ownerId, role: 'MERCHANT' })
      || await integrationOperationRepository?.getForOwner?.(operationId, ownerId);
    if (!operation) throw Object.assign(new Error('Operação não encontrada.'), { statusCode: 404 });
  }

  async function syncRecoveredTask({ task, retryScheduled, reasonCode = 'LEASE_EXPIRED' }) {
    await mark(task, retryScheduled ? 'RETRYING' : 'FAILED', {
      reasonCode,
      failureClass: retryScheduled ? 'TRANSIENT' : 'DEFINITIVE'
    });
    await audit({
      actorUserId: task.ownerId,
      targetUserId: task.ownerId,
      action: 'DEVICE_TASK_LEASE_EXPIRED',
      entityType: 'DEVICE_TASK',
      entityId: task.taskId,
      details: { reasonCode, retryScheduled }
    });
  }

  async function enqueueInternal(input) {
    const adapter = requireQueue();
    await assertAssociation(input);
    const task = await adapter.enqueue(input);
    await audit({
      actorUserId: input.ownerId,
      targetUserId: input.ownerId,
      action: 'DEVICE_TASK_ENQUEUED',
      entityType: 'DEVICE_TASK',
      entityId: task.taskId
    });
    if (!input.fromOutbox) {
      await mark(task, 'QUEUED');
    }
    return task;
  }

  async function dispatchUnlockedDeliveries(task) {
    if (!task?.operationId || !integrationOperationRepository) return;
    if (typeof integrationOperationRepository.listPendingOutboxForOperation !== 'function') return;
    const pending = await integrationOperationRepository.listPendingOutboxForOperation(task.operationId, task.ownerId);
    for (const row of pending) {
      try {
        await dispatchOutboxRecord({
          row,
          integrationOperationRepository,
          enqueueTask: enqueueInternal
        });
      } catch (error) {
        await recordOutboxFailure(integrationOperationRepository, row, error);
      }
    }
  }

  return {
    enqueue: enqueueInternal,

    async next(device) {
      const adapter = requireQueue();
      const task = await adapter.claimNext({ ownerId: device.ownerId, deviceId: device.id });
      if (typeof adapter.drainRecovered === 'function') {
        const recovered = await adapter.drainRecovered();
        for (const item of recovered) {
          await syncRecoveredTask(item);
        }
      }
      if (task) {
        await mark(task, 'CLAIMED');
        await audit({
          actorUserId: device.ownerId,
          targetUserId: device.ownerId,
          action: 'DEVICE_TASK_CLAIMED',
          entityType: 'DEVICE_TASK',
          entityId: task.taskId
        });
      }
      return task;
    },

    async received(device, input) {
      const task = await requireQueue().receive({ ...input, ownerId: device.ownerId, deviceId: device.id });
      await mark(task, 'RECEIVED', { leaseId: input.leaseId });
      await audit({
        actorUserId: device.ownerId,
        targetUserId: device.ownerId,
        action: 'DEVICE_TASK_RECEIVED',
        entityType: 'DEVICE_TASK',
        entityId: task.taskId
      });
      return task;
    },

    async completed(device, input) {
      const task = await requireQueue().complete({ ...input, ownerId: device.ownerId, deviceId: device.id });
      const markResult = await mark(task, 'COMPLETED', { leaseId: input.leaseId });
      await audit({
        actorUserId: device.ownerId,
        targetUserId: device.ownerId,
        action: 'DEVICE_TASK_COMPLETED',
        entityType: 'DEVICE_TASK',
        entityId: task.taskId
      });
      await dispatchUnlockedDeliveries(task);
      if (markResult?.reachedTerminal) {
        const adapter = requireQueue();
        if (typeof adapter.deleteTasksForOperation === 'function') {
          await adapter.deleteTasksForOperation(task.operationId, task.ownerId);
        }
      }
      return task;
    },

    async failed(device, input) {
      const result = await requireQueue().fail({ ...input, ownerId: device.ownerId, deviceId: device.id });
      const markResult = await mark(result.task, result.retryScheduled ? 'RETRYING' : 'FAILED', {
        leaseId: input.leaseId,
        reasonCode: result.task.result?.reasonCode,
        failureClass: result.task.result?.failureClass
      });
      await audit({
        actorUserId: device.ownerId,
        targetUserId: device.ownerId,
        action: 'DEVICE_TASK_FAILED',
        entityType: 'DEVICE_TASK',
        entityId: result.task.taskId,
        details: { reasonCode: result.task.result?.reasonCode, retryScheduled: result.retryScheduled }
      });
      if (markResult?.reachedTerminal) {
        const adapter = requireQueue();
        if (typeof adapter.deleteTasksForOperation === 'function') {
          await adapter.deleteTasksForOperation(result.task.operationId, result.task.ownerId);
        }
      }
      return result;
    },

    async renew(device, input) {
      const task = await requireQueue().renew({ ...input, ownerId: device.ownerId, deviceId: device.id });
      await audit({
        actorUserId: device.ownerId,
        targetUserId: device.ownerId,
        action: 'DEVICE_TASK_LEASE_RENEWED',
        entityType: 'DEVICE_TASK',
        entityId: task.taskId,
        details: { leaseId: task.leaseId, leaseExpiresAt: task.leaseExpiresAt }
      });
      return task;
    },

    syncRecoveredTask,

    async cleanupOperationQueue(operationId, ownerId) {
      const adapter = requireQueue();
      if (typeof adapter.deleteTasksForOperation === 'function') {
        await adapter.deleteTasksForOperation(operationId, ownerId);
      }
    }
  };
}

module.exports = { createDeviceTaskService };
