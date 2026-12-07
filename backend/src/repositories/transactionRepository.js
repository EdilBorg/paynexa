const pool = require('../db/pool');
const { encryptOperationalData } = require('../security/operationalDataCrypto');

function repository(client = pool) {
  function scopeFor(user, filters = {}) {
    const values = [];
    const clauses = [];
    if (user.role !== 'ADMIN') { values.push(user.id); clauses.push(`merchant_id = $${values.length}`); }
    if (filters.status) { values.push(filters.status); clauses.push(`status = $${values.length}`); }
    if (filters.q) { values.push(`%${filters.q}%`); clauses.push(`(reference ILIKE $${values.length} OR id::text ILIKE $${values.length})`); }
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
    async create({ merchantId, reference, amount, currency, metadata, idempotencyKey = null, operationalData = null, operationalDataFingerprint = null }) {
      const result = await client.query(
        `INSERT INTO transactions (merchant_id, reference, amount, currency, metadata, idempotency_key, operational_data_encrypted, operational_data_fingerprint, operational_data_deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL)
         RETURNING *`,
        [merchantId, reference, amount, currency, metadata || {}, idempotencyKey, operationalData ? encryptOperationalData(operationalData) : null, operationalDataFingerprint]
      );
      return result.rows[0];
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
    async findForUser(id, user) {
      const values = [id];
      const ownerClause = user.role === 'ADMIN' ? '' : ' AND merchant_id = $2';
      if (user.role !== 'ADMIN') values.push(user.id);
      const result = await client.query(`SELECT * FROM transactions WHERE id = $1${ownerClause}`, values);
      return result.rows[0] || null;
    },
    async findOperationalDataForOwner(id, user) {
      const result = await client.query(
        'SELECT id, operational_data_encrypted, operational_data_deleted_at FROM transactions WHERE id = $1 AND merchant_id = $2',
        [id, user.id]
      );
      return result.rows[0] || null;
    },
    async deleteOperationalDataForOwner(id, user) {
      const result = await client.query(
        'UPDATE transactions SET operational_data_encrypted = NULL, operational_data_fingerprint = NULL, operational_data_deleted_at = now() WHERE id = $1 AND merchant_id = $2 AND operational_data_encrypted IS NOT NULL RETURNING id, operational_data_deleted_at',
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
          count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled,
          coalesce(sum(amount), 0)::numeric AS volume
         FROM transactions${scope.where}`,
        scope.values
      );
      const trend = await client.query(
        `SELECT to_char(created_at, 'YYYY-MM-DD') AS period, count(*)::int AS total, coalesce(sum(amount), 0)::numeric AS volume
         FROM transactions${scope.where} GROUP BY period ORDER BY period ASC`,
        scope.values
      );
      const summary = result.rows[0];
      return { ...summary, volume: Number(summary.volume), successRate: summary.total ? Number(((summary.completed / summary.total) * 100).toFixed(2)) : 0, byPeriod: trend.rows.map((item) => ({ ...item, volume: Number(item.volume) })), period: { from: filters.from || null, to: filters.to || null } };
    },
    async summarizeForUser(user) {
      const summary = await this.summaryForUser(user);
      return { total: summary.total, pending: summary.pending, processing: summary.processing, completed: summary.completed, failed: summary.failed, cancelled: summary.cancelled };
    }
  };
}

module.exports = repository;
