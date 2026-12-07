const pool = require('../db/pool');

function repository(database = pool) {
  async function withTransaction(work) {
    const client = await database.connect();
    try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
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

  return {
    async createStage1({ ownerId, apiKeyId, deviceId, idempotencyKey, data, requestFingerprint }) {
      try { return await withTransaction(async (client) => {
        const existing = await findRequest(client, ownerId, 'STAGE_1', idempotencyKey);
        if (existing) return { existing };
        const operation = (await client.query(
          `INSERT INTO integration_operations (owner_id, api_key_id, device_id, status, operational_data)
           VALUES ($1, $2, $3, 'WAITING_STAGE_2', $4::jsonb) RETURNING *`,
          [ownerId, apiKeyId, deviceId, JSON.stringify(data)]
        )).rows[0];
        await client.query(
          `INSERT INTO integration_operation_requests (operation_id, owner_id, stage, idempotency_key, payload_fingerprint) VALUES ($1, $2, 'STAGE_1', $3, $4)`,
          [operation.id, ownerId, idempotencyKey, requestFingerprint]
        );
        await client.query(
          `INSERT INTO integration_operation_events (operation_id, stage, event_type, from_status, to_status, reason_code) VALUES ($1, 'STAGE_1', 'STAGE_COMPLETED', 'WAITING_STAGE_1', 'WAITING_STAGE_2', 'RECEIVED')`,
          [operation.id]
        );
        await client.query(
          `INSERT INTO integration_operation_attempts (operation_id, stage, attempt_number, outcome, completed_at) VALUES ($1, 'STAGE_1', 1, 'SUCCESS', now())`,
          [operation.id]
        );
        return { created: operation };
      }); } catch (error) { if (error.code !== '23505') throw error; const existing = await findRequest(database, ownerId, 'STAGE_1', idempotencyKey); if (existing) return { existing }; throw error; }
    },
    async advanceStage({ ownerId, operationId, stage, expectedStatus, nextStatus, idempotencyKey, data, phoneNumber = null, requestFingerprint }) {
      try { return await withTransaction(async (client) => {
        const existingRequest = await findRequest(client, ownerId, stage, idempotencyKey);
        if (existingRequest) return { existing: existingRequest };
        const currentResult = await client.query('SELECT * FROM integration_operations WHERE id = $1 AND owner_id = $2 FOR UPDATE', [operationId, ownerId]);
        const current = currentResult.rows[0];
        if (!current) throw Object.assign(new Error('Operação não encontrada.'), { statusCode: 404 });
        if (current.status !== expectedStatus) throw Object.assign(new Error(`A operação está no estado ${current.status}.`), { statusCode: 409 });
        const operation = (await client.query(
          `UPDATE integration_operations SET status = $1, operational_data = $2::jsonb, delivery_phone = COALESCE($3, delivery_phone), completed_at = CASE WHEN $1 = 'COMPLETED' THEN now() ELSE completed_at END
           WHERE id = $4 AND owner_id = $5 AND status = $6 RETURNING *`,
          [nextStatus, JSON.stringify(data), phoneNumber, operationId, ownerId, expectedStatus]
        )).rows[0];
        if (!operation) throw Object.assign(new Error('A operação mudou de estado. Tente novamente.'), { statusCode: 409 });
        await client.query(
          `INSERT INTO integration_operation_requests (operation_id, owner_id, stage, idempotency_key, payload_fingerprint) VALUES ($1, $2, $3, $4, $5)`,
          [operationId, ownerId, stage, idempotencyKey, requestFingerprint]
        );
        await client.query(
          `INSERT INTO integration_operation_events (operation_id, stage, event_type, from_status, to_status, reason_code) VALUES ($1, $2, 'STAGE_COMPLETED', $3, $4, 'RECEIVED')`,
          [operationId, stage, expectedStatus, nextStatus]
        );
        await client.query(
          `INSERT INTO integration_operation_attempts (operation_id, stage, attempt_number, outcome, completed_at) VALUES ($1, $2, 1, 'SUCCESS', now())`,
          [operationId, stage]
        );
        return { created: operation };
      }); } catch (error) { if (error.code !== '23505') throw error; const existing = await findRequest(database, ownerId, stage, idempotencyKey); if (existing) return { existing }; throw error; }
    },
    async getForOwner(operationId, ownerId) {
      const result = await database.query('SELECT * FROM integration_operations WHERE id = $1 AND owner_id = $2', [operationId, ownerId]);
      return result.rows[0] || null;
    },
    async listForOwner(ownerId, filters = {}) {
      return this.listForScope(ownerId, filters);
    },
    async listForScope(ownerId, filters = {}) {
      const values = []; const clauses = [];
      if (ownerId) { values.push(ownerId); clauses.push(`owner_id = $${values.length}`); }
      if (filters.status) { values.push(filters.status); clauses.push(`status = $${values.length}`); }
      if (filters.from) { values.push(filters.from); clauses.push(`created_at >= $${values.length}`); }
      if (filters.to) { values.push(filters.to); clauses.push(`created_at <= $${values.length}`); }
      const result = await database.query(`SELECT id, owner_id, device_id, status, delivery_stage, delivery_status, created_at, completed_at FROM integration_operations${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at DESC`, values);
      return result.rows;
    },
    async summaryForScope(ownerId) {
      const values = ownerId ? [ownerId] : []; const where = ownerId ? ' WHERE owner_id = $1' : '';
      const result = await database.query(`SELECT status, count(*)::int AS total FROM integration_operations${where} GROUP BY status`, values);
      return result.rows.reduce((summary, row) => ({ ...summary, [row.status]: row.total }), {});
    },
    async eventsForOwner(operationId, ownerId) {
      const result = await database.query(
        `SELECT e.stage, e.event_type, e.from_status, e.to_status, e.reason_code, e.created_at
         FROM integration_operation_events e JOIN integration_operations o ON o.id = e.operation_id
         WHERE e.operation_id = $1 AND o.owner_id = $2 ORDER BY e.created_at ASC`,
        [operationId, ownerId]
      );
      return result.rows;
    },
    async deleteDataForOwner(operationId, ownerId) {
      const result = await database.query(
        `UPDATE integration_operations SET operational_data = NULL, operational_data_encrypted = NULL, operational_data_fingerprint = NULL, operational_data_deleted_at = now()
         WHERE id = $1 AND owner_id = $2 AND (operational_data IS NOT NULL OR operational_data_encrypted IS NOT NULL) RETURNING id, operational_data_deleted_at`,
        [operationId, ownerId]
      );
      return result.rows[0] || null;
    },
    async markDelivery(operationId, ownerId, { stage, status }) {
      const result = await database.query(
        `UPDATE integration_operations SET delivery_stage = $1, delivery_status = $2
         WHERE id = $3 AND owner_id = $4
           AND (
             CASE delivery_stage
               WHEN 'OPERATION_STAGE_N_S' THEN 1 WHEN 'OPERATION_STAGE_O1' THEN 2
               WHEN 'OPERATION_STAGE_O2' THEN 3 WHEN 'OPERATION_ACCOUNT_PHONE' THEN 4 ELSE 0 END <
             CASE $1
               WHEN 'OPERATION_STAGE_N_S' THEN 1 WHEN 'OPERATION_STAGE_O1' THEN 2
               WHEN 'OPERATION_STAGE_O2' THEN 3 WHEN 'OPERATION_ACCOUNT_PHONE' THEN 4 ELSE 0 END
             OR (delivery_stage = $1 AND
               CASE delivery_status WHEN 'ASSOCIATED' THEN 0 WHEN 'QUEUED' THEN 1 WHEN 'RETRYING' THEN 2 WHEN 'RECEIVED' THEN 3 WHEN 'COMPLETED' THEN 4 WHEN 'FAILED' THEN 5 ELSE 0 END <
               CASE $2 WHEN 'ASSOCIATED' THEN 0 WHEN 'QUEUED' THEN 1 WHEN 'RETRYING' THEN 2 WHEN 'RECEIVED' THEN 3 WHEN 'COMPLETED' THEN 4 WHEN 'FAILED' THEN 5 ELSE 0 END)
           ) RETURNING id, delivery_stage, delivery_status`,
        [stage, status, operationId, ownerId]
      );
      return result.rows[0] || null;
    }
  };
}

module.exports = repository;
