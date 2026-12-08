const { DELIVERY_STATES, calculateOutboxRetryDelayMs } = require('../domain/integrationOperationContracts');

function getPredecessorTaskType(taskType) {
  switch (taskType) {
    case 'OPERATION_STAGE_O1':
      return 'OPERATION_STAGE_N_S';
    case 'OPERATION_STAGE_O2':
      return 'OPERATION_STAGE_O1';
    case 'OPERATION_ACCOUNT_PHONE':
      return 'OPERATION_STAGE_O2';
    default:
      return null;
  }
}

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

  const predecessorTaskType = getPredecessorTaskType(row.task_type);
  if (predecessorTaskType) {
    const predecessorDelivery = deliveries.find((item) => item.task_type === predecessorTaskType);
    if (predecessorDelivery?.status === DELIVERY_STATES.FAILED) {
      await integrationOperationRepository.cancelOutboxItem?.({
        outboxId: row.id,
        reasonMessage: `PREDECESSOR_${predecessorTaskType}_FAILED`
      });
      return { dispatched: false, reason: 'PREDECESSOR_FAILED' };
    }
    if (!predecessorDelivery || predecessorDelivery.status !== DELIVERY_STATES.COMPLETED) {
      return { dispatched: false, reason: `WAITING_FOR_${predecessorTaskType}` };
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
