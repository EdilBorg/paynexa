const { DELIVERY_STATES, calculateOutboxRetryDelayMs } = require('../domain/integrationOperationContracts');

async function dispatchOutboxRecord({
  row,
  integrationOperationRepository,
  enqueueTask
}) {
  const deliveries = typeof integrationOperationRepository.listDeliveriesForOperation === 'function'
    ? await integrationOperationRepository.listDeliveriesForOperation(row.operation_id, row.owner_id)
    : [];
  const existingDelivery = deliveries.find((item) => item.task_id === row.task_id || item.task_type === row.task_type);

  if (existingDelivery && [DELIVERY_STATES.COMPLETED, DELIVERY_STATES.FAILED].includes(existingDelivery.status)) {
    await integrationOperationRepository.markOutboxDispatched({
      outboxId: row.id,
      operationId: row.operation_id,
      ownerId: row.owner_id,
      deviceId: row.device_id,
      taskId: row.task_id,
      taskType: row.task_type
    });
    return { dispatched: true, reason: 'ALREADY_TERMINAL' };
  }

  if (row.task_type === 'OPERATION_ACCOUNT_PHONE') {
    const o2Delivery = deliveries.find((item) => item.task_type === 'OPERATION_STAGE_O2');
    if (o2Delivery?.status === DELIVERY_STATES.FAILED) {
      await integrationOperationRepository.cancelOutboxItem?.({
        outboxId: row.id,
        reasonMessage: 'PREDECESSOR_O2_FAILED'
      });
      return { dispatched: false, reason: 'PREDECESSOR_FAILED' };
    }
    if (!o2Delivery || o2Delivery.status !== DELIVERY_STATES.COMPLETED) {
      return { dispatched: false, reason: 'WAITING_FOR_O2' };
    }
  }

  if (!row.payload || typeof row.payload !== 'object') {
    await integrationOperationRepository.cancelOutboxItem?.({
      outboxId: row.id,
      reasonMessage: 'OUTBOX_EMPTY_PAYLOAD'
    });
    return { dispatched: false, reason: 'EMPTY_PAYLOAD' };
  }

  await enqueueTask({
    taskId: row.task_id,
    ownerId: row.owner_id,
    deviceId: row.device_id,
    operationId: row.operation_id,
    taskType: row.task_type,
    instruction: row.payload,
    fromOutbox: true
  });

  await integrationOperationRepository.markOutboxDispatched({
    outboxId: row.id,
    operationId: row.operation_id,
    ownerId: row.owner_id,
    deviceId: row.device_id,
    taskId: row.task_id,
    taskType: row.task_type
  });

  return { dispatched: true };
}

async function recordOutboxFailure(integrationOperationRepository, row, error) {
  await integrationOperationRepository.markOutboxFailed?.({
    outboxId: row.id,
    errorMessage: error?.message || 'OUTBOX_DISPATCH_FAILED',
    retryDelayMs: calculateOutboxRetryDelayMs(row?.attempts)
  }).catch(() => undefined);
}

module.exports = { dispatchOutboxRecord, recordOutboxFailure };
