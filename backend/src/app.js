const express = require('express');
const path = require('node:path');
const userRepositoryFactory = require('./repositories/userRepository');
const transactionRepositoryFactory = require('./repositories/transactionRepository');
const integrationOperationRepositoryFactory = require('./repositories/integrationOperationRepository');
const auditRepositoryFactory = require('./repositories/auditRepository');
const operationHistoryRepositoryFactory = require('./repositories/operationHistoryRepository');
const deviceRepositoryFactory = require('./repositories/deviceRepository');
const { createInMemoryDeviceTaskQueue } = require('./services/inMemoryDeviceTaskQueue');
const { createRedisDeviceTaskQueue } = require('./services/redisDeviceTaskQueue');
const redisConfig = require('./config/redis');
const { createDeviceService } = require('./services/deviceService');
const { createDeviceTaskService } = require('./services/deviceTaskService');
const { createOperationQueries } = require('./queries/operationQueries');
const { createOperationService: operationServiceFactory } = require('./services/operationService');
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const transactionRoutes = require('./routes/transactions');
const integrationOperationRoutes = require('./routes/integrationOperations');
const dashboardRoutes = require('./routes/dashboard');
const deviceRoutes = require('./routes/devices');
const deviceTaskRoutes = require('./routes/deviceTasks');
const errorHandler = require('./middleware/errors');
const { originProtection } = require('./middleware/csrf');

function createApp(overrides = {}) {
  const dependencies = {
    userRepository: overrides.userRepository || userRepositoryFactory(),
    transactionRepository: overrides.transactionRepository || transactionRepositoryFactory(),
    integrationOperationRepository: overrides.integrationOperationRepository || integrationOperationRepositoryFactory(),
    auditRepository: overrides.auditRepository || auditRepositoryFactory(),
    historyRepository: overrides.historyRepository || operationHistoryRepositoryFactory(),
    deviceRepository: overrides.deviceRepository || deviceRepositoryFactory(),
    apiRateLimitOptions: overrides.apiRateLimitOptions
  };
  dependencies.deviceTaskQueue = overrides.deviceTaskQueue || (process.env.NODE_ENV === 'production'
    ? (redisConfig.redisUrl ? createRedisDeviceTaskQueue() : null)
    : createInMemoryDeviceTaskQueue());
  dependencies.deviceService = overrides.deviceService || createDeviceService(dependencies);
  dependencies.deviceTaskService = overrides.deviceTaskService || createDeviceTaskService(dependencies);
  dependencies.operationService = overrides.operationService || operationServiceFactory(dependencies);
  const { createIntegrationOperationService } = require('./services/integrationOperationService');
  dependencies.integrationOperationService = overrides.integrationOperationService || createIntegrationOperationService(dependencies);
  dependencies.operationQueries = overrides.operationQueries || createOperationQueries(dependencies);
  const app = express();

  app.use(express.json({ limit: '10kb' }));
  app.use(express.urlencoded({ extended: false, limit: '10kb' }));
  app.use(express.static(path.resolve(__dirname, '../../frontend/public')));
  app.use('/api', originProtection);

  app.get('/health', async (_request, response) => {
    try {
      if (process.env.NODE_ENV === 'production' && !dependencies.deviceTaskQueue?.health) return response.status(503).json({ status: 'degraded', redis: 'unavailable' });
      if (dependencies.deviceTaskQueue?.health && !(await dependencies.deviceTaskQueue.health())) return response.status(503).json({ status: 'degraded', redis: 'unavailable' });
      return response.status(200).json({ status: 'ok' });
    } catch { return response.status(503).json({ status: 'degraded', redis: 'unavailable' }); }
  });
  app.use('/api/auth', authRoutes(dependencies));
  app.use('/api/users', userRoutes(dependencies));
  app.use('/api/dashboard', dashboardRoutes(dependencies));
  app.use('/api/devices', deviceRoutes(dependencies));
  app.use('/api/device/tasks', deviceTaskRoutes(dependencies));
  app.use('/api/transactions', transactionRoutes(dependencies));
  app.use('/api/integrations/operations', integrationOperationRoutes(dependencies));
  app.use(errorHandler);

  return app;
}

module.exports = createApp();
module.exports.createApp = createApp;
