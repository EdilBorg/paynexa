const express = require('express');
const { authenticate, requireAdmin } = require('../middleware/auth');
const { csrfProtection } = require('../middleware/csrf');
const createController = require('../controllers/userController');

module.exports = function userRoutes(dependencies) {
  const router = express.Router();
  const controller = createController(dependencies);
  router.get('/me/settings', authenticate(dependencies.userRepository), controller.getOwnSettings);
  router.patch('/me/settings', authenticate(dependencies.userRepository), csrfProtection, controller.updateOwnSettings);
  router.delete('/me/settings', authenticate(dependencies.userRepository), csrfProtection, controller.deleteOwnEmolaNumber);
  router.get('/me/api-key', authenticate(dependencies.userRepository), controller.getOwnApiKey);
  router.post('/me/api-key', authenticate(dependencies.userRepository), csrfProtection, controller.createOwnApiKey);
  router.delete('/me/api-key', authenticate(dependencies.userRepository), csrfProtection, controller.revokeOwnApiKey);
  router.patch('/me', authenticate(dependencies.userRepository), csrfProtection, controller.updateOwnProfile);
  router.get('/', authenticate(dependencies.userRepository), requireAdmin, controller.list);
  router.patch('/:id/status', authenticate(dependencies.userRepository), requireAdmin, csrfProtection, controller.updateStatus);
  return router;
};
