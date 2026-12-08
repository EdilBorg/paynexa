const { Pool } = require('pg');
const { createRedisDeviceTaskQueue } = require('../services/redisDeviceTaskQueue');
const { createInMemoryDeviceTaskQueue } = require('../services/inMemoryDeviceTaskQueue');
const { createDeviceTaskService } = require('../services/deviceTaskService');
const deviceRepositoryFactory = require('../repositories/deviceRepository');
const transactionRepositoryFactory = require('../repositories/transactionRepository');
const integrationOperationRepositoryFactory = require('../repositories/integrationOperationRepository');
const auditRepositoryFactory = require('../repositories/auditRepository');
const { nodeEnv, databaseUrl } = require('../config/env');
const { verifyDatabaseSchema, verifyProductionPersistence } = require('../db/readiness');
const { calculateCleanupRetryDelayMs } = require('../services/operationFinalizer');

const CLEANUP_INTERVAL_MS = 30000;

function startCleanupWorker({
  pool = new Pool({ connectionString: databaseUrl, max: 5 }),
  queue = process.env.NODE_ENV === 'production' && process.env.REDIS_URL
    ? createRedisDeviceTaskQueue()
    : createInMemoryDeviceTaskQueue(),
  integrationOperationRepository = integrationOperationRepositoryFactory(pool),
  deviceRepository = deviceRepositoryFactory(pool),
  transactionRepository = transactionRepositoryFactory(pool),
  auditRepository = auditRepositoryFactory(pool),
  intervalMs = CLEANUP_INTERVAL_MS,
} = {}) {
  let running = true;
  const inFlight = new Set();

  const deviceTaskService = createDeviceTaskService({
    queue,
    deviceRepository,
    transactionRepository,
    integrationOperationRepository,
    auditRepository,
  });

  const reconcile = async () => {
    if (!running) return;
    const current = (async () => {
      try {
        const result = await pool.query(
          `SELECT * FROM integration_operation_cleanup
           WHERE status IN ('PENDING', 'IN_PROGRESS')
             AND next_attempt_at <= now()
           ORDER BY next_attempt_at ASC
           LIMIT 50`
        );

        for (const cleanup of result.rows) {
          if (!running) break;
          const cleanupId = cleanup.id;
          const operationId = cleanup.operation_id;
          const ownerId = cleanup.owner_id;
          const attempts = cleanup.attempts;
          const maxAttempts = cleanup.max_attempts;

          await pool.query(
            `UPDATE integration_operation_cleanup
             SET status = 'IN_PROGRESS', attempts = attempts + 1
             WHERE id = $1`,
            [cleanupId]
          );

          try {
            if (typeof deviceTaskService.cleanupOperationQueue === 'function') {
              await deviceTaskService.cleanupOperationQueue(operationId, ownerId);
            }

            await pool.query(
              `UPDATE integration_operation_cleanup
               SET status = 'COMPLETED', completed_at = now(), last_error = NULL
               WHERE id = $1`,
              [cleanupId]
            );
          } catch (error) {
            const nextAttempt = attempts + 1;
            const retryDelayMs = calculateCleanupRetryDelayMs(nextAttempt);
            const nextAttemptAt = new Date(Date.now() + retryDelayMs);
            const errorMessage = String(error?.message || 'CLEANUP_FAILED').slice(0, 200);

            if (nextAttempt >= maxAttempts) {
              await pool.query(
                `UPDATE integration_operation_cleanup
                 SET status = 'FAILED', last_error = $2, next_attempt_at = $3
                 WHERE id = $1`,
                [cleanupId, errorMessage, nextAttemptAt]
              );
            } else {
              await pool.query(
                `UPDATE integration_operation_cleanup
                 SET status = 'PENDING', last_error = $2, next_attempt_at = $3
                 WHERE id = $1`,
                [cleanupId, errorMessage, nextAttemptAt]
              );
            }
          }
        }
      } catch (error) {
        console.error('Erro na reconciliação de limpeza:', error.message);
      }
    })();
    inFlight.add(current);
    try { await current; } finally { inFlight.delete(current); }
  };

  const timer = setInterval(() => {
    reconcile().catch((error) => {
      console.error('Erro no worker de limpeza:', error.message);
    });
  }, intervalMs);

  return {
    ready: reconcile(),
    reconcileOnce: reconcile,
    stop: async () => {
      running = false;
      clearInterval(timer);
      await Promise.allSettled([...inFlight]);
      await queue.close();
      await pool.end();
    },
  };
}

if (require.main === module) {
  let worker = null;
  const startWorker = async () => {
    if (nodeEnv === 'production') {
      if (!databaseUrl) throw new Error('DATABASE_URL é obrigatória em produção.');
      if (!process.env.REDIS_URL) throw new Error('REDIS_URL é obrigatória em produção.');
      const verifyPool = new Pool({ connectionString: databaseUrl, max: 2 });
      const runtimeQueue = process.env.REDIS_URL ? createRedisDeviceTaskQueue() : createInMemoryDeviceTaskQueue();
      await verifyProductionPersistence({
        nodeEnv,
        databaseUrl,
        redisUrl: process.env.REDIS_URL,
        pool: verifyPool,
        redisHealth: () => runtimeQueue.health(),
      });
      await verifyPool.end();
    } else if (databaseUrl) {
      await verifyDatabaseSchema(new Pool({ connectionString: databaseUrl, max: 2 }));
    }

    worker = startCleanupWorker();
    await worker.ready;
  };

  startWorker().catch(async (error) => {
    console.error('Cleanup worker indisponível:', error.message);
    process.exitCode = 1;
  });

  const shutdown = () => Promise.resolve(worker ? worker.stop() : Promise.resolve())
    .catch(() => undefined)
    .finally(() => process.exit(0));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = { startCleanupWorker };