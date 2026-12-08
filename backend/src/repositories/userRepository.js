const pool = require('../db/pool');
const { withTransaction } = require('../db/tx');

function repository(client = pool) {
  return {
    async create({ name, email, passwordHash, role = 'MERCHANT', status = 'PENDING' }) {
      return withTransaction(client, async (tx) => {
        const result = await tx.query(
          `INSERT INTO users (name, email, password_hash, role, status)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, name, email, role, status, token_version, created_at, updated_at`,
          [name, email, passwordHash, role, status]
        );
        await tx.query('INSERT INTO user_settings (user_id) VALUES ($1)', [result.rows[0].id]);
        return result.rows[0];
      });
    },
    async createWithAudit({ name, email, passwordHash, role = 'MERCHANT', status = 'PENDING', audit }) {
      return withTransaction(client, async (tx) => {
        const result = await tx.query(
          `INSERT INTO users (name, email, password_hash, role, status)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, name, email, role, status, token_version, created_at, updated_at`,
          [name, email, passwordHash, role, status]
        );
        const user = result.rows[0];
        await tx.query('INSERT INTO user_settings (user_id) VALUES ($1)', [user.id]);
        if (audit) {
          await tx.query(
            `INSERT INTO audit_logs
              (actor_user_id, target_user_id, action, entity_type, entity_id, details)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              audit.actorUserId === 'SELF' ? user.id : (audit.actorUserId ?? null),
              audit.targetUserId === 'SELF' ? user.id : (audit.targetUserId ?? user.id),
              audit.action,
              audit.entityType,
              audit.entityId === 'SELF' ? user.id : (audit.entityId ?? null),
              audit.details || {}
            ]
          );
        }
        return user;
      });
    },
    async findByEmail(email) {
      const result = await client.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
      return result.rows[0] || null;
    },
    async countAdmins() {
      const result = await client.query("SELECT count(*)::int AS count FROM users WHERE role = 'ADMIN'");
      return result.rows[0].count;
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
    },
    async updateStatusWithAudit(id, status, audit) {
      return withTransaction(client, async (tx) => {
        const result = await tx.query(
          `UPDATE users SET status = $1 WHERE id = $2
           RETURNING id, name, email, role, status, created_at, updated_at`,
          [status, id]
        );
        const user = result.rows[0] || null;
        if (!user) return null;
        if (audit) {
          await tx.query(
            `INSERT INTO audit_logs
              (actor_user_id, target_user_id, action, entity_type, entity_id, details)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [audit.actorUserId, user.id, audit.action, audit.entityType, user.id, audit.details || {}]
          );
        }
        return user;
      });
    },
    async getSettings(userId) {
      const result = await client.query('SELECT settings FROM user_settings WHERE user_id = $1', [userId]);
      return result.rows[0]?.settings || {};
    },
    async updateEmolaNumber(userId, emolaNumber) {
      const result = await client.query(
        `INSERT INTO user_settings (user_id, settings)
         VALUES ($1, jsonb_build_object('emola_number', $2::text))
         ON CONFLICT (user_id) DO UPDATE
           SET settings = user_settings.settings || jsonb_build_object('emola_number', $2::text), updated_at = now()
         RETURNING settings`,
        [userId, emolaNumber]
      );
      return result.rows[0]?.settings || {};
    },
    async clearEmolaNumber(userId) {
      const result = await client.query(
        `INSERT INTO user_settings (user_id, settings)
         VALUES ($1, '{}'::jsonb)
         ON CONFLICT (user_id) DO UPDATE
           SET settings = user_settings.settings - 'emola_number', updated_at = now()
         RETURNING settings`,
        [userId]
      );
      return result.rows[0]?.settings || {};
    },
    async createApiKey({ userId, keyPrefix, keySalt, keyHash }) {
      const result = await client.query(
        `INSERT INTO api_keys (user_id, key_prefix, key_salt, key_hash)
         VALUES ($1, $2, $3, $4)
         RETURNING id, user_id, key_prefix, status, created_at, revoked_at`,
        [userId, keyPrefix, keySalt, keyHash]
      );
      return result.rows[0];
    },
    async getApiKeyStatus(userId) {
      const result = await client.query(
        `SELECT id, user_id, key_prefix, key_salt, key_hash, status, created_at, revoked_at
         FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [userId]
      );
      return result.rows[0] || null;
    },
    async findActiveApiKeyByPrefix(keyPrefix) {
      const result = await client.query(
        `SELECT api_keys.id, api_keys.user_id, api_keys.key_prefix, api_keys.key_salt, api_keys.key_hash,
                api_keys.status, api_keys.created_at, users.name, users.email, users.role, users.status AS user_status
         FROM api_keys JOIN users ON users.id = api_keys.user_id
         WHERE api_keys.key_prefix = $1 AND api_keys.status = 'ACTIVE'`,
        [keyPrefix]
      );
      return result.rows;
    },
    async revokeApiKey(userId) {
      const result = await client.query(
        `UPDATE api_keys SET status = 'REVOKED', revoked_at = now()
         WHERE user_id = $1 AND status = 'ACTIVE'
         RETURNING id, user_id, key_prefix, status, created_at, revoked_at`,
        [userId]
      );
      return result.rows[0] || null;
    }
  };
}

module.exports = repository;
