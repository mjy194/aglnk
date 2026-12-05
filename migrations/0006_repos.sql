CREATE TABLE repos (
  repo TEXT PRIMARY KEY,
  description TEXT,
  created INTEGER NOT NULL
);
INSERT OR IGNORE INTO repos(repo, description, created)
SELECT DISTINCT LOWER(repo), NULL, CAST(unixepoch('subsec') * 1000 AS INTEGER) FROM policy;
