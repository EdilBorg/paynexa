const express = require('express');
const { authenticate } = require('../middleware/auth');
const { loginRateLimit } = require('../middleware/rateLimit');
const { csrfProtection } = require('../middleware/csrf');
const { createCsrfToken } = require('../security/csrf');
const createController = require('../controllers/authController');

module.exports = function authRoutes(dependencies) {
  const router = express.Router();
  const controller = createController(dependencies);
  router.post('/register', controller.register);
  router.post('/login', loginRateLimit(), controller.login);
  router.post('/logout', authenticate(dependencies.userRepository), csrfProtection, controller.logout);
  router.get('/me', authenticate(dependencies.userRepository), controller.me);
  router.get('/csrf', authenticate(dependencies.userRepository), (request, response) => {
    return response.json({ csrfToken: createCsrfToken(request.sessionToken) });
  });
  return router;
};
