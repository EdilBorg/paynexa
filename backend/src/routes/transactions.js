const express = require('express');
const { authenticate, requireActiveWithAudit } = require('../middleware/auth');
const { csrfProtectionWithAudit } = require('../middleware/csrf');
const { apiKeyAuth } = require('../middleware/apiKeyAuth');
const { apiRateLimit } = require('../middleware/apiRateLimit');
const createController = require('../controllers/transactionController');

module.exports = function transactionRoutes(dependencies) {
  const router = express.Router();
  const controller = createController(dependencies);
  const queryController = require('../controllers/operationQueryController')(dependencies);
  router.post('/', apiKeyAuth(dependencies.userRepository), requireActiveWithAudit(dependencies.auditRepository), apiRateLimit(dependencies.apiRateLimitOptions), controller.create);
  router.use(authenticate(dependencies.userRepository), requireActiveWithAudit(dependencies.auditRepository));
  router.get('/history', queryController.history);
  router.get('/:id/operational-data', queryController.operationalData);
  router.delete('/:id/operational-data', csrfProtectionWithAudit(dependencies.auditRepository), queryController.deleteOperationalData);
  router.get('/:id', queryController.details);
  router.get('/', controller.list);
  router.post('/', csrfProtectionWithAudit(dependencies.auditRepository), controller.create);
  router.patch('/:id', csrfProtectionWithAudit(dependencies.auditRepository), controller.update);
  return router;
};
