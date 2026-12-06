CREATE TABLE IF NOT EXISTS github_connection (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  installation_id TEXT NOT NULL,
  account_login TEXT,
  account_type TEXT,
  app_slug TEXT,
  html_url TEXT,
  updated INTEGER NOT NULL
);
