CREATE TABLE admin_sessions (
  hash TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL,
  exp INTEGER NOT NULL,
  abs_exp INTEGER NOT NULL,
  revoked INTEGER
);
CREATE INDEX admin_sessions_exp ON admin_sessions(exp);
