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

function buildInstructionFromOperationalData(taskType, operationalData) {
  if (!operationalData || typeof operationalData !== 'object') return null;
  switch (taskType) {
    case 'OPERATION_STAGE_N_S':
      return operationalData.N && operationalData.S ? { N: operationalData.N, S: operationalData.S } : null;
    case 'OPERATION_STAGE_O1':
      return operationalData.O1 ? { O1: operationalData.O1 } : null;
    case 'OPERATION_STAGE_O2':
      return operationalData.O2 ? { O2: operationalData.O2 } : null;
    case 'OPERATION_ACCOUNT_PHONE':
      return operationalData.PHONE ? { phoneNumber: operationalData.PHONE } : null;
    default:
      return null;
  }
}

async function dispatchOutboxRecord({
  row,
  integrationOperationRepository,
  enqueueTask
}) {
  const operation = await integrationOperationRepository.getForOwner(row.operation_id, row.owner_id);
  const operationalData = operation?.operational_data || {};
  const instruction = buildInstructionFromOperationalData(row.task_type, operationalData);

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

  if (!instruction) {
    await integrationOperationRepository.cancelOutboxItem?.({
      outboxId: row.id,
      reasonMessage: 'OPERATIONAL_DATA_MISSING'
    });
    return { dispatched: false, reason: 'OPERATIONAL_DATA_MISSING' };
  }

  await enqueueTask({
    taskId: row.task_id,
    ownerId: row.owner_id,
    deviceId: row.device_id,
    operationId: row.operation_id,
    taskType: row.task_type,
    instruction,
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
