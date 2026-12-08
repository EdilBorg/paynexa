const { assertTransition } = require('../domain/transactionStates');

function controller({ transactionRepository, auditRepository, historyRepository = null, operationService }) {
  async function recordRejection(request, error) {
    if (!request.user || error.auditRecorded || !Number.isInteger(error.statusCode) || error.statusCode < 400 || error.statusCode >= 500) return;
    try {
      await auditRepository.record({ actorUserId: request.user.id, targetUserId: request.user.id, action: 'TRANSACTION_REJECTED', entityType: 'TRANSACTION', details: { reasonCode: error.statusCode === 409 ? 'IDEMPOTENCY_CONFLICT' : 'VALIDATION_OR_AUTHORIZATION_FAILED' } });
    } catch { /* A rejeição não deve expor nem substituir o erro original. */ }
  }

  return {
    async list(request, response, next) {
      try {
        return response.json({ transactions: await transactionRepository.listForUser(request.user) });
      } catch (error) {
        return next(error);
      }
    },
    async create(request, response, next) {
      try {
        const result = await operationService.receive({
          merchantId: request.user.id,
          idempotencyKey: request.get('idempotency-key'),
          operation: request.body
        });
        return response.status(result.created ? 201 : 200).json({ transaction: result.operation });
      } catch (error) {
        if (!error.code && !error.statusCode) {
          error.statusCode = 400;
          error.message = error.message || 'Dados de operação inválidos.';
        }
        await recordRejection(request, error);
        return next(error);
      }
    },
    async update(request, response, next) {
      try {
        const { status } = request.body || {};
        const current = await transactionRepository.findForUser(request.params.id, request.user);
        if (!current) return response.status(404).json({ error: 'Operação não encontrada.' });
        assertTransition(current.status, status);
        const event = { eventType: 'STATUS_CHANGED', fromStatus: current.status, toStatus: status, reasonCode: 'manual_transition' };
        const audit = { actorUserId: request.user.id, targetUserId: current.merchant_id || request.user.id, action: `TRANSACTION_STATUS_${status}`, entityType: 'TRANSACTION', entityId: current.id, details: { from: current.status, to: status } };
        const transaction = typeof transactionRepository.updateStatusWithEvent === 'function'
          ? await transactionRepository.updateStatusWithEvent(request.params.id, request.user, { status }, current.status, { event, audit })
          : await (async () => {
            const updated = await transactionRepository.updateForUser(request.params.id, request.user, { status }, current.status);
            if (!updated) return null;
            if (typeof historyRepository?.recordEvent === 'function') {
              await historyRepository.recordEvent({ operationId: updated.id, ...event });
            }
            await auditRepository.record(audit);
            return updated;
          })();
        if (!transaction) return response.status(404).json({ error: 'Operação não encontrada.' });
        return response.json({ transaction });
      } catch (error) {
        return next(error);
      }
    }
  };
}

module.exports = controller;
