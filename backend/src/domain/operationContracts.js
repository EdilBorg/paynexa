const { validateTransaction } = require('../security/validation');
const { FAILURE_CLASSES, classifyFailure } = require('./transactionStates');

const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function sanitizeResult(value, depth = 0) {
  if (depth > 5 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeResult(item, depth + 1));
  const forbidden = new Set(['n', 's', 'o1', 'o2', 'password', 'secret', 'token', 'credential', 'credentials', 'pin', 'otp', 'cvv', 'cvc']);
  return Object.fromEntries(Object.entries(value).filter(([key]) => !forbidden.has(key.toLowerCase())).slice(0, 50).map(([key, item]) => [key, sanitizeResult(item, depth + 1)]));
}

function validateOperationRequest({ idempotencyKey, ...body } = {}) {
  const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!IDEMPOTENCY_KEY.test(key)) throw new Error('Chave de idempotência inválida.');
  return { idempotencyKey: key, ...validateTransaction(body) };
}

function toOperationResponse(operation) {
  return {
    id: operation.id,
    idempotencyKey: operation.idempotency_key ?? operation.idempotencyKey,
    reference: operation.reference,
    amount: operation.amount,
    currency: operation.currency,
    status: operation.status,
    result: sanitizeResult(operation.result ?? null),
    createdAt: operation.created_at ?? operation.createdAt,
    updatedAt: operation.updated_at ?? operation.updatedAt
  };
}

function createHistoryEvent({ operationId, eventType, fromStatus = null, toStatus = null, reasonCode = null }) {
  if (!operationId || !eventType) throw new Error('Histórico de operação incompleto.');
  return { operationId, eventType, fromStatus, toStatus, reasonCode };
}

function createAttemptRecord({ operationId, attemptNumber, outcome, failureClass, reasonCode = null }) {
  if (!operationId || !Number.isInteger(attemptNumber) || attemptNumber < 1) throw new Error('Número de tentativa inválido.');
  if (!['SUCCESS', 'TRANSIENT_FAILURE', 'DEFINITIVE_FAILURE'].includes(outcome)) throw new Error('Resultado de tentativa inválido.');
  if (outcome === 'SUCCESS' && failureClass !== undefined) throw new Error('Sucesso não pode ter classe de falha.');
  if (outcome !== 'SUCCESS') classifyFailure({ failureClass });
  return { operationId, attemptNumber, outcome, failureClass: outcome === 'SUCCESS' ? null : failureClass, reasonCode };
}

module.exports = { FAILURE_CLASSES, validateOperationRequest, toOperationResponse, createHistoryEvent, createAttemptRecord };
