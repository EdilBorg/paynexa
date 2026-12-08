const pool = require('../db/pool');
const { withTransaction } = require('../db/tx');

function repository(client = pool) {
  function scopeFor(user, filters = {}) {
    const values = [];
    const clauses = [];
    if (user.role !== 'ADMIN') { values.push(user.id); clauses.push(`merchant_id = $${values.length}`); }
    if (filters.status) { values.push(filters.status); clauses.push(`status = $${values.length}`); }
    if (filters.q) { values.push(`%${filters.q}%`); clauses.push(`id::text ILIKE $${values.length}`); }
    if (filters.from) { values.push(filters.from); clauses.push(`created_at >= $${values.length}`); }
    if (filters.to) { values.push(filters.to); clauses.push(`created_at <= $${values.length}`); }
    return { values, where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '' };
  }

  return {
    async listForUser(user, filters = {}) {
      const values = [];
      const clauses = [];
      if (user.role !== 'ADMIN') {
        values.push(user.id);
        clauses.push(`merchant_id = $${values.length}`);
      }
      if (filters.status) {
        values.push(filters.status);
        clauses.push(`status = $${values.length}`);
      }
      const limit = Math.min(Math.max(Number(filters.limit) || 50, 1), 100);
      const offset = Math.max(Number(filters.offset) || 0, 0);
      values.push(limit, offset);
      const result = await client.query(
        `SELECT * FROM transactions${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values
      );
      return result.rows;
    },
    async searchForUser(user, filters = {}) {
      const scope = scopeFor(user, filters);
      const values = [...scope.values, filters.limit, filters.offset];
      const sort = filters.sort === 'updated_at' ? 'updated_at' : 'created_at';
      const order = filters.order === 'asc' ? 'ASC' : 'DESC';
      const countResult = await client.query(`SELECT count(*)::int AS total FROM transactions${scope.where}`, scope.values);
      const result = await client.query(
        `SELECT * FROM transactions${scope.where} ORDER BY ${sort} ${order}, id LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values
      );
      return { rows: result.rows, total: countResult.rows[0]?.total || 0 };
    },
    async create({ merchantId, idempotencyKey = null, operationalData = null, operationalDataFingerprint = null }) {
      const result = await client.query(
        `INSERT INTO transactions (merchant_id, idempotency_key, operational_data, operational_data_fingerprint, operational_data_deleted_at)
         VALUES ($1, $2, $3::jsonb, $4, NULL)
         RETURNING *`,
        [merchantId, idempotencyKey, operationalData ? JSON.stringify(operationalData) : null, operationalDataFingerprint]
      );
      return result.rows[0];
    },
    async createWithEvent({ merchantId, idempotencyKey = null, operationalData = null, operationalDataFingerprint = null, event = null, audit = null }) {
      return withTransaction(client, async (tx) => {
        const result = await tx.query(
          `INSERT INTO transactions (merchant_id, idempotency_key, operational_data, operational_data_fingerprint, operational_data_deleted_at)
           VALUES ($1, $2, $3::jsonb, $4, NULL)
           RETURNING *`,
          [merchantId, idempotencyKey, operationalData ? JSON.stringify(operationalData) : null, operationalDataFingerprint]
        );
        const created = result.rows[0];
        if (event) {
          await tx.query(
            `INSERT INTO transaction_events (transaction_id, event_type, from_status, to_status, reason_code)
             VALUES ($1, $2, $3, $4, $5)`,
            [created.id, event.eventType, event.fromStatus ?? null, event.toStatus ?? created.status ?? 'PENDING', event.reasonCode ?? null]
          );
        }
        if (audit) {
          await tx.query(
            `INSERT INTO audit_logs (actor_user_id, target_user_id, action, entity_type, entity_id, details)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [audit.actorUserId, audit.targetUserId ?? audit.actorUserId, audit.action, audit.entityType, created.id, audit.details || {}]
          );
        }
        return created;
      });
    },
    async findByIdempotencyKey(merchantId, idempotencyKey) {
      const result = await client.query(
        'SELECT * FROM transactions WHERE merchant_id = $1 AND idempotency_key = $2',
        [merchantId, idempotencyKey]
      );
      return result.rows[0] || null;
    },
    async updateForUser(id, user, changes, expectedStatus) {
      const values = [changes.status, id, expectedStatus];
      const ownerClause = user.role === 'ADMIN' ? '' : ' AND merchant_id = $4';
      if (user.role !== 'ADMIN') values.push(user.id);
      const result = await client.query(
        `UPDATE transactions SET status = $1 WHERE id = $2 AND status = $3${ownerClause} RETURNING *`,
        values
      );
      return result.rows[0] || null;
    },
    async updateStatusWithEvent(id, user, changes, expectedStatus, { event = null, audit = null } = {}) {
      return withTransaction(client, async (tx) => {
        const values = [changes.status, id, expectedStatus];
        const ownerClause = user.role === 'ADMIN' ? '' : ' AND merchant_id = $4';
        if (user.role !== 'ADMIN') values.push(user.id);
        const result = await tx.query(
          `UPDATE transactions SET status = $1 WHERE id = $2 AND status = $3${ownerClause} RETURNING *`,
          values
        );
        const updated = result.rows[0] || null;
        if (!updated) return null;
        if (event) {
          await tx.query(
            `INSERT INTO transaction_events (transaction_id, event_type, from_status, to_status, reason_code)
             VALUES ($1, $2, $3, $4, $5)`,
            [updated.id, event.eventType, event.fromStatus ?? expectedStatus, event.toStatus ?? updated.status, event.reasonCode ?? null]
          );
        }
        if (audit) {
          await tx.query(
            `INSERT INTO audit_logs (actor_user_id, target_user_id, action, entity_type, entity_id, details)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [audit.actorUserId, audit.targetUserId ?? updated.merchant_id, audit.action, audit.entityType, updated.id, audit.details || {}]
          );
        }
        return updated;
      });
    },
    async findForUser(id, user) {
      const values = [id];
      const ownerClause = user.role === 'ADMIN' ? '' : ' AND merchant_id = $2';
      if (user.role !== 'ADMIN') values.push(user.id);
      const result = await client.query(`SELECT * FROM transactions WHERE id = $1${ownerClause}`, values);
      return result.rows[0] || null;
    },
    async findOperationalDataForOwner(id, user) {
      const result = await client.query(
        'SELECT id, operational_data, operational_data_encrypted, operational_data_deleted_at FROM transactions WHERE id = $1 AND merchant_id = $2',
        [id, user.id]
      );
      return result.rows[0] || null;
    },
    async deleteOperationalDataForOwner(id, user) {
      const result = await client.query(
        'UPDATE transactions SET operational_data = NULL, operational_data_encrypted = NULL, operational_data_fingerprint = NULL, operational_data_deleted_at = now() WHERE id = $1 AND merchant_id = $2 AND (operational_data IS NOT NULL OR operational_data_encrypted IS NOT NULL) RETURNING id, operational_data_deleted_at',
        [id, user.id]
      );
      return result.rows[0] || null;
    },
    async summaryForUser(user, filters = {}) {
      const scope = scopeFor(user, filters);
      const result = await client.query(
        `SELECT count(*)::int AS total,
          count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
          count(*) FILTER (WHERE status = 'PROCESSING')::int AS processing,
          count(*) FILTER (WHERE status = 'COMPLETED')::int AS completed,
          count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
          count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled
         FROM transactions${scope.where}`,
        scope.values
      );
      const trend = await client.query(
        `SELECT to_char(created_at, 'YYYY-MM-DD') AS period, count(*)::int AS total
         FROM transactions${scope.where} GROUP BY period ORDER BY period ASC`,
        scope.values
      );
      const summary = result.rows[0];
      return { ...summary, successRate: summary.total ? Number(((summary.completed / summary.total) * 100).toFixed(2)) : 0, byPeriod: trend.rows, period: { from: filters.from || null, to: filters.to || null } };
    },
    async summarizeForUser(user) {
      const summary = await this.summaryForUser(user);
      return { total: summary.total, pending: summary.pending, processing: summary.processing, completed: summary.completed, failed: summary.failed, cancelled: summary.cancelled };
    }
  };
}

module.exports = repository;
