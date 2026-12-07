const pool = require('../db/pool');

function repository(client = pool) {
  return {
    async listForUser(user) {
      const result = user.role === 'ADMIN'
        ? await client.query('SELECT * FROM transactions ORDER BY created_at DESC')
        : await client.query('SELECT * FROM transactions WHERE merchant_id = $1 ORDER BY created_at DESC', [user.id]);
      return result.rows;
    },
    async create({ merchantId, reference, amount, currency, metadata }) {
      const result = await client.query(
        `INSERT INTO transactions (merchant_id, reference, amount, currency, metadata)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [merchantId, reference, amount, currency, metadata || {}]
      );
      return result.rows[0];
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
    }
  };
}

module.exports = repository;
