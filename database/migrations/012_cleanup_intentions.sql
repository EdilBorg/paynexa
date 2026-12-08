-- Cleanup intentions table for durable Redis cleanup
-- Ensures cleanup can be retried if Redis is unavailable

CREATE TABLE IF NOT EXISTS integration_operation_cleanup (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES integration_operations(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status varchar(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 10 CHECK (max_attempts > 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error varchar(200),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (operation_id, owner_id)
);

CREATE INDEX IF NOT EXISTS integration_operation_cleanup_pending_idx
  ON integration_operation_cleanup (next_attempt_at ASC, created_at ASC)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS integration_operation_cleanup_operation_idx
  ON integration_operation_cleanup (operation_id);

DROP TRIGGER IF EXISTS integration_operation_cleanup_set_updated_at ON integration_operation_cleanup;
CREATE TRIGGER integration_operation_cleanup_set_updated_at
  BEFORE UPDATE ON integration_operation_cleanup
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
