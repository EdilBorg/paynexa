function controller({ deviceService }) {
  return {
    async provision(request, response, next) { try { return response.status(201).json(await deviceService.provision(request.user, request.body)); } catch (error) { return next(error); } },
    async list(request, response, next) { try { return response.json({ devices: await deviceService.list(request.user) }); } catch (error) { return next(error); } },
    async get(request, response, next) { try { return response.json({ device: await deviceService.get(request.user, request.params.deviceId) }); } catch (error) { return next(error); } },
    async update(request, response, next) { try { return response.json({ device: await deviceService.update(request.user, request.params.deviceId, request.body) }); } catch (error) { return next(error); } },
    async revoke(request, response, next) { try { return response.json({ device: await deviceService.revoke(request.user, request.params.deviceId) }); } catch (error) { return next(error); } }
  };
}

module.exports = controller;
