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
const CLAIM_LEASE_MS = 5 * 60 * 1000; // 5 minutes lease for claimed cleanup intentions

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
        // Atomic claim with lease: select, lock, and update to IN_PROGRESS with lease in single transaction
        // Using CTE with FOR UPDATE SKIP LOCKED to atomically claim rows
        // Set lease expiration (next_attempt_at) to now + CLAIM_LEASE_MS
        const claimResult = await pool.query(
          `WITH claimed AS (
             SELECT id, operation_id, owner_id, attempts, max_attempts
             FROM integration_operation_cleanup
             WHERE status IN ('PENDING', 'IN_PROGRESS')
               AND next_attempt_at <= now()
             ORDER BY next_attempt_at ASC
             LIMIT 50
             FOR UPDATE SKIP LOCKED
           )
           UPDATE integration_operation_cleanup
           SET status = 'IN_PROGRESS',
               attempts = attempts + 1,
               next_attempt_at = now() + ($1::int * interval '1 millisecond')
           WHERE id IN (SELECT id FROM claimed)
           RETURNING id, operation_id, owner_id, attempts, max_attempts`,
          [CLAIM_LEASE_MS]
        );

        for (const cleanup of claimResult.rows) {
          if (!running) break;
          const cleanupId = cleanup.id;
          const operationId = cleanup.operation_id;
          const ownerId = cleanup.owner_id;
          const attempts = cleanup.attempts;
          const maxAttempts = cleanup.max_attempts;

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
      await closeResources({ pool, queue });
    },
  };
}

async function createResources() {
  if (!databaseUrl) throw new Error('DATABASE_URL é obrigatória.');
  const pool = new Pool({ connectionString: databaseUrl, max: 5 });

  try {
    const queue = process.env.NODE_ENV === 'production' && process.env.REDIS_URL
      ? createRedisDeviceTaskQueue()
      : createInMemoryDeviceTaskQueue();

    return { pool, queue };
  } catch (error) {
    // Clean up pool if queue creation fails
    await pool.end().catch(() => { });
    throw error;
  }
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
  if (queue) {
    try { await queue.close(); } catch (e) { errors.push(e); }
  }
  if (pool) {
    try { await pool.end(); } catch (e) { errors.push(e); }
  }
  if (errors.length) throw errors[0];
}

if (require.main === module) {
  let worker = null;
  let pool = null;
  let queue = null;
  let shuttingDown = false;

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Sinal ${signal} recebido. Encerrando cleanup worker...`);
    try {
      if (worker) {
        await worker.stop();
      } else if (pool && queue) {
        await closeResources({ pool, queue });
      }
    } catch (e) {
      console.error('Erro durante encerramento:', e.message);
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

module.exports = {
  startCleanupWorker,
  createResources,
  verifyAndPrepare,
  closeResources,
};