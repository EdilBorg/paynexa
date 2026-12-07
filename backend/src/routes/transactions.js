const express = require('express');
const { authenticate, requireActive } = require('../middleware/auth');
const createController = require('../controllers/transactionController');

module.exports = function transactionRoutes(dependencies) {
  const router = express.Router();
  const controller = createController(dependencies);
  router.use(authenticate(dependencies.userRepository), requireActive);
  router.get('/', controller.list);
  router.post('/', controller.create);
  router.patch('/:id', controller.update);
  return router;
};
