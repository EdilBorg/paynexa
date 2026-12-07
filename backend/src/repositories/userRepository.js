const pool = require('../db/pool');

function repository(client = pool) {
  return {
    async create({ name, email, passwordHash }) {
      const result = await client.query(
        `INSERT INTO users (name, email, password_hash)
         VALUES ($1, $2, $3)
         RETURNING id, name, email, role, status, token_version, created_at, updated_at`,
        [name, email, passwordHash]
      );
      await client.query('INSERT INTO user_settings (user_id) VALUES ($1)', [result.rows[0].id]);
      return result.rows[0];
    },
    async findByEmail(email) {
      const result = await client.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
      return result.rows[0] || null;
    },
    async findById(id) {
      const result = await client.query(
        'SELECT id, name, email, role, status, created_at, updated_at FROM users WHERE id = $1',
        [id]
      );
      return result.rows[0] || null;
    },
    async findByIdForSession(id, tokenVersion) {
      const result = await client.query(
        `SELECT id, name, email, role, status, token_version
         FROM users WHERE id = $1 AND token_version = $2`,
        [id, tokenVersion]
      );
      return result.rows[0] || null;
    },
    async incrementTokenVersion(id) {
      await client.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [id]);
    },
    async list() {
      const result = await client.query(
        'SELECT id, name, email, role, status, created_at, updated_at FROM users ORDER BY created_at DESC'
      );
      return result.rows;
    },
    async updateStatus(id, status) {
      const result = await client.query(
        `UPDATE users SET status = $1 WHERE id = $2
         RETURNING id, name, email, role, status, created_at, updated_at`,
        [status, id]
      );
      return result.rows[0] || null;
    }
  };
}

module.exports = repository;
