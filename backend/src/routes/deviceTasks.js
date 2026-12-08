const express = require('express');
const { deviceAuthenticate } = require('../middleware/deviceAuth');
const createController = require('../controllers/deviceTaskController');

module.exports = function deviceTaskRoutes(dependencies) {
  const router = express.Router(); const controller = createController(dependencies);
  router.use(deviceAuthenticate(dependencies.deviceRepository));
  router.get('/next', controller.next);
  router.post('/:taskId/received', controller.received);
  router.post('/:taskId/completed', controller.completed);
  router.post('/:taskId/failed', controller.failed);
  router.post('/:taskId/renew', controller.renew);
  return router;
};
