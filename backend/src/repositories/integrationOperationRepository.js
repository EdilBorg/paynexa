const pool = require('../db/pool');
const { withTransaction } = require('../db/tx');
const { DELIVERY_TASK_TYPES, DELIVERY_STATES, STAGE_STATES, summarizeDeliveries, operationError } = require('../domain/integrationOperationContracts');

const STATUS_RANK = Object.freeze({
  PENDING: 0,
  QUEUED: 1,
  CLAIMED: 2,
  RECEIVED: 3,
  RETRYING: 4,
  COMPLETED: 5,
  FAILED: 5
});

function taskOrderSql(column = 'task_type') {
  return `CASE ${column}
    WHEN 'OPERATION_STAGE_N_S' THEN 1
    WHEN 'OPERATION_STAGE_O1' THEN 2
    WHEN 'OPERATION_STAGE_O2' THEN 3
    WHEN 'OPERATION_ACCOUNT_PHONE' THEN 4
    ELSE 5
  END`;
}

const OUTBOX_PREDECESSOR_READY_SQL = `AND (
  o.task_type = 'OPERATION_STAGE_N_S'
  OR (
    o.task_type = 'OPERATION_STAGE_O1'
    AND EXISTS (
      SELECT 1
      FROM integration_operation_deliveries d_ns
      WHERE d_ns.operation_id = o.operation_id
        AND d_ns.owner_id = o.owner_id
        AND d_ns.task_type = 'OPERATION_STAGE_N_S'
        AND d_ns.status = 'COMPLETED'
    )
  )
  OR (
    o.task_type = 'OPERATION_STAGE_O2'
    AND EXISTS (
      SELECT 1
      FROM integration_operation_deliveries d_o1
      WHERE d_o1.operation_id = o.operation_id
        AND d_o1.owner_id = o.owner_id
        AND d_o1.task_type = 'OPERATION_STAGE_O1'
        AND d_o1.status = 'COMPLETED'
    )
  )
  OR (
    o.task_type = 'OPERATION_ACCOUNT_PHONE'
    AND EXISTS (
      SELECT 1
      FROM integration_operation_deliveries d_o2
      WHERE d_o2.operation_id = o.operation_id
        AND d_o2.owner_id = o.owner_id
        AND d_o2.task_type = 'OPERATION_STAGE_O2'
        AND d_o2.status = 'COMPLETED'
    )
  )
)`;

function parseDateFilter(value, endOfDay = false) {
  if (value === undefined || value === null || value === '') return null;
  const raw = String(value).trim();
  const date = new Date(`${raw}${raw.length === 10 ? (endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z') : ''}`);
  if (Number.isNaN(date.getTime())) throw operationError('Data de consulta inválida.', 400);
  return date.toISOString();
}

function validateScopeFilters(filters = {}) {
  const status = filters.status ? String(filters.status).trim().toUpperCase() : undefined;
  if (status && !Object.prototype.hasOwnProperty.call(STAGE_STATES, status)) {
    throw operationError('Estado de consulta inválido.', 400);
  }
  const from = parseDateFilter(filters.from, false);
  const to = parseDateFilter(filters.to, true);
  if (from && to && from > to) {
    throw operationError('O período de consulta é inválido.', 400);
  }
  let limit = null;
  if (filters.limit !== undefined && filters.limit !== '') {
    limit = Number(filters.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw operationError('O limite deve estar entre 1 e 200.', 400);
  }
  let offset = null;
  if (filters.offset !== undefined && filters.offset !== '') {
    offset = Number(filters.offset);
    if (!Number.isInteger(offset) || offset < 0) throw operationError('O offset deve ser um inteiro não negativo.', 400);
  }
  return { status, from, to, limit, offset };
}

function repository(database = pool) {
  function runTransaction(work) {
    return withTransaction(database, work);
  }

  async function findRequest(client, ownerId, stage, idempotencyKey) {
    const result = await client.query(
      `SELECT r.operation_id, r.payload_fingerprint, o.*
       FROM integration_operation_requests r JOIN integration_operations o ON o.id = r.operation_id
       WHERE r.owner_id = $1 AND r.stage = $2 AND r.idempotency_key = $3`,
      [ownerId, stage, idempotencyKey]
    );
    return result.rows[0] || null;
  }

  async function insertDeliveryAndOutbox(client, { operationId, ownerId, deviceId, taskType }) {
    const taskId = `${operationId}:${taskType}`;
    const delivery = (await client.query(
      `INSERT INTO integration_operation_deliveries (operation_id, owner_id, device_id, task_id, task_type, status, attempt_count)
       VALUES ($1, $2, $3, $4, $5, 'PENDING', 0)
       RETURNING *`,
      [operationId, ownerId, deviceId, taskId, taskType]
    )).rows[0];
    const outbox = (await client.query(
      `INSERT INTO integration_delivery_outbox (operation_id, delivery_id, owner_id, device_id, task_id, task_type, status, payload)
       VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', '{}'::jsonb)
       RETURNING id`,
      [operationId, delivery.id, ownerId, deviceId, taskId, taskType]
    )).rows[0];
    return { delivery, outboxId: outbox.id };
  }

  async function loadDeliveriesTx(client, operationId, ownerId) {
    const result = await client.query(
      `SELECT * FROM integration_operation_deliveries
       WHERE operation_id = $1 AND owner_id = $2
       ORDER BY ${taskOrderSql('task_type')} ASC`,
      [operationId, ownerId]
    );
    return result.rows;
  }

  async function syncOperationFromDeliveries(client, operation, deliveries, reasonCode = null) {
    const summary = summarizeDeliveries(deliveries, operation.status);
    const allMandatoryCreated = DELIVERY_TASK_TYPES.every((type) => Boolean(summary.stages[type]));
    const allCompleted = allMandatoryCreated && summary.delivery_summary.completed === DELIVERY_TASK_TYPES.length;
    const anyFailed = summary.delivery_summary.failed > 0;

    let nextStatus = operation.status;
    let completedAt = operation.completed_at;
    let event = null;
    let reachedTerminal = false;

    if (allCompleted && operation.status === STAGE_STATES.WAITING_DELIVERY) {
      nextStatus = STAGE_STATES.COMPLETED;
      completedAt = operation.completed_at || new Date();
      event = {
        stage: 'OPERATION',
        eventType: 'OPERATION_COMPLETED',
        fromStatus: operation.status,
        toStatus: STAGE_STATES.COMPLETED,
        reasonCode: 'ALL_DELIVERIES_COMPLETED'
      };
      reachedTerminal = true;
    } else if (anyFailed && !['COMPLETED', 'FAILED'].includes(operation.status)) {
      nextStatus = STAGE_STATES.FAILED;
      event = {
        stage: 'OPERATION',
        eventType: 'OPERATION_FAILED',
        fromStatus: operation.status,
        toStatus: STAGE_STATES.FAILED,
        reasonCode: reasonCode || 'DELIVERY_FAILED'
      };
      reachedTerminal = true;
    }

    const updatedOperation = (await client.query(
      `UPDATE integration_operations
       SET status = $1,
           delivery_stage = COALESCE($2, delivery_stage),
           delivery_status = $3,
           completed_at = COALESCE(completed_at, $4)
       WHERE id = $5 AND owner_id = $6
       RETURNING *`,
      [
        nextStatus,
        summary.aggregate_delivery_stage,
        summary.aggregate_delivery_status,
        nextStatus === STAGE_STATES.COMPLETED ? completedAt : null,
        operation.id,
        operation.owner_id
      ]
    )).rows[0];

    if (event) {
      await client.query(
        `INSERT INTO integration_operation_events (operation_id, stage, event_type, from_status, to_status, reason_code)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [operation.id, event.stage, event.eventType, event.fromStatus, event.toStatus, event.reasonCode]
      );
    }

    if (reachedTerminal) {
      await client.query(
        `UPDATE integration_operations
         SET operational_data = NULL,
             operational_data_encrypted = NULL,
             operational_data_fingerprint = NULL,
             delivery_phone = NULL,
             operational_data_deleted_at = now()
         WHERE id = $1 AND owner_id = $2
           AND (operational_data IS NOT NULL OR operational_data_encrypted IS NOT NULL OR delivery_phone IS NOT NULL)`,
        [operation.id, operation.owner_id]
      );
      await client.query(
        `UPDATE integration_delivery_outbox
         SET payload = NULL,
             status = CASE WHEN status = 'PENDING' THEN 'CANCELLED' ELSE status END
         WHERE operation_id = $1 AND owner_id = $2`,
        [operation.id, operation.owner_id]
      );
      await client.query(
        `INSERT INTO integration_operation_cleanup (operation_id, owner_id, status, attempts, max_attempts, next_attempt_at)
         VALUES ($1, $2, 'PENDING', 0, 10, now())
         ON CONFLICT (operation_id, owner_id) DO NOTHING`,
        [operation.id, operation.owner_id]
      );
      updatedOperation.operational_data = null;
      updatedOperation.operational_data_encrypted = null;
      updatedOperation.operational_data_fingerprint = null;
      updatedOperation.delivery_phone = null;
      updatedOperation.operational_data_deleted_at = new Date();
    }

    return { operation: updatedOperation, reachedTerminal };
  }

  return {
    async createStage1({ ownerId, apiKeyId, deviceId, idempotencyKey, data, requestFingerprint }) {
      try {
        return runTransaction(async (client) => {
          const existing = await findRequest(client, ownerId, 'STAGE_1', idempotencyKey);
          if (existing) return { existing };
          const operation = (await client.query(
            `INSERT INTO integration_operations (owner_id, api_key_id, device_id, status, delivery_stage, delivery_status, operational_data)
             VALUES ($1, $2, $3, 'WAITING_STAGE_2', 'OPERATION_STAGE_N_S', 'PENDING', $4::jsonb) RETURNING *`,
            [ownerId, apiKeyId, deviceId, JSON.stringify(data)]
          )).rows[0];
          await client.query(
            `INSERT INTO integration_operation_requests (operation_id, owner_id, stage, idempotency_key, payload_fingerprint)
             VALUES ($1, $2, 'STAGE_1', $3, $4)`,
            [operation.id, ownerId, idempotencyKey, requestFingerprint]
          );
          await client.query(
            `INSERT INTO integration_operation_events (operation_id, stage, event_type, from_status, to_status, reason_code)
             VALUES ($1, 'STAGE_1', 'STAGE_COMPLETED', 'WAITING_STAGE_1', 'WAITING_STAGE_2', 'RECEIVED')`,
            [operation.id]
          );
          await client.query(
            `INSERT INTO integration_operation_attempts (operation_id, stage, attempt_number, outcome, completed_at)
             VALUES ($1, 'STAGE_1', 1, 'SUCCESS', now())`,
            [operation.id]
          );
          await insertDeliveryAndOutbox(client, {
            operationId: operation.id,
            ownerId,
            deviceId,
            taskType: 'OPERATION_STAGE_N_S'
          });
          const deliveries = await loadDeliveriesTx(client, operation.id, ownerId);
          const syncResult = await syncOperationFromDeliveries(client, operation, deliveries);
          return { created: syncResult.operation, reachedTerminal: syncResult.reachedTerminal };
        });
      } catch (error) {
        if (error.code !== '23505') throw error;
        const existing = await findRequest(database, ownerId, 'STAGE_1', idempotencyKey);
        if (existing) return { existing };
        throw error;
      }
    },

    async advanceStage({ ownerId, operationId, stage, expectedStatus, nextStatus, idempotencyKey, data, requestFingerprint }) {
      try {
        return runTransaction(async (client) => {
          const existingRequest = await findRequest(client, ownerId, stage, idempotencyKey);
          if (existingRequest) return { existing: existingRequest };
          const currentResult = await client.query(
            'SELECT * FROM integration_operations WHERE id = $1 AND owner_id = $2 FOR UPDATE',
            [operationId, ownerId]
          );
          const current = currentResult.rows[0];
          if (!current) throw Object.assign(new Error('Operação não encontrada.'), { statusCode: 404 });
          if (current.status !== expectedStatus) throw Object.assign(new Error(`A operação está no estado ${current.status}.`), { statusCode: 409 });

          // Validate predecessor delivery is COMPLETED before allowing stage progression
          let predecessorTaskType = null;
          let predecessorErrorMessage = null;
          if (stage === 'STAGE_2') {
            predecessorTaskType = 'OPERATION_STAGE_N_S';
            predecessorErrorMessage = 'A etapa O1 só pode ser submetida depois da conclusão de N/S no Android.';
          } else if (stage === 'STAGE_3') {
            predecessorTaskType = 'OPERATION_STAGE_O1';
            predecessorErrorMessage = 'A etapa O2 só pode ser submetida depois da conclusão de O1 no Android.';
          }

          if (predecessorTaskType) {
            const predResult = await client.query(
              `SELECT status FROM integration_operation_deliveries
               WHERE operation_id = $1 AND owner_id = $2 AND task_type = $3
               FOR UPDATE`,
              [operationId, ownerId, predecessorTaskType]
            );
            const predecessor = predResult.rows[0];
            if (!predecessor || predecessor.status !== 'COMPLETED') {
              throw Object.assign(new Error(predecessorErrorMessage), { statusCode: 409 });
            }
          }

          const operation = (await client.query(
            `UPDATE integration_operations
             SET status = $1,
                 operational_data = $2::jsonb
             WHERE id = $3 AND owner_id = $4 AND status = $5
             RETURNING *`,
            [nextStatus, JSON.stringify(data), operationId, ownerId, expectedStatus]
          )).rows[0];
          if (!operation) throw Object.assign(new Error('A operação mudou de estado. Tente novamente.'), { statusCode: 409 });

          await client.query(
            `INSERT INTO integration_operation_requests (operation_id, owner_id, stage, idempotency_key, payload_fingerprint)
             VALUES ($1, $2, $3, $4, $5)`,
            [operationId, ownerId, stage, idempotencyKey, requestFingerprint]
          );
          await client.query(
            `INSERT INTO integration_operation_events (operation_id, stage, event_type, from_status, to_status, reason_code)
             VALUES ($1, $2, 'STAGE_COMPLETED', $3, $4, 'RECEIVED')`,
            [operationId, stage, expectedStatus, nextStatus]
          );
          await client.query(
            `INSERT INTO integration_operation_attempts (operation_id, stage, attempt_number, outcome, completed_at)
             VALUES ($1, $2, 1, 'SUCCESS', now())`,
            [operationId, stage]
          );

          if (stage === 'STAGE_2') {
            await insertDeliveryAndOutbox(client, {
              operationId,
              ownerId,
              deviceId: operation.device_id,
              taskType: 'OPERATION_STAGE_O1'
            });
          } else if (stage === 'STAGE_3') {
            await insertDeliveryAndOutbox(client, {
              operationId,
              ownerId,
              deviceId: operation.device_id,
              taskType: 'OPERATION_STAGE_O2'
            });
            const phoneNumber = data.PHONE;
            if (phoneNumber) {
              await insertDeliveryAndOutbox(client, {
                operationId,
                ownerId,
                deviceId: operation.device_id,
                taskType: 'OPERATION_ACCOUNT_PHONE'
              });
            }
          }

          const deliveries = await loadDeliveriesTx(client, operation.id, ownerId);
          const syncResult = await syncOperationFromDeliveries(client, operation, deliveries);
          return { created: syncResult.operation, reachedTerminal: syncResult.reachedTerminal };
        });
      } catch (error) {
        if (error.code !== '23505') throw error;
        const existing = await findRequest(database, ownerId, stage, idempotencyKey);
        if (existing) return { existing };
        throw error;
      }
    },

    async getForOwner(operationId, ownerId) {
      const result = await database.query(
        'SELECT * FROM integration_operations WHERE id = $1 AND owner_id = $2',
        [operationId, ownerId]
      );
      return result.rows[0] || null;
    },

    async listDeliveriesForOperation(operationId, ownerId) {
      const result = await database.query(
        `SELECT * FROM integration_operation_deliveries
         WHERE operation_id = $1 AND owner_id = $2
         ORDER BY ${taskOrderSql('task_type')} ASC`,
        [operationId, ownerId]
      );
      return result.rows;
    },

    async listDeliveriesForScope(operationIds, ownerId = null) {
      if (!operationIds || !operationIds.length) return [];
      const values = [operationIds];
      const ownerClause = ownerId ? ' AND owner_id = $2' : '';
      if (ownerId) values.push(ownerId);
      const result = await database.query(
        `SELECT * FROM integration_operation_deliveries
         WHERE operation_id = ANY($1::uuid[])${ownerClause}
         ORDER BY operation_id, ${taskOrderSql('task_type')} ASC`,
        values
      );
      return result.rows;
    },

    async listPendingOutboxForOperation(operationId, ownerId) {
      const result = await database.query(
        `SELECT o.* FROM integration_delivery_outbox o
         WHERE o.operation_id = $1
           AND o.owner_id = $2
           AND o.status = 'PENDING'
           AND o.payload IS NOT NULL
           ${OUTBOX_PREDECESSOR_READY_SQL}
         ORDER BY ${taskOrderSql('o.task_type')} ASC`,
        [operationId, ownerId]
      );
      return result.rows;
    },

    async listPendingOutbox(limit = 50) {
      const result = await database.query(
        `SELECT o.* FROM integration_delivery_outbox o
         WHERE o.status = 'PENDING'
           AND o.payload IS NOT NULL
           AND o.next_attempt_at <= now()
           ${OUTBOX_PREDECESSOR_READY_SQL}
         ORDER BY o.next_attempt_at ASC, o.created_at ASC
         LIMIT $1`,
        [limit]
      );
      return result.rows;
    },

    async cancelOutboxItem({ outboxId, reasonMessage = 'OUTBOX_CANCELLED' }) {
      const safeError = String(reasonMessage || 'OUTBOX_CANCELLED').slice(0, 200);
      const result = await database.query(
        `UPDATE integration_delivery_outbox
         SET status = 'CANCELLED', payload = NULL, last_error = $2
         WHERE id = $1 AND status = 'PENDING'
         RETURNING *`,
        [outboxId, safeError]
      );
      return result.rows[0] || null;
    },

    async markOutboxDispatched({ outboxId, operationId, ownerId, deviceId, taskId }) {
      return runTransaction(async (client) => {
        const opResult = await client.query(
          'SELECT * FROM integration_operations WHERE id = $1 AND owner_id = $2 FOR UPDATE',
          [operationId, ownerId]
        );
        const operation = opResult.rows[0];
        if (!operation) return null;

        const outboxResult = await client.query(
          'SELECT * FROM integration_delivery_outbox WHERE id = $1 AND owner_id = $2 FOR UPDATE',
          [outboxId, ownerId]
        );
        const outbox = outboxResult.rows[0];
        if (!outbox || outbox.status !== 'PENDING') {
          return { operation, alreadyDispatched: true };
        }

        if (outbox.task_type === 'OPERATION_STAGE_O1') {
          const nsResult = await client.query(
            `SELECT status FROM integration_operation_deliveries
             WHERE operation_id = $1 AND owner_id = $2 AND task_type = 'OPERATION_STAGE_N_S'
             FOR SHARE`,
            [operationId, ownerId]
          );
          if (nsResult.rows[0]?.status !== DELIVERY_STATES.COMPLETED) {
            throw operationError('A tarefa OPERATION_STAGE_O1 só pode ser despachada após conclusão de OPERATION_STAGE_N_S.', 409);
          }
        } else if (outbox.task_type === 'OPERATION_STAGE_O2') {
          const o1Result = await client.query(
            `SELECT status FROM integration_operation_deliveries
             WHERE operation_id = $1 AND owner_id = $2 AND task_type = 'OPERATION_STAGE_O1'
             FOR SHARE`,
            [operationId, ownerId]
          );
          if (o1Result.rows[0]?.status !== DELIVERY_STATES.COMPLETED) {
            throw operationError('A tarefa OPERATION_STAGE_O2 só pode ser despachada após conclusão de OPERATION_STAGE_O1.', 409);
          }
        } else if (outbox.task_type === 'OPERATION_ACCOUNT_PHONE') {
          const o2Result = await client.query(
            `SELECT status FROM integration_operation_deliveries
             WHERE operation_id = $1 AND owner_id = $2 AND task_type = 'OPERATION_STAGE_O2'
             FOR SHARE`,
            [operationId, ownerId]
          );
          if (o2Result.rows[0]?.status !== DELIVERY_STATES.COMPLETED) {
            throw operationError('A tarefa OPERATION_ACCOUNT_PHONE só pode ser despachada após conclusão de OPERATION_STAGE_O2.', 409);
          }
        }

        await client.query(
          `UPDATE integration_delivery_outbox
           SET status = 'DISPATCHED', dispatched_at = now(), last_error = NULL, payload = NULL
           WHERE id = $1`,
          [outboxId]
        );

        const delResult = await client.query(
          `SELECT * FROM integration_operation_deliveries
           WHERE task_id = $1 AND owner_id = $2 AND device_id = $3 FOR UPDATE`,
          [taskId, ownerId, deviceId]
        );
        const delivery = delResult.rows[0];
        if (delivery) {
          if (delivery.status === DELIVERY_STATES.PENDING) {
            await client.query(
              `UPDATE integration_operation_deliveries
               SET status = 'QUEUED', queued_at = COALESCE(queued_at, now())
               WHERE id = $1`,
              [delivery.id]
            );
            await client.query(
              `INSERT INTO integration_operation_events (operation_id, stage, event_type, from_status, to_status, reason_code, task_id)
               VALUES ($1, $2, 'DELIVERY_QUEUED', 'PENDING', 'QUEUED', 'ENQUEUED', $3)`,
              [operationId, delivery.task_type, taskId]
            );
          } else {
            await client.query(
              'UPDATE integration_operation_deliveries SET queued_at = COALESCE(queued_at, now()) WHERE id = $1',
              [delivery.id]
            );
          }
        }

        const deliveries = await loadDeliveriesTx(client, operationId, ownerId);
        const syncResult = await syncOperationFromDeliveries(client, operation, deliveries);
        return { operation: syncResult.operation, deliveries, reachedTerminal: syncResult.reachedTerminal };
      });
    },

    async markOutboxFailed({ outboxId, errorMessage, retryDelayMs = 5000 }) {
      const safeError = String(errorMessage || 'OUTBOX_DISPATCH_FAILED').slice(0, 200);
      const delayMs = Number.isFinite(Number(retryDelayMs)) ? Math.max(0, Math.min(Number(retryDelayMs), 60_000)) : 5000;
      const result = await database.query(
        `UPDATE integration_delivery_outbox
         SET attempts = attempts + 1,
             last_error = $2,
             next_attempt_at = now() + ($3::integer * interval '1 millisecond')
         WHERE id = $1 AND status = 'PENDING'
         RETURNING *`,
        [outboxId, safeError, delayMs]
      );
      return result.rows[0] || null;
    },

    async recordDeliveryTransition({
      operationId,
      ownerId,
      deviceId,
      taskId,
      taskType,
      status,
      attemptNumber = 0,
      leaseId = null,
      reasonCode = null,
      failureClass = null
    }) {
      return runTransaction(async (client) => {
        const opResult = await client.query(
          'SELECT * FROM integration_operations WHERE id = $1 AND owner_id = $2 FOR UPDATE',
          [operationId, ownerId]
        );
        const operation = opResult.rows[0];
        if (!operation) return null;

        const delResult = await client.query(
          `SELECT * FROM integration_operation_deliveries
           WHERE operation_id = $1 AND owner_id = $2 AND device_id = $3 AND (task_id = $4 OR task_type = $5)
           FOR UPDATE`,
          [operationId, ownerId, deviceId, taskId, taskType]
        );
        const delivery = delResult.rows[0];
        if (!delivery) return null;

        if ([DELIVERY_STATES.COMPLETED, DELIVERY_STATES.FAILED].includes(delivery.status)) {
          const deliveries = await loadDeliveriesTx(client, operationId, ownerId);
          return { operation, delivery, deliveries, ignored: true };
        }

        const incomingAttempt = Number.isInteger(attemptNumber) ? attemptNumber : Number(delivery.attempt_count || 0);
        const currentAttempt = Number(delivery.attempt_count || 0);
        if (incomingAttempt < currentAttempt) {
          const deliveries = await loadDeliveriesTx(client, operationId, ownerId);
          return { operation, delivery, deliveries, ignored: true };
        }

        if (incomingAttempt === currentAttempt) {
          const currentRank = STATUS_RANK[delivery.status] ?? -1;
          const nextRank = STATUS_RANK[status] ?? -1;
          if (nextRank <= currentRank) {
            const deliveries = await loadDeliveriesTx(client, operationId, ownerId);
            return { operation, delivery, deliveries, ignored: true };
          }
          if (['RECEIVED', 'COMPLETED', 'RETRYING', 'FAILED'].includes(status) && delivery.active_lease_id && leaseId && delivery.active_lease_id !== leaseId) {
            const deliveries = await loadDeliveriesTx(client, operationId, ownerId);
            return { operation, delivery, deliveries, ignored: true };
          }
        }

        const nextLeaseId = ['CLAIMED', 'RECEIVED'].includes(status) ? leaseId : null;
        const safeReasonCode = reasonCode ? String(reasonCode).slice(0, 80) : null;

        const updatedDelivery = (await client.query(
          `UPDATE integration_operation_deliveries
           SET status = $1::varchar,
               attempt_count = GREATEST(attempt_count, $2::integer),
               active_lease_id = $3::varchar,
               queued_at = CASE WHEN $1::varchar <> 'PENDING' THEN COALESCE(queued_at, now()) ELSE queued_at END,
               claimed_at = CASE WHEN $1::varchar = 'CLAIMED' THEN now() ELSE claimed_at END,
               received_at = CASE WHEN $1::varchar = 'RECEIVED' THEN COALESCE(received_at, now()) ELSE received_at END,
               completed_at = CASE WHEN $1::varchar = 'COMPLETED' THEN now() ELSE completed_at END,
               failed_at = CASE WHEN $1::varchar = 'FAILED' THEN now() ELSE failed_at END,
               last_error_code = CASE WHEN $1::varchar IN ('RETRYING', 'FAILED') THEN $4::varchar ELSE last_error_code END
           WHERE id = $5
           RETURNING *`,
          [status, incomingAttempt, nextLeaseId, safeReasonCode, delivery.id]
        )).rows[0];

        await client.query(
          `UPDATE integration_delivery_outbox
           SET status = 'DISPATCHED', dispatched_at = COALESCE(dispatched_at, now()), payload = NULL
           WHERE task_id = $1 AND status = 'PENDING'`,
          [delivery.task_id]
        );

        if (delivery.task_type === 'OPERATION_STAGE_O2' && status === DELIVERY_STATES.FAILED) {
          await client.query(
            `UPDATE integration_delivery_outbox
             SET status = 'CANCELLED', payload = NULL, last_error = 'PREDECESSOR_O2_FAILED'
             WHERE operation_id = $1
               AND owner_id = $2
               AND task_type = 'OPERATION_ACCOUNT_PHONE'
               AND status = 'PENDING'`,
            [operationId, ownerId]
          );
        }

        await client.query(
          `INSERT INTO integration_operation_events (operation_id, stage, event_type, from_status, to_status, reason_code, task_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            operationId,
            delivery.task_type,
            `DELIVERY_${status}`,
            delivery.status,
            status,
            safeReasonCode || status,
            delivery.task_id
          ]
        );

        if (['COMPLETED', 'RETRYING', 'FAILED'].includes(status) && incomingAttempt >= 1) {
          const outcome = status === 'COMPLETED'
            ? 'SUCCESS'
            : (status === 'RETRYING' ? 'TRANSIENT_FAILURE' : 'DEFINITIVE_FAILURE');
          const resolvedFailureClass = status === 'COMPLETED'
            ? null
            : (failureClass || (status === 'RETRYING' ? 'TRANSIENT' : 'DEFINITIVE'));
          await client.query(
            `INSERT INTO integration_operation_attempts (operation_id, stage, attempt_number, outcome, failure_class, reason_code, completed_at)
             VALUES ($1, $2, $3, $4, $5, $6, now())
             ON CONFLICT (operation_id, stage, attempt_number) DO UPDATE
               SET outcome = EXCLUDED.outcome,
                   failure_class = EXCLUDED.failure_class,
                   reason_code = EXCLUDED.reason_code,
                   completed_at = now()`,
            [operationId, delivery.task_type, incomingAttempt, outcome, resolvedFailureClass, safeReasonCode]
          );
        }

        const deliveries = await loadDeliveriesTx(client, operationId, ownerId);
        const syncResult = await syncOperationFromDeliveries(client, operation, deliveries, safeReasonCode);
        return { operation: syncResult.operation, delivery: updatedDelivery, deliveries, ignored: false, reachedTerminal: syncResult.reachedTerminal };
      });
    },

    async listForOwner(ownerId, filters = {}) {
      return this.listForScope(ownerId, filters);
    },

    async listForScope(ownerId, filters = {}) {
      const validated = validateScopeFilters(filters);
      const values = [];
      const clauses = [];
      if (ownerId) { values.push(ownerId); clauses.push(`owner_id = $${values.length}`); }
      if (validated.status) { values.push(validated.status); clauses.push(`status = $${values.length}`); }
      if (validated.from) { values.push(validated.from); clauses.push(`created_at >= $${values.length}`); }
      if (validated.to) { values.push(validated.to); clauses.push(`created_at <= $${values.length}`); }
      let paginationClause = '';
      if (validated.limit !== null) {
        values.push(validated.limit);
        paginationClause += ` LIMIT $${values.length}`;
      }
      if (validated.offset !== null) {
        values.push(validated.offset);
        paginationClause += ` OFFSET $${values.length}`;
      }
      const result = await database.query(
        `SELECT id, owner_id, device_id, status, delivery_stage, delivery_status, created_at, completed_at
         FROM integration_operations${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''}
         ORDER BY created_at DESC${paginationClause}`,
        values
      );
      return result.rows;
    },

    async summaryForScope(ownerId) {
      const values = ownerId ? [ownerId] : [];
      const where = ownerId ? ' WHERE owner_id = $1' : '';
      const result = await database.query(
        `SELECT status, count(*)::int AS total FROM integration_operations${where} GROUP BY status`,
        values
      );
      return result.rows.reduce((summary, row) => ({ ...summary, [row.status]: row.total }), {});
    },

    async eventsForOwner(operationId, ownerId) {
      const result = await database.query(
        `SELECT e.stage, e.event_type, e.from_status, e.to_status, e.reason_code, e.task_id, e.created_at
         FROM integration_operation_events e JOIN integration_operations o ON o.id = e.operation_id
         WHERE e.operation_id = $1 AND o.owner_id = $2
         ORDER BY e.created_at ASC, e.id ASC`,
        [operationId, ownerId]
      );
      return result.rows;
    },

    async deleteDataForOwner(operationId, ownerId) {
      return runTransaction(async (client) => {
        const result = await client.query(
          `UPDATE integration_operations
           SET operational_data = NULL, operational_data_encrypted = NULL, operational_data_fingerprint = NULL, operational_data_deleted_at = now()
           WHERE id = $1 AND owner_id = $2 AND (operational_data IS NOT NULL OR operational_data_encrypted IS NOT NULL)
           RETURNING id, operational_data_deleted_at`,
          [operationId, ownerId]
        );
        await client.query(
          `UPDATE integration_delivery_outbox
           SET payload = NULL,
               status = CASE WHEN status = 'PENDING' THEN 'CANCELLED' ELSE status END
           WHERE operation_id = $1 AND owner_id = $2`,
          [operationId, ownerId]
        );
        return result.rows[0] || null;
      });
    },

    async markDelivery(operationId, ownerId, { stage, status }) {
      const result = await database.query(
        `UPDATE integration_operations SET delivery_stage = $1, delivery_status = $2
         WHERE id = $3 AND owner_id = $4
         RETURNING id, delivery_stage, delivery_status`,
        [stage, status, operationId, ownerId]
      );
      return result.rows[0] || null;
    }
  };
}

module.exports = repository;
