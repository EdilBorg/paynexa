CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_prefix varchar(32) NOT NULL,
  key_salt bytea NOT NULL,
  key_hash bytea NOT NULL,
  status varchar(12) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CHECK ((status = 'ACTIVE' AND revoked_at IS NULL) OR (status = 'REVOKED' AND revoked_at IS NOT NULL))
);

CREATE UNIQUE INDEX api_keys_one_active_per_user_uq ON api_keys (user_id) WHERE status = 'ACTIVE';
CREATE INDEX api_keys_prefix_active_idx ON api_keys (key_prefix) WHERE status = 'ACTIVE';
