function createDeviceTaskService({ queue, deviceRepository, transactionRepository, integrationOperationRepository = null, auditRepository = null }) {
  function requireQueue() { if (!queue) throw Object.assign(new Error('Adapter de tarefas de produção não configurado.'), { statusCode: 503 }); return queue; }
  async function audit(entry) { if (!auditRepository) return; try { await auditRepository.record(entry); } catch { /* Histórico de entrega não bloqueia a fila temporária. */ } }
  async function mark(task, status) { if (!task?.operationId) return; await integrationOperationRepository?.markDelivery?.(task.operationId, task.ownerId, { stage: task.taskType, status }); }
  async function assertAssociation({ ownerId, deviceId, operationId }) {
    const device = await deviceRepository.findByOwner?.(deviceId, ownerId) || await deviceRepository.findForOwner?.(deviceId, ownerId) || await deviceRepository.findForUser?.(deviceId, { id: ownerId, role: 'MERCHANT' });
    if (!device || device.status !== 'ACTIVE') throw Object.assign(new Error('Dispositivo não encontrado.'), { statusCode: 404 });
    const operation = await transactionRepository.findForUser(operationId, { id: ownerId, role: 'MERCHANT' })
      || await integrationOperationRepository?.getForOwner?.(operationId, ownerId);
    if (!operation) throw Object.assign(new Error('Operação não encontrada.'), { statusCode: 404 });
  }
  return {
    async enqueue(input) { const adapter = requireQueue(); await assertAssociation(input); const task = await adapter.enqueue(input); await audit({ actorUserId: input.ownerId, targetUserId: input.ownerId, action: 'DEVICE_TASK_ENQUEUED', entityType: 'DEVICE_TASK', entityId: task.taskId }); await integrationOperationRepository?.markDelivery?.(input.operationId, input.ownerId, { stage: input.taskType, status: 'QUEUED' }); return task; },
    async next(device) { return requireQueue().claimNext({ ownerId: device.ownerId, deviceId: device.id }); },
    async received(device, input) { const task = await requireQueue().receive({ ...input, ownerId: device.ownerId, deviceId: device.id }); await mark(task, 'RECEIVED'); await audit({ actorUserId: device.ownerId, targetUserId: device.ownerId, action: 'DEVICE_TASK_RECEIVED', entityType: 'DEVICE_TASK', entityId: task.taskId }); return task; },
    async completed(device, input) { const task = await requireQueue().complete({ ...input, ownerId: device.ownerId, deviceId: device.id }); await mark(task, 'COMPLETED'); await audit({ actorUserId: device.ownerId, targetUserId: device.ownerId, action: 'DEVICE_TASK_COMPLETED', entityType: 'DEVICE_TASK', entityId: task.taskId }); return task; },
    async failed(device, input) { const result = await requireQueue().fail({ ...input, ownerId: device.ownerId, deviceId: device.id }); await mark(result.task, result.retryScheduled ? 'RETRYING' : 'FAILED'); await audit({ actorUserId: device.ownerId, targetUserId: device.ownerId, action: 'DEVICE_TASK_FAILED', entityType: 'DEVICE_TASK', entityId: result.task.taskId, details: { reasonCode: result.task.result?.reasonCode, retryScheduled: result.retryScheduled } }); return result; }
  };
}

module.exports = { createDeviceTaskService };
