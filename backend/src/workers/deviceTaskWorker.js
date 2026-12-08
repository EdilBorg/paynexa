const { createRedisDeviceTaskQueue } = require('../services/redisDeviceTaskQueue');
const { redisTaskRecoveryIntervalMs = 5000 } = require('../config/redis');

function startDeviceTaskWorker({
  queue = createRedisDeviceTaskQueue(),
  deviceTaskService = null,
  integrationOperationService = null,
  intervalMs = redisTaskRecoveryIntervalMs
} = {}) {
  let running = true;
  const inFlight = new Set();

  const recover = async () => {
    if (!running) return;
    const current = (async () => {
      const recovered = await queue.recoverExpired();
      if (Array.isArray(recovered) && deviceTaskService?.syncRecoveredTask) {
        for (const item of recovered) {
          await deviceTaskService.syncRecoveredTask(item);
        }
      }
      if (integrationOperationService?.reconcileOutbox) {
        await integrationOperationService.reconcileOutbox();
      }
    })();
    inFlight.add(current);
    try { await current; } finally { inFlight.delete(current); }
  };

  const timer = setInterval(() => {
    recover().catch((error) => {
      console.error('Erro na recuperação do worker:', error.message);
    });
  }, intervalMs);
  const ready = recover();

  return {
    ready,
    recoverOnce: recover,
    stop: async () => {
      running = false;
      clearInterval(timer);
      await Promise.allSettled([...inFlight]);
      await queue.close();
    }
  };
}

if (require.main === module) {
  const pool = require('../db/pool');
  const { nodeEnv, databaseUrl } = require('../config/env');
  const { verifyDatabaseSchema, verifyProductionPersistence } = require('../db/readiness');
  const userRepository = require('../repositories/userRepository')(pool);
  const transactionRepository = require('../repositories/transactionRepository')(pool);
  const integrationOperationRepository = require('../repositories/integrationOperationRepository')(pool);
  const auditRepository = require('../repositories/auditRepository')(pool);
  const deviceRepository = require('../repositories/deviceRepository')(pool);
  const { createDeviceTaskService } = require('../services/deviceTaskService');
  const { createIntegrationOperationService } = require('../services/integrationOperationService');

  const queue = createRedisDeviceTaskQueue();
  const deviceTaskService = createDeviceTaskService({
    queue,
    deviceRepository,
    transactionRepository,
    integrationOperationRepository,
    auditRepository
  });
  const integrationOperationService = createIntegrationOperationService({
    integrationOperationRepository,
    deviceRepository,
    deviceTaskService,
    userRepository
  });

  let worker = null;
  const startWorker = async () => {
    if (nodeEnv === 'production') {
      await verifyProductionPersistence({
        nodeEnv,
        databaseUrl,
        redisUrl: process.env.REDIS_URL,
        pool,
        redisHealth: () => queue.health()
      });
    } else if (databaseUrl) {
      await verifyDatabaseSchema(pool);
      await queue.health();
    }

    worker = startDeviceTaskWorker({
      queue,
      deviceTaskService,
      integrationOperationService
    });
    await worker.ready;
  };

  startWorker().catch(async (error) => {
    console.error('Device task worker indisponível:', error.message);
    await queue.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exitCode = 1;
  });

  const shutdown = () => Promise.resolve(worker ? worker.stop() : queue.close())
    .catch(() => undefined)
    .finally(() => pool.end().catch(() => undefined).finally(() => process.exit(0)));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = { startDeviceTaskWorker };
