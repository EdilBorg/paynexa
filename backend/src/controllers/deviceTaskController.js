function controller({ deviceTaskService }) {
  return {
    async next(request, response, next) { try { return response.json({ task: await deviceTaskService.next(request.device) }); } catch (error) { return next(error); } },
    async received(request, response, next) { try { return response.json({ task: await deviceTaskService.received(request.device, { taskId: request.params.taskId, leaseId: request.body?.leaseId }) }); } catch (error) { return next(error); } },
    async completed(request, response, next) { try { return response.json({ task: await deviceTaskService.completed(request.device, { taskId: request.params.taskId, leaseId: request.body?.leaseId, result: request.body?.result }) }); } catch (error) { return next(error); } },
    async failed(request, response, next) { try { return response.json(await deviceTaskService.failed(request.device, { taskId: request.params.taskId, leaseId: request.body?.leaseId, failureClass: request.body?.failureClass, reasonCode: request.body?.reasonCode })); } catch (error) { return next(error); } },
    async renew(request, response, next) { try { return response.json({ task: await deviceTaskService.renew(request.device, { taskId: request.params.taskId, leaseId: request.body?.leaseId }) }); } catch (error) { return next(error); } }
  };
}

module.exports = controller;
