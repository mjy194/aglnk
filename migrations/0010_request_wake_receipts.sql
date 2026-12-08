ALTER TABLE requests ADD COLUMN wake_sent_at INTEGER;

UPDATE requests AS r SET wake_sent_at=(
  SELECT MIN(d.sent_at) FROM deliveries d
  WHERE d.request=r.id AND d.generation=r.wake_generation AND d.state='sent'
) WHERE r.status='queued';
