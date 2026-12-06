CREATE TABLE IF NOT EXISTS github_app (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  app_id TEXT NOT NULL,
  app_slug TEXT,
  app_name TEXT,
  html_url TEXT,
  private_key_enc TEXT NOT NULL,
  updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS github_settings_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL
);
INSERT OR IGNORE INTO github_settings_meta(id, version) VALUES(1, 1);
CREATE TABLE IF NOT EXISTS github_manifest_states (
  hash TEXT PRIMARY KEY,
  session_scope TEXT NOT NULL,
  status TEXT NOT NULL,
  settings_version INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
ALTER TABLE github_connection ADD COLUMN app_id TEXT;
