const { validateTransaction } = require('../security/validation');
const { assertTransition } = require('../domain/transactionStates');

function controller({ transactionRepository, auditRepository }) {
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
        const values = validateTransaction(request.body);
        const transaction = await transactionRepository.create({ merchantId: request.user.id, ...values });
        await auditRepository.record({ actorUserId: request.user.id, targetUserId: request.user.id, action: 'TRANSACTION_CREATED', entityType: 'TRANSACTION', entityId: transaction.id });
        return response.status(201).json({ transaction });
      } catch (error) {
        if (!error.code) {
          error.statusCode = 400;
          error.message = error.message || 'Dados de operação inválidos.';
        }
        return next(error);
      }
    },
    async update(request, response, next) {
      try {
        const { status } = request.body || {};
        const current = await transactionRepository.findForUser(request.params.id, request.user);
        if (!current) return response.status(404).json({ error: 'Operação não encontrada.' });
        assertTransition(current.status, status);
        const transaction = await transactionRepository.updateForUser(request.params.id, request.user, { status }, current.status);
        if (!transaction) return response.status(404).json({ error: 'Operação não encontrada.' });
        await auditRepository.record({ actorUserId: request.user.id, targetUserId: request.user.id, action: `TRANSACTION_STATUS_${status}`, entityType: 'TRANSACTION', entityId: transaction.id, details: { from: current.status, to: status } });
        return response.json({ transaction });
      } catch (error) {
        return next(error);
      }
    }
  };
}

module.exports = controller;
