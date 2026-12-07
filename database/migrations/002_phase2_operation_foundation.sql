ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS idempotency_key varchar(128);

CREATE UNIQUE INDEX IF NOT EXISTS transactions_merchant_idempotency_uq
  ON transactions (merchant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS transaction_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  outcome varchar(32) NOT NULL CHECK (outcome IN ('SUCCESS', 'TRANSIENT_FAILURE', 'DEFINITIVE_FAILURE')),
  failure_class varchar(16) CHECK (failure_class IN ('TRANSIENT', 'DEFINITIVE')),
  reason_code varchar(80),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (transaction_id, attempt_number),
  CHECK ((outcome = 'SUCCESS' AND failure_class IS NULL) OR (outcome <> 'SUCCESS' AND failure_class IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS transaction_attempts_transaction_idx
  ON transaction_attempts (transaction_id, attempt_number);

CREATE TABLE IF NOT EXISTS transaction_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  event_type varchar(64) NOT NULL,
  from_status varchar(32),
  to_status varchar(32),
  reason_code varchar(80),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS transaction_events_transaction_created_idx
  ON transaction_events (transaction_id, created_at ASC);
