const STAGE_STATES = Object.freeze({
  WAITING_STAGE_1: 'WAITING_STAGE_1',
  WAITING_STAGE_2: 'WAITING_STAGE_2',
  WAITING_STAGE_3: 'WAITING_STAGE_3',
  WAITING_DELIVERY: 'WAITING_DELIVERY',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED'
});

const TRANSITIONS = Object.freeze({
  WAITING_STAGE_1: new Set(['WAITING_STAGE_2', 'FAILED']),
  WAITING_STAGE_2: new Set(['WAITING_STAGE_3', 'FAILED']),
  WAITING_STAGE_3: new Set(['WAITING_DELIVERY', 'FAILED']),
  WAITING_DELIVERY: new Set(['COMPLETED', 'FAILED']),
  COMPLETED: new Set(),
  FAILED: new Set()
});

const DELIVERY_TASK_TYPES = Object.freeze([
  'OPERATION_STAGE_N_S',
  'OPERATION_STAGE_O1',
  'OPERATION_STAGE_O2',
  'OPERATION_ACCOUNT_PHONE'
]);

const DELIVERY_STATES = Object.freeze({
  PENDING: 'PENDING',
  QUEUED: 'QUEUED',
  CLAIMED: 'CLAIMED',
  RECEIVED: 'RECEIVED',
  RETRYING: 'RETRYING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED'
});

const DELIVERY_STAGE_LABELS = Object.freeze({
  OPERATION_STAGE_N_S: 'N/S',
  OPERATION_STAGE_O1: 'O1',
  OPERATION_STAGE_O2: 'O2',
  OPERATION_ACCOUNT_PHONE: 'Número'
});

const OPERATION_STATUS_LABELS = Object.freeze({
  WAITING_STAGE_1: 'Aguardando etapa 1 (N/S)',
  WAITING_STAGE_2: 'Aguardando etapa 2 (O1)',
  WAITING_STAGE_3: 'Aguardando etapa 3 (O2)',
  WAITING_DELIVERY: 'Em entrega no Android',
  COMPLETED: 'Concluída',
  FAILED: 'Com falha'
});

const DELIVERY_STATUS_LABELS = Object.freeze({
  ASSOCIATED: 'Associada',
  PENDING: 'Aguardando fila',
  QUEUED: 'Na fila',
  CLAIMED: 'Atribuída ao dispositivo',
  RECEIVED: 'Recebida pelo dispositivo',
  RETRYING: 'Em nova tentativa',
  COMPLETED: 'Concluída',
  FAILED: 'Com falha'
});

const STAGE_FIELDS = Object.freeze({ STAGE_1: ['N', 'S'], STAGE_2: ['O1'], STAGE_3: ['O2', 'PHONE'] });
const MAX_OPERATIONAL_VALUE_LENGTH = 500;
const OUTBOX_RETRY_BASE_MS = 5_000;
const OUTBOX_RETRY_MAX_MS = 60_000;

function calculateOutboxRetryDelayMs(attempts = 0) {
  const exponent = Number.isFinite(Number(attempts)) ? Math.max(0, Math.min(Math.trunc(Number(attempts)), 4)) : 0;
  return Math.min(OUTBOX_RETRY_BASE_MS * (2 ** exponent), OUTBOX_RETRY_MAX_MS);
}

function operationError(message, statusCode = 400) { return Object.assign(new Error(message), { statusCode }); }

function validateStagePayload(stage, body = {}) {
  const fields = STAGE_FIELDS[stage];
  if (!fields) throw operationError('Etapa de operação inválida.');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw operationError(`Payload da ${stage} inválido.`);
  const keys = Object.keys(body);
  if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
    throw operationError(`Payload da ${stage} não permitido. Esperado: ${fields.join(', ')}.`);
  }
  for (const field of fields) {
    if (typeof body[field] !== 'string' || body[field].length < 1 || body[field].length > MAX_OPERATIONAL_VALUE_LENGTH) {
      throw operationError(`${field} deve conter entre 1 e ${MAX_OPERATIONAL_VALUE_LENGTH} caracteres.`);
    }
  }
  return Object.fromEntries(fields.map((field) => [field, body[field]]));
}

function assertStageTransition(from, to) {
  if (!TRANSITIONS[from]?.has(to)) throw operationError(`Transição de estado ${from} para ${to} não permitida.`);
}

function operationStatusLabel(status) {
  return OPERATION_STATUS_LABELS[status] || status || 'Desconhecido';
}

function deliveryStatusLabel(status) {
  return DELIVERY_STATUS_LABELS[status] || status || 'Desconhecido';
}

function formatDeliveryRecord(row) {
  const taskType = row.task_type ?? row.taskType;
  const status = row.status;
  return {
    id: row.id ?? null,
    task_id: row.task_id ?? row.taskId,
    task_type: taskType,
    stage_label: DELIVERY_STAGE_LABELS[taskType] || taskType,
    status,
    status_label: deliveryStatusLabel(status),
    attempt_count: Number(row.attempt_count ?? row.attemptCount ?? 0),
    queued_at: row.queued_at ?? null,
    claimed_at: row.claimed_at ?? null,
    received_at: row.received_at ?? null,
    completed_at: row.completed_at ?? null,
    failed_at: row.failed_at ?? null,
    last_error_code: row.last_error_code ?? null,
    updated_at: row.updated_at ?? null
  };
}

function summarizeDeliveries(deliveries = [], operationStatus = null) {
  const ordered = [...deliveries]
    .map(formatDeliveryRecord)
    .sort((left, right) => DELIVERY_TASK_TYPES.indexOf(left.task_type) - DELIVERY_TASK_TYPES.indexOf(right.task_type));

  const stages = {};
  const counts = {
    total_expected: DELIVERY_TASK_TYPES.length,
    created: ordered.length,
    pending: 0,
    queued: 0,
    claimed: 0,
    received_by_device: 0,
    retrying: 0,
    completed: 0,
    failed: 0
  };

  for (const item of ordered) {
    stages[item.task_type] = item;
    if (item.status === DELIVERY_STATES.PENDING) counts.pending += 1;
    else if (item.status === DELIVERY_STATES.QUEUED) counts.queued += 1;
    else if (item.status === DELIVERY_STATES.CLAIMED) counts.claimed += 1;
    else if (item.status === DELIVERY_STATES.RECEIVED) counts.received_by_device += 1;
    else if (item.status === DELIVERY_STATES.RETRYING) counts.retrying += 1;
    else if (item.status === DELIVERY_STATES.COMPLETED) counts.completed += 1;
    else if (item.status === DELIVERY_STATES.FAILED) counts.failed += 1;
  }

  const intake = {
    stage_1_received: [STAGE_STATES.WAITING_STAGE_2, STAGE_STATES.WAITING_STAGE_3, STAGE_STATES.WAITING_DELIVERY, STAGE_STATES.COMPLETED].includes(operationStatus) || Boolean(stages.OPERATION_STAGE_N_S),
    stage_2_received: [STAGE_STATES.WAITING_STAGE_3, STAGE_STATES.WAITING_DELIVERY, STAGE_STATES.COMPLETED].includes(operationStatus) || Boolean(stages.OPERATION_STAGE_O1),
    stage_3_received: [STAGE_STATES.WAITING_DELIVERY, STAGE_STATES.COMPLETED].includes(operationStatus) || Boolean(stages.OPERATION_STAGE_O2),
    all_received: [STAGE_STATES.WAITING_DELIVERY, STAGE_STATES.COMPLETED].includes(operationStatus)
      || (Boolean(stages.OPERATION_STAGE_N_S) && Boolean(stages.OPERATION_STAGE_O1) && Boolean(stages.OPERATION_STAGE_O2))
  };

  let aggregateDeliveryStatus = 'ASSOCIATED';
  let latestDeliveryStage = null;
  if (ordered.length > 0) {
    latestDeliveryStage = ordered[ordered.length - 1].task_type;
    if (ordered.length === DELIVERY_TASK_TYPES.length && counts.completed === DELIVERY_TASK_TYPES.length) {
      aggregateDeliveryStatus = DELIVERY_STATES.COMPLETED;
    } else if (counts.failed > 0) {
      aggregateDeliveryStatus = DELIVERY_STATES.FAILED;
    } else if (counts.retrying > 0) {
      aggregateDeliveryStatus = DELIVERY_STATES.RETRYING;
    } else if (counts.received_by_device > 0) {
      aggregateDeliveryStatus = DELIVERY_STATES.RECEIVED;
    } else if (counts.claimed > 0) {
      aggregateDeliveryStatus = DELIVERY_STATES.CLAIMED;
    } else if (counts.queued > 0) {
      aggregateDeliveryStatus = DELIVERY_STATES.QUEUED;
    } else if (counts.pending > 0) {
      aggregateDeliveryStatus = DELIVERY_STATES.PENDING;
    }
  }

  return {
    intake,
    deliveries: ordered,
    stages,
    delivery_summary: counts,
    aggregate_delivery_stage: latestDeliveryStage,
    aggregate_delivery_status: aggregateDeliveryStatus
  };
}

module.exports = {
  STAGE_STATES,
  STAGE_FIELDS,
  DELIVERY_TASK_TYPES,
  DELIVERY_STATES,
  DELIVERY_STAGE_LABELS,
  OPERATION_STATUS_LABELS,
  DELIVERY_STATUS_LABELS,
  MAX_OPERATIONAL_VALUE_LENGTH,
  OUTBOX_RETRY_BASE_MS,
  OUTBOX_RETRY_MAX_MS,
  calculateOutboxRetryDelayMs,
  validateStagePayload,
  assertStageTransition,
  operationStatusLabel,
  deliveryStatusLabel,
  formatDeliveryRecord,
  summarizeDeliveries,
  operationError
};
