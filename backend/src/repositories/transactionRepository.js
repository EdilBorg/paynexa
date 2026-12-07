const pool = require('../db/pool');

function repository(client = pool) {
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
    async create({ merchantId, reference, amount, currency, metadata, idempotencyKey = null }) {
      const result = await client.query(
        `INSERT INTO transactions (merchant_id, reference, amount, currency, metadata, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [merchantId, reference, amount, currency, metadata || {}, idempotencyKey]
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
    async summarizeForUser(user) {
      const values = [];
      const scope = user.role === 'ADMIN' ? '' : ' WHERE merchant_id = $1';
      if (user.role !== 'ADMIN') values.push(user.id);
      const result = await client.query(
        `SELECT count(*)::int AS total,
          count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
          count(*) FILTER (WHERE status = 'PROCESSING')::int AS processing,
          count(*) FILTER (WHERE status = 'COMPLETED')::int AS completed,
          count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
          count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled
         FROM transactions${scope}`,
        values
      );
      return result.rows[0];
    }
  };
}

module.exports = repository;
