const express = require('express');
const { authenticate } = require('../middleware/auth');
const { loginRateLimit } = require('../middleware/rateLimit');
const createController = require('../controllers/authController');

module.exports = function authRoutes(dependencies) {
  const router = express.Router();
  const controller = createController(dependencies);
  router.post('/register', controller.register);
  router.post('/login', loginRateLimit(), controller.login);
  router.post('/logout', authenticate(dependencies.userRepository), controller.logout);
  router.get('/me', authenticate(dependencies.userRepository), controller.me);
  return router;
};
