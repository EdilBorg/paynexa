const { validateTransaction } = require('../security/validation');
const { FAILURE_CLASSES, classifyFailure } = require('./transactionStates');

const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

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
    result: operation.result ?? null,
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
