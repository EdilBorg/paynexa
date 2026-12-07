CREATE TABLE IF NOT EXISTS devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  external_reference varchar(120) NOT NULL,
  display_name varchar(120) NOT NULL,
  status varchar(16) NOT NULL CHECK (status IN ('ACTIVE', 'REVOKED')),
  credential_hash varchar(64) NOT NULL UNIQUE,
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, external_reference)
);

CREATE INDEX IF NOT EXISTS devices_owner_created_idx ON devices (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS devices_status_idx ON devices (status);
