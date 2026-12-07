function controller({ operationQueries, integrationOperationService }) {
  return {
    async history(request, response, next) {
      try {
        const result = await operationQueries.searchOperations(request.user, request.query);
        return response.json({ transactions: result.rows, pagination: result.pagination, total: result.total });
      } catch (error) { return next(error); }
    },
    async details(request, response, next) {
      try { return response.json(await operationQueries.getOperationDetails(request.user, request.params.id)); }
      catch (error) { return next(error); }
    },
    async operationalData(request, response, next) {
      try { return response.json(await operationQueries.getOperationalData(request.user, request.params.id)); }
      catch (error) { return next(error); }
    },
    async deleteOperationalData(request, response, next) {
      try { return response.json(await operationQueries.deleteOperationalData(request.user, request.params.id)); }
      catch (error) { return next(error); }
    },
    async dashboard(request, response, next) {
      try { return response.json({ summary: await operationQueries.dashboard(request.user, request.query), scope: request.user.role === 'ADMIN' ? 'global' : 'account' }); }
      catch (error) { return next(error); }
    },
    async integrationDashboard(request, response, next) {
      try { return response.json({ ...(await integrationOperationService.dashboard(request.user, request.query)), scope: request.user.role === 'ADMIN' ? 'global' : 'account' }); }
      catch (error) { return next(error); }
    }
  };
}

module.exports = controller;
