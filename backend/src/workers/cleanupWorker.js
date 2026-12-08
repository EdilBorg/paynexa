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
  pool,
  queue,
  integrationOperationRepository = null,
  deviceRepository = null,
  transactionRepository = null,
  auditRepository = null,
  intervalMs = CLEANUP_INTERVAL_MS,
} = {}) {
  if (!pool) throw new Error('Pool PostgreSQL é obrigatório para o cleanup worker.');
  if (!queue) throw new Error('Fila de tarefas é obrigatória para o cleanup worker.');

  const iopRepo = integrationOperationRepository || integrationOperationRepositoryFactory(pool);
  const devRepo = deviceRepository || deviceRepositoryFactory(pool);
  const txRepo = transactionRepository || transactionRepositoryFactory(pool);
  const auditRepo = auditRepositoryFactory(pool);

  const deviceTaskService = createDeviceTaskService({
    queue,
    deviceRepository: devRepo,
    transactionRepository: txRepo,
    integrationOperationRepository: iopRepo,
    auditRepository: auditRepo,
  });

  let running = true;
  const inFlight = new Set();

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

async function createResources() {
  if (!databaseUrl) throw new Error('DATABASE_URL é obrigatória.');
  const pool = new Pool({ connectionString: databaseUrl, max: 5 });

  const queue = process.env.NODE_ENV === 'production' && process.env.REDIS_URL
    ? createRedisDeviceTaskQueue()
    : createInMemoryDeviceTaskQueue();

  return { pool, queue };
}

async function verifyAndPrepare({ pool, queue }) {
  if (process.env.NODE_ENV === 'production') {
    if (!process.env.REDIS_URL) throw new Error('REDIS_URL é obrigatória em produção.');
    await verifyProductionPersistence({
      nodeEnv: process.env.NODE_ENV,
      databaseUrl: process.env.DATABASE_URL,
      redisUrl: process.env.REDIS_URL,
      pool,
      redisHealth: () => queue.health(),
    });
  } else {
    await verifyDatabaseSchema(pool);
  }

  await queue.health();
}

async function closeResources({ pool, queue }) {
  const errors = [];
  try { await queue.close(); } catch (e) { errors.push(e); }
  try { await pool.end(); } catch (e) { errors.push(e); }
  if (errors.length) throw errors[0];
}

if (require.main === module) {
  let worker = null;
  let pool = null;
  let queue = null;

  const shutdown = async (signal) => {
    console.log(`Sinal ${signal} recebido. Encerrando cleanup worker...`);
    if (worker) {
      await worker.stop();
    } else if (pool && queue) {
      await closeResources({ pool, queue });
    }
    process.exit(0);
  };

  const start = async () => {
    try {
      const resources = await createResources();
      pool = resources.pool;
      queue = resources.queue;

      await verifyAndPrepare({ pool, queue });

      worker = startCleanupWorker({ pool, queue });
      await worker.ready;

      console.log('Cleanup worker iniciado com sucesso.');
    } catch (error) {
      console.error('Falha ao iniciar cleanup worker:', error.message);
      try { await closeResources({ pool, queue }); } catch { }
      process.exitCode = 1;
    }
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  start();
}

async function closeResources({ pool, queue }) {
  const errors = [];
  try { await queue.close(); } catch (e) { }
  try { await pool.end(); } catch (e) { }
}

module.exports = { startCleanupWorker, createResources, verifyAndPrepare, closeResources };