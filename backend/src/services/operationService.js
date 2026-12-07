const { validateOperationRequest, toOperationResponse } = require('../domain/operationContracts');

function fingerprint(operation) {
  const safe = {
    reference: operation.reference,
    amount: Number(operation.amount),
    currency: operation.currency,
    metadata: operation.metadata
  };
  function stable(value) {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object') {
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
  }
  return stable(safe);
}

function createConflictError() {
  const error = new Error('A chave de idempotência já foi usada com conteúdo diferente.');
  error.statusCode = 409;
  return error;
}

function createOperationService({ transactionRepository, auditRepository, historyRepository = null }) {
  const locks = new Map();

  async function receive({ merchantId, idempotencyKey, operation }) {
    const input = validateOperationRequest({ ...(operation || {}), idempotencyKey });
    const lockKey = `${merchantId}:${input.idempotencyKey}`;
    const previous = locks.get(lockKey) || Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      const existing = await transactionRepository.findByIdempotencyKey(merchantId, input.idempotencyKey);
      if (existing) {
        if (fingerprint(existing) !== fingerprint(input)) throw createConflictError();
        return { created: false, operation: toOperationResponse(existing) };
      }
      let created;
      try {
        created = await transactionRepository.create({ merchantId, ...input });
      } catch (error) {
        if (error.code !== '23505') throw error;
        const concurrent = await transactionRepository.findByIdempotencyKey(merchantId, input.idempotencyKey);
        if (!concurrent) throw error;
        if (fingerprint(concurrent) !== fingerprint(input)) throw createConflictError();
        return { created: false, operation: toOperationResponse(concurrent) };
      }
      await auditRepository.record({ actorUserId: merchantId, targetUserId: merchantId, action: 'TRANSACTION_RECEIVED', entityType: 'TRANSACTION', entityId: created.id });
      if (historyRepository) await historyRepository.recordEvent({ operationId: created.id, eventType: 'RECEIVED', toStatus: created.status || 'PENDING', reasonCode: 'idempotent_intake' });
      return { created: true, operation: toOperationResponse(created) };
    });
    locks.set(lockKey, current);
    try {
      return await current;
    } finally {
      if (locks.get(lockKey) === current) locks.delete(lockKey);
    }
  }

  return { receive };
}

module.exports = { createOperationService };
