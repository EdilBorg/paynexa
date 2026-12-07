const { validateTransaction } = require('../security/validation');

function controller({ transactionRepository }) {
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
        const allowedStatuses = new Set(['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED']);
        const { status } = request.body || {};
        if (!allowedStatuses.has(status)) return response.status(400).json({ error: 'Estado inválido.' });
        const transaction = await transactionRepository.updateForUser(request.params.id, request.user, { status });
        if (!transaction) return response.status(404).json({ error: 'Operação não encontrada.' });
        return response.json({ transaction });
      } catch (error) {
        return next(error);
      }
    }
  };
}

module.exports = controller;
