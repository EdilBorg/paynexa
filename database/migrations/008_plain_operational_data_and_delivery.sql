ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS operational_data jsonb;

ALTER TABLE integration_operations
  ADD COLUMN IF NOT EXISTS operational_data jsonb,
  ADD COLUMN IF NOT EXISTS delivery_stage varchar(40),
  ADD COLUMN IF NOT EXISTS delivery_status varchar(20) NOT NULL DEFAULT 'ASSOCIATED',
  ADD COLUMN IF NOT EXISTS delivery_phone varchar(20);

ALTER TABLE integration_operations
  DROP CONSTRAINT IF EXISTS integration_operations_delivery_status_check;

ALTER TABLE integration_operations
  ADD CONSTRAINT integration_operations_delivery_status_check
  CHECK (delivery_status IN ('ASSOCIATED', 'QUEUED', 'RECEIVED', 'COMPLETED', 'RETRYING', 'FAILED'));
