function createOperationQueries({ transactionRepository, historyRepository }) {
  async function getOwned(user, operationId) {
    return transactionRepository.findForUser(operationId, user);
  }

  return {
    async listOperations(user, filters = {}) {
      return transactionRepository.listForUser(user, filters);
    },
    async getOperation(user, operationId) {
      return getOwned(user, operationId);
    },
    async listHistory(user, operationId) {
      if (!await getOwned(user, operationId)) return [];
      return historyRepository.listForOperation(operationId);
    },
    async listAttempts(user, operationId) {
      if (!await getOwned(user, operationId)) return [];
      return historyRepository.listAttempts(operationId);
    },
    async summarize(user, filters = {}) {
      return transactionRepository.summarizeForUser(user, filters);
    }
  };
}

module.exports = { createOperationQueries };
