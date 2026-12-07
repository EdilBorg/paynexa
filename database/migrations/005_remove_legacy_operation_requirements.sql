-- New operation intake no longer writes reference, amount or currency.
-- Keep the legacy columns and existing values for historical compatibility;
-- make them nullable so new records can use the defined operational contract.
ALTER TABLE transactions
  ALTER COLUMN reference DROP NOT NULL,
  ALTER COLUMN amount DROP NOT NULL,
  ALTER COLUMN currency DROP NOT NULL;
