const express = require('express');
const { authenticate, requireActive } = require('../middleware/auth');
const { csrfProtection } = require('../middleware/csrf');
const createController = require('../controllers/transactionController');

module.exports = function transactionRoutes(dependencies) {
  const router = express.Router();
  const controller = createController(dependencies);
  const queryController = require('../controllers/operationQueryController')(dependencies);
  router.use(authenticate(dependencies.userRepository), requireActive);
  router.get('/history', queryController.history);
  router.get('/:id', queryController.details);
  router.get('/', controller.list);
  router.post('/', csrfProtection, controller.create);
  router.patch('/:id', csrfProtection, controller.update);
  return router;
};
