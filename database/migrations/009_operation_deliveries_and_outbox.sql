ALTER TABLE integration_operations
  DROP CONSTRAINT IF EXISTS integration_operations_status_check;

ALTER TABLE integration_operations
  ADD CONSTRAINT integration_operations_status_check
  CHECK (status IN ('WAITING_STAGE_1', 'WAITING_STAGE_2', 'WAITING_STAGE_3', 'WAITING_DELIVERY', 'COMPLETED', 'FAILED'));

ALTER TABLE integration_operations
  DROP CONSTRAINT IF EXISTS integration_operations_delivery_status_check;

ALTER TABLE integration_operations
  ADD CONSTRAINT integration_operations_delivery_status_check
  CHECK (delivery_status IN ('ASSOCIATED', 'PENDING', 'QUEUED', 'CLAIMED', 'RECEIVED', 'RETRYING', 'COMPLETED', 'FAILED'));

ALTER TABLE integration_operation_events
  ALTER COLUMN stage TYPE varchar(40);

ALTER TABLE integration_operation_events
  DROP CONSTRAINT IF EXISTS integration_operation_events_stage_check;

ALTER TABLE integration_operation_events
  ADD CONSTRAINT integration_operation_events_stage_check
  CHECK (stage IN (
    'STAGE_1',
    'STAGE_2',
    'STAGE_3',
    'OPERATION',
    'OPERATION_STAGE_N_S',
    'OPERATION_STAGE_O1',
    'OPERATION_STAGE_O2',
    'OPERATION_ACCOUNT_PHONE'
  ));

ALTER TABLE integration_operation_events
  ADD COLUMN IF NOT EXISTS task_id varchar(160);

ALTER TABLE integration_operation_attempts
  ALTER COLUMN stage TYPE varchar(40);

ALTER TABLE integration_operation_attempts
  DROP CONSTRAINT IF EXISTS integration_operation_attempts_stage_check;

ALTER TABLE integration_operation_attempts
  ADD CONSTRAINT integration_operation_attempts_stage_check
  CHECK (stage IN (
    'STAGE_1',
    'STAGE_2',
    'STAGE_3',
    'OPERATION_STAGE_N_S',
    'OPERATION_STAGE_O1',
    'OPERATION_STAGE_O2',
    'OPERATION_ACCOUNT_PHONE'
  ));

CREATE TABLE IF NOT EXISTS integration_operation_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES integration_operations(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE RESTRICT,
  task_id varchar(160) NOT NULL UNIQUE,
  task_type varchar(40) NOT NULL CHECK (task_type IN (
    'OPERATION_STAGE_N_S',
    'OPERATION_STAGE_O1',
    'OPERATION_STAGE_O2',
    'OPERATION_ACCOUNT_PHONE'
  )),
  status varchar(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN (
    'PENDING',
    'QUEUED',
    'CLAIMED',
    'RECEIVED',
    'RETRYING',
    'COMPLETED',
    'FAILED'
  )),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  active_lease_id varchar(64),
  created_at timestamptz NOT NULL DEFAULT now(),
  queued_at timestamptz,
  claimed_at timestamptz,
  received_at timestamptz,
  completed_at timestamptz,
  failed_at timestamptz,
  last_error_code varchar(80),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (operation_id, task_type)
);

CREATE INDEX IF NOT EXISTS integration_operation_deliveries_operation_idx
  ON integration_operation_deliveries (operation_id, created_at ASC);

CREATE INDEX IF NOT EXISTS integration_operation_deliveries_owner_status_idx
  ON integration_operation_deliveries (owner_id, status);

CREATE INDEX IF NOT EXISTS integration_operation_deliveries_device_status_idx
  ON integration_operation_deliveries (device_id, status);

DROP TRIGGER IF EXISTS integration_operation_deliveries_set_updated_at ON integration_operation_deliveries;
CREATE TRIGGER integration_operation_deliveries_set_updated_at
  BEFORE UPDATE ON integration_operation_deliveries
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS integration_delivery_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES integration_operations(id) ON DELETE CASCADE,
  delivery_id uuid NOT NULL REFERENCES integration_operation_deliveries(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE RESTRICT,
  task_id varchar(160) NOT NULL UNIQUE,
  task_type varchar(40) NOT NULL CHECK (task_type IN (
    'OPERATION_STAGE_N_S',
    'OPERATION_STAGE_O1',
    'OPERATION_STAGE_O2',
    'OPERATION_ACCOUNT_PHONE'
  )),
  payload jsonb,
  status varchar(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DISPATCHED', 'CANCELLED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error varchar(200),
  dispatched_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS integration_delivery_outbox_pending_idx
  ON integration_delivery_outbox (next_attempt_at ASC, created_at ASC)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS integration_delivery_outbox_operation_idx
  ON integration_delivery_outbox (operation_id);

DROP TRIGGER IF EXISTS integration_delivery_outbox_set_updated_at ON integration_delivery_outbox;
CREATE TRIGGER integration_delivery_outbox_set_updated_at
  BEFORE UPDATE ON integration_delivery_outbox
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
