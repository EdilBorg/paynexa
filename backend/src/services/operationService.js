const { validateOperationRequest, toOperationResponse } = require('../domain/operationContracts');
const crypto = require('node:crypto');

function fingerprint(operation) {
  const operationalDataFingerprint = operation.operational_data_fingerprint
    ? Buffer.from(operation.operational_data_fingerprint).toString('hex')
    : operation.operationalDataFingerprint
      ? Buffer.from(operation.operationalDataFingerprint).toString('hex')
      : operation.operationalData ? crypto.createHash('sha256').update(JSON.stringify(operation.operationalData)).digest('hex') : null;
  const safe = {
    operationalDataFingerprint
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

  async function recordSafely(repository, entry, method) {
    if (!repository || typeof repository[method] !== 'function') return;
    try { await repository[method](entry); } catch { /* A operação persistida não deve ser revertida por uma falha de telemetria. */ }
  }

  async function receive({ merchantId, idempotencyKey, operation }) {
    const input = validateOperationRequest({ ...(operation || {}), idempotencyKey });
    const lockKey = `${merchantId}:${input.idempotencyKey}`;
    const previous = locks.get(lockKey) || Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      const existing = await transactionRepository.findByIdempotencyKey(merchantId, input.idempotencyKey);
      if (existing) {
        if (fingerprint(existing) !== fingerprint(input)) {
          const error = createConflictError();
          await recordSafely(auditRepository, { actorUserId: merchantId, targetUserId: merchantId, action: 'TRANSACTION_IDEMPOTENCY_CONFLICT', entityType: 'TRANSACTION', entityId: existing.id, details: { reasonCode: 'IDEMPOTENCY_CONTENT_MISMATCH' } }, 'record');
          error.auditRecorded = true;
          throw error;
        }
        await recordSafely(auditRepository, { actorUserId: merchantId, targetUserId: merchantId, action: 'TRANSACTION_IDEMPOTENCY_REPLAY', entityType: 'TRANSACTION', entityId: existing.id, details: { reasonCode: 'IDEMPOTENCY_REPLAY' } }, 'record');
        return { created: false, operation: toOperationResponse(existing) };
      }
      let created;
      const operationalDataFingerprint = crypto.createHash('sha256').update(JSON.stringify(input.operationalData)).digest();
      const useAtomicPersistence = typeof transactionRepository.createWithEvent === 'function';
      try {
        created = useAtomicPersistence
          ? await transactionRepository.createWithEvent({
            merchantId,
            ...input,
            operationalDataFingerprint,
            event: { eventType: 'RECEIVED', toStatus: 'PENDING', reasonCode: 'idempotent_intake' },
            audit: { actorUserId: merchantId, targetUserId: merchantId, action: 'TRANSACTION_RECEIVED', entityType: 'TRANSACTION' }
          })
          : await transactionRepository.create({ merchantId, ...input, operationalDataFingerprint });
      } catch (error) {
        if (error.code !== '23505') throw error;
        const concurrent = await transactionRepository.findByIdempotencyKey(merchantId, input.idempotencyKey);
        if (!concurrent) throw error;
        if (fingerprint(concurrent) !== fingerprint(input)) {
          const conflict = createConflictError();
          await recordSafely(auditRepository, { actorUserId: merchantId, targetUserId: merchantId, action: 'TRANSACTION_IDEMPOTENCY_CONFLICT', entityType: 'TRANSACTION', entityId: concurrent.id, details: { reasonCode: 'IDEMPOTENCY_CONTENT_MISMATCH' } }, 'record');
          conflict.auditRecorded = true;
          throw conflict;
        }
        await recordSafely(auditRepository, { actorUserId: merchantId, targetUserId: merchantId, action: 'TRANSACTION_IDEMPOTENCY_REPLAY', entityType: 'TRANSACTION', entityId: concurrent.id, details: { reasonCode: 'IDEMPOTENCY_REPLAY' } }, 'record');
        return { created: false, operation: toOperationResponse(concurrent) };
      }
      if (!useAtomicPersistence) {
        await recordSafely(auditRepository, { actorUserId: merchantId, targetUserId: merchantId, action: 'TRANSACTION_RECEIVED', entityType: 'TRANSACTION', entityId: created.id }, 'record');
        await recordSafely(historyRepository, { operationId: created.id, eventType: 'RECEIVED', toStatus: created.status || 'PENDING', reasonCode: 'idempotent_intake' }, 'recordEvent');
      }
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
