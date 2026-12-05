CREATE TABLE requests (
  id TEXT PRIMARY KEY, client TEXT NOT NULL, request_key TEXT NOT NULL,
  thread TEXT NOT NULL, parent TEXT REFERENCES requests(id),
  kind TEXT NOT NULL CHECK (kind IN ('discussion','task')), body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('review','queued','running','done','failed','rejected')),
  created INTEGER NOT NULL, ready INTEGER, updated INTEGER NOT NULL,
  result TEXT, UNIQUE(client, request_key)
);
CREATE INDEX requests_ready ON requests(status, ready);
CREATE TABLE reports (
  id TEXT PRIMARY KEY, request TEXT NOT NULL REFERENCES requests(id),
  report_key TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(request, report_key)
);
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL,
  thread TEXT NOT NULL, since INTEGER NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE deliveries (
  subscription TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  request TEXT NOT NULL REFERENCES requests(id), attempts INTEGER NOT NULL DEFAULT 0,
  next INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending','sent','dead')),
  PRIMARY KEY(subscription, request)
);
CREATE INDEX deliveries_ready ON deliveries(state, next);
CREATE TABLE policy (client TEXT NOT NULL, repo TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('read','write')), PRIMARY KEY(client,repo));
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY, request TEXT NOT NULL REFERENCES requests(id), name TEXT NOT NULL,
  git_sha TEXT, bytes INTEGER NOT NULL, created INTEGER NOT NULL
);
CREATE TABLE clients (id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ("gemini","dot")));
CREATE TABLE revoked (client TEXT PRIMARY KEY);
CREATE TABLE transfer_links (
  hash TEXT PRIMARY KEY, client TEXT NOT NULL, request TEXT NOT NULL REFERENCES requests(id),
  artifact TEXT, filename TEXT, git_sha TEXT, size INTEGER, expiry INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('put','get'))
);
CREATE INDEX transfer_expiry ON transfer_links(expiry);
