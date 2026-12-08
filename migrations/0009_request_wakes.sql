ALTER TABLE requests ADD COLUMN wake_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE requests ADD COLUMN wake_at INTEGER;
ALTER TABLE requests ADD COLUMN automatic_wakes INTEGER NOT NULL DEFAULT 0;

ALTER TABLE deliveries ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE deliveries ADD COLUMN sent_at INTEGER;

-- Successful legacy deliveries stored the delivery time plus the retry delay in next.
UPDATE deliveries SET sent_at=CASE
  WHEN attempts BETWEEN 1 AND 6 THEN next - (30000 << (attempts - 1))
  ELSE next
END WHERE state='sent';

CREATE INDEX deliveries_request_generation ON deliveries(request, generation);
