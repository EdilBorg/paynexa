const pool = require('../db/pool');

function repository(client = pool) {
  return {
    async recordEvent({ operationId, eventType, fromStatus = null, toStatus = null, reasonCode = null }) {
      await client.query(
        `INSERT INTO transaction_events (transaction_id, event_type, from_status, to_status, reason_code)
         VALUES ($1, $2, $3, $4, $5)`,
        [operationId, eventType, fromStatus, toStatus, reasonCode]
      );
    },
    async listForOperation(operationId) {
      const result = await client.query(
        `SELECT event_type, from_status, to_status, reason_code, created_at
         FROM transaction_events WHERE transaction_id = $1 ORDER BY created_at ASC`,
        [operationId]
      );
      return result.rows;
    },
    async listAttempts(operationId) {
      const result = await client.query(
        `SELECT attempt_number, outcome, failure_class, reason_code, started_at, completed_at
         FROM transaction_attempts WHERE transaction_id = $1 ORDER BY attempt_number ASC`,
        [operationId]
      );
      return result.rows;
    }
  };
}

module.exports = repository;
