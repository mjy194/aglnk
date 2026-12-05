UPDATE requests
SET status = 'queued',
    ready = CAST(unixepoch('subsec') * 1000 AS INTEGER),
    updated = CAST(unixepoch('subsec') * 1000 AS INTEGER)
WHERE kind = 'task' AND status = 'review'
  AND EXISTS (SELECT 1 FROM clients WHERE id = requests.client AND role = 'gemini')
  AND NOT EXISTS (SELECT 1 FROM revoked WHERE client = requests.client);
