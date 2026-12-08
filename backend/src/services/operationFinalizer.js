const { STAGE_STATES, DELIVERY_STATES } = require('../domain/integrationOperationContracts');
const { operationError } = require('../domain/integrationOperationContracts');

const CLEANUP_RETRY_BASE_MS = 5000;
const CLEANUP_RETRY_MAX_MS = 60000;
const CLEANUP_MAX_ATTEMPTS = 10;

function calculateCleanupRetryDelayMs(attempts = 0) {
  const exponent = Number.isFinite(Number(attempts)) ? Math.max(0, Math.min(Math.trunc(Number(attempts)), 4)) : 0;
  return Math.min(CLEANUP_RETRY_BASE_MS * (2 ** exponent), CLEANUP_RETRY_MAX_MS);
}

function createOperationFinalizer({ integrationOperationRepository, deviceTaskService, pool }) {
  async function createCleanupIntention(client, operationId, ownerId) {
    await client.query(
      `INSERT INTO integration_operation_cleanup (operation_id, owner_id, status, attempts, max_attempts, next_attempt_at)
       VALUES ($1, $2, 'PENDING', 0, $3, now())
       ON CONFLICT (operation_id, owner_id) DO NOTHING`,
      [operationId, ownerId, CLEANUP_MAX_ATTEMPTS]
    );
  }

  async function finalizeOperation(client, operation, reasonCode, finalStatus) {
    const { id: operationId, owner_id: ownerId, status: currentStatus } = operation;

    if (['COMPLETED', 'FAILED'].includes(currentStatus)) {
      await ensureCleanupCompleted(client, operationId, ownerId);
      return { alreadyTerminal: true, operation };
    }

    if (finalStatus === STAGE_STATES.COMPLETED && currentStatus !== STAGE_STATES.WAITING_DELIVERY) {
      throw operationError(`Operação deve estar em WAITING_DELIVERY para ser concluída. Estado atual: ${currentStatus}`, 409);
    }

    const completedAt = finalStatus === STAGE_STATES.COMPLETED ? new Date() : null;

    const updatedOperation = (await client.query(
      `UPDATE integration_operations
       SET status = $1,
           completed_at = COALESCE(completed_at, $2)
       WHERE id = $3 AND owner_id = $4
       RETURNING *`,
      [finalStatus, completedAt, operationId, ownerId]
    )).rows[0];

    if (!updatedOperation) {
      throw operationError('Operação não encontrada ou estado alterado.', 409);
    }

    await client.query(
      `INSERT INTO integration_operation_events (operation_id, stage, event_type, from_status, to_status, reason_code)
       VALUES ($1, 'OPERATION', $2, $3, $4, $5)`,
      [operationId, finalStatus === STAGE_STATES.COMPLETED ? 'OPERATION_COMPLETED' : 'OPERATION_FAILED', currentStatus, finalStatus, reasonCode]
    );

    await client.query(
      `UPDATE integration_operations
       SET operational_data = NULL,
           operational_data_encrypted = NULL,
           operational_data_fingerprint = NULL,
           delivery_phone = NULL,
           operational_data_deleted_at = now()
       WHERE id = $1 AND owner_id = $2
         AND (operational_data IS NOT NULL OR operational_data_encrypted IS NOT NULL OR delivery_phone IS NOT NULL)`,
      [operationId, ownerId]
    );

    await client.query(
      `UPDATE integration_delivery_outbox
       SET payload = NULL,
           status = CASE WHEN status = 'PENDING' THEN 'CANCELLED' ELSE status END
       WHERE operation_id = $1 AND owner_id = $2`,
      [operationId, ownerId]
    );

    await createCleanupIntention(client, operationId, ownerId);

    return { alreadyTerminal: false, operation: updatedOperation };
  }

  async function ensureCleanupCompleted(client, operationId, ownerId) {
    const cleanupResult = await client.query(
      `SELECT * FROM integration_operation_cleanup WHERE operation_id = $1 AND owner_id = $2`,
      [operationId, ownerId]
    );
    const cleanup = cleanupResult.rows[0];
    if (cleanup && cleanup.status !== 'COMPLETED') {
      await processCleanup(client, cleanup);
    }
  }

  async function processCleanup(client, cleanup) {
    const { id: cleanupId, operation_id: operationId, owner_id: ownerId, attempts, max_attempts } = cleanup;

    await client.query(
      `UPDATE integration_operation_cleanup
       SET status = 'IN_PROGRESS', attempts = attempts + 1
       WHERE id = $1`,
      [cleanupId]
    );

    try {
      if (deviceTaskService && typeof deviceTaskService.cleanupOperationQueue === 'function') {
        await deviceTaskService.cleanupOperationQueue(operationId, ownerId);
      }

      await client.query(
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

      if (nextAttempt >= max_attempts) {
        await client.query(
          `UPDATE integration_operation_cleanup
           SET status = 'FAILED', last_error = $2, next_attempt_at = $3
           WHERE id = $1`,
          [cleanupId, errorMessage, nextAttemptAt]
        );
      } else {
        await client.query(
          `UPDATE integration_operation_cleanup
           SET status = 'PENDING', last_error = $2, next_attempt_at = $3
           WHERE id = $1`,
          [cleanupId, errorMessage, nextAttemptAt]
        );
      }
      throw error;
    }
  }

  async function reconcileCleanup({ limit = 50 } = {}) {
    if (!deviceTaskService) return { processed: 0, completed: 0, failed: 0 };

    const result = await pool.query(
      `SELECT * FROM integration_operation_cleanup
       WHERE status IN ('PENDING', 'IN_PROGRESS')
         AND next_attempt_at <= now()
       ORDER BY next_attempt_at ASC
       LIMIT $1`,
      [limit]
    );

    let completed = 0;
    let failed = 0;

    for (const cleanup of result.rows) {
      try {
        await processCleanup(pool, cleanup);
        completed++;
      } catch (error) {
        failed++;
      }
    }

    return { processed: result.rows.length, completed, failed };
  }

  return {
    finalizeOperation,
    reconcileCleanup,
    processCleanup,
  };
}

module.exports = { createOperationFinalizer, calculateCleanupRetryDelayMs };