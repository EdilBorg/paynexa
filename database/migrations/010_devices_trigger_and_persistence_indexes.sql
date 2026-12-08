DROP TRIGGER IF EXISTS devices_set_updated_at ON devices;
CREATE TRIGGER devices_set_updated_at
  BEFORE UPDATE ON devices
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE INDEX IF NOT EXISTS integration_operation_requests_operation_idx
  ON integration_operation_requests (operation_id);

CREATE INDEX IF NOT EXISTS integration_operation_attempts_operation_idx
  ON integration_operation_attempts (operation_id, stage, attempt_number);

CREATE INDEX IF NOT EXISTS integration_delivery_outbox_delivery_idx
  ON integration_delivery_outbox (delivery_id);
