function controller({ integrationOperationService }) {
  function run(action) { return async (request, response, next) => { try { return response.json(await action(request)); } catch (error) { return next(error); } }; }
  return {
    stage1: run((request) => integrationOperationService.stage1({ user: request.user, apiKeyId: request.apiKeyId, idempotencyKey: request.get('idempotency-key'), body: request.body })),
    stage2: run((request) => integrationOperationService.stage2({ user: request.user, operationId: request.params.operationId, idempotencyKey: request.get('idempotency-key'), body: request.body })),
    stage3: run((request) => integrationOperationService.stage3({ user: request.user, operationId: request.params.operationId, idempotencyKey: request.get('idempotency-key'), body: request.body })),
    status: run((request) => integrationOperationService.status(request.user, request.params.operationId)),
    list: run(async (request) => ({ operations: await integrationOperationService.list(request.user, request.query) })),
    events: run(async (request) => ({ events: await integrationOperationService.events(request.user, request.params.operationId) })),
    deleteData: run((request) => integrationOperationService.deleteData(request.user, request.params.operationId))
  };
}

module.exports = controller;
