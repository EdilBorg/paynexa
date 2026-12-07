ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS operational_data_encrypted bytea,
  ADD COLUMN IF NOT EXISTS operational_data_fingerprint bytea,
  ADD COLUMN IF NOT EXISTS operational_data_deleted_at timestamptz;
