const express = require('express');
const { authenticate, requireActive } = require('../middleware/auth');
const { csrfProtection } = require('../middleware/csrf');
const createController = require('../controllers/deviceController');

module.exports = function deviceRoutes(dependencies) {
  const router = express.Router(); const controller = createController(dependencies);
  router.use(authenticate(dependencies.userRepository), requireActive);
  router.get('/', controller.list);
  router.post('/', csrfProtection, controller.provision);
  router.get('/:deviceId', controller.get);
  router.patch('/:deviceId', csrfProtection, controller.update);
  router.post('/:deviceId/revoke', csrfProtection, controller.revoke);
  return router;
};
