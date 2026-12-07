const express = require('express');
const { authenticate, requireActive, requireAdmin } = require('../middleware/auth');
const createController = require('../controllers/operationQueryController');

module.exports = function dashboardRoutes(dependencies) {
  const router = express.Router();
  const controller = createController(dependencies);
  router.get('/admin', authenticate(dependencies.userRepository), requireAdmin, controller.dashboard);
  router.get('/operations', authenticate(dependencies.userRepository), requireActive, controller.dashboard);
  return router;
};
