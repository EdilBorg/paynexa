CREATE TABLE integration_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  api_key_id uuid NOT NULL REFERENCES api_keys(id) ON DELETE RESTRICT,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE RESTRICT,
  status varchar(24) NOT NULL DEFAULT 'WAITING_STAGE_1' CHECK (status IN ('WAITING_STAGE_1', 'WAITING_STAGE_2', 'WAITING_STAGE_3', 'COMPLETED', 'FAILED')),
  delivery_status varchar(20) NOT NULL DEFAULT 'ASSOCIATED' CHECK (delivery_status IN ('ASSOCIATED', 'QUEUED', 'FAILED')),
  delivery_attempts integer NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
  operational_data_encrypted bytea,
  operational_data_fingerprint bytea,
  operational_data_deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX integration_operations_owner_created_idx ON integration_operations (owner_id, created_at DESC);
CREATE INDEX integration_operations_owner_status_idx ON integration_operations (owner_id, status);
CREATE INDEX integration_operations_device_idx ON integration_operations (device_id, created_at DESC);

CREATE TABLE integration_operation_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES integration_operations(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  stage varchar(8) NOT NULL CHECK (stage IN ('STAGE_1', 'STAGE_2', 'STAGE_3')),
  idempotency_key varchar(128) NOT NULL,
  payload_fingerprint bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, stage, idempotency_key)
);

CREATE TABLE integration_operation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES integration_operations(id) ON DELETE CASCADE,
  stage varchar(8) NOT NULL CHECK (stage IN ('STAGE_1', 'STAGE_2', 'STAGE_3')),
  event_type varchar(40) NOT NULL,
  from_status varchar(24),
  to_status varchar(24),
  reason_code varchar(80),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX integration_operation_events_operation_idx ON integration_operation_events (operation_id, created_at ASC);

CREATE TABLE integration_operation_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES integration_operations(id) ON DELETE CASCADE,
  stage varchar(8) NOT NULL CHECK (stage IN ('STAGE_1', 'STAGE_2', 'STAGE_3')),
  attempt_number integer NOT NULL CHECK (attempt_number >= 1),
  outcome varchar(24) NOT NULL,
  failure_class varchar(24),
  reason_code varchar(80),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (operation_id, stage, attempt_number)
);

CREATE TRIGGER integration_operations_set_updated_at BEFORE UPDATE ON integration_operations
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
