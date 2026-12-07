const pool = require('../db/pool');

function repository(client = pool) {
  return {
    async record({ actorUserId, targetUserId = null, action, entityType, entityId = null, details = {} }) {
      await client.query(
        `INSERT INTO audit_logs
          (actor_user_id, target_user_id, action, entity_type, entity_id, details)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [actorUserId, targetUserId, action, entityType, entityId, details]
      );
    },
    async listForEntity(entityType, entityId) {
      const result = await client.query(
        `SELECT id, actor_user_id, target_user_id, action, entity_type, entity_id, details, created_at
         FROM audit_logs WHERE entity_type = $1 AND entity_id = $2 ORDER BY created_at ASC`,
        [entityType, entityId]
      );
      return result.rows;
    }
  };
}

module.exports = repository;
