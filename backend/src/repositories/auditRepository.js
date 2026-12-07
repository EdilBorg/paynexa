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
    }
  };
}

module.exports = repository;
