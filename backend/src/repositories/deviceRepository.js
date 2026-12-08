const pool = require('../db/pool');

function repository(client = pool) {
  return {
    async create({ ownerId, externalReference, displayName, credentialHash }) {
      const result = await client.query(
        `INSERT INTO devices (owner_id, external_reference, display_name, status, credential_hash)
         VALUES ($1, $2, $3, 'ACTIVE', $4) RETURNING *`,
        [ownerId, externalReference, displayName, credentialHash]
      ); return result.rows[0];
    },
    async listForUser(user) {
      const values = []; const scope = user.role === 'ADMIN' ? '' : ' WHERE owner_id = $1'; if (user.role !== 'ADMIN') values.push(user.id);
      const result = await client.query(`SELECT * FROM devices${scope} ORDER BY created_at DESC`, values); return result.rows;
    },
    async findForUser(id, user) {
      const values = [id]; const scope = user.role === 'ADMIN' ? '' : ' AND owner_id = $2'; if (user.role !== 'ADMIN') values.push(user.id);
      const result = await client.query(`SELECT * FROM devices WHERE id = $1${scope}`, values); return result.rows[0] || null;
    },
    async findForOwner(id, ownerId) {
      const result = await client.query('SELECT * FROM devices WHERE id = $1 AND owner_id = $2', [id, ownerId]); return result.rows[0] || null;
    },
    async findByCredentialHash(credentialHash) {
      const result = await client.query('SELECT * FROM devices WHERE credential_hash = $1', [credentialHash]); return result.rows[0] || null;
    },
    async updateForUser(id, user, changes) {
      const values = [changes.displayName, id]; const scope = user.role === 'ADMIN' ? '' : ' AND owner_id = $3'; if (user.role !== 'ADMIN') values.push(user.id);
      const result = await client.query(`UPDATE devices SET display_name = $1, updated_at = now() WHERE id = $2${scope} RETURNING *`, values); return result.rows[0] || null;
    },
    async revokeForUser(id, user) {
      const values = ['REVOKED', id]; const scope = user.role === 'ADMIN' ? '' : ' AND owner_id = $3'; if (user.role !== 'ADMIN') values.push(user.id);
      const result = await client.query(`UPDATE devices SET status = $1, updated_at = now() WHERE id = $2${scope} RETURNING *`, values); return result.rows[0] || null;
    },
    async touchLastSeen(id) {
      await client.query("UPDATE devices SET last_seen_at = now() WHERE id = $1 AND status = 'ACTIVE'", [id]);
    }
  };
}

module.exports = repository;
