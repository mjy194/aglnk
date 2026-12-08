-- Older Workers recorded success in deliveries without updating the request.
-- Generation zero also accepts the legacy format that stored delivery time as next minus backoff.
CREATE TRIGGER record_wake_delivery_receipt
AFTER UPDATE OF state ON deliveries
WHEN NEW.state='sent' AND (NEW.sent_at IS NOT NULL OR NEW.generation=0)
BEGIN
  UPDATE requests SET wake_sent_at=(
    SELECT COALESCE(MIN(wake_sent_at,receipt),receipt) FROM (
      SELECT COALESCE(NEW.sent_at,NEW.next - CASE
        WHEN NEW.attempts BETWEEN 1 AND 6 THEN (30000 << (NEW.attempts - 1))
        ELSE 0
      END) AS receipt
    )
  ) WHERE id=NEW.request AND wake_generation=NEW.generation AND status='queued';
END;

-- Replay receipts recorded after the previous backfill and before this trigger was installed.
UPDATE deliveries SET state='sent' WHERE state='sent' AND EXISTS(
  SELECT 1 FROM requests r WHERE r.id=deliveries.request AND r.status='queued'
  AND r.wake_generation=deliveries.generation
);
