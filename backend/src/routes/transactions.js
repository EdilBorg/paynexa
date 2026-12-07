const express = require('express');
const { authenticate, requireActive } = require('../middleware/auth');
const { csrfProtection } = require('../middleware/csrf');
const createController = require('../controllers/transactionController');

module.exports = function transactionRoutes(dependencies) {
  const router = express.Router();
  const controller = createController(dependencies);
  router.use(authenticate(dependencies.userRepository), requireActive);
  router.get('/', controller.list);
  router.post('/', csrfProtection, controller.create);
  router.patch('/:id', csrfProtection, controller.update);
  return router;
};
