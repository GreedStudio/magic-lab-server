-- One cumulative row per page load and retry. No foreign key to users:
-- a failed WebGL check can precede the first account request.
CREATE TABLE startup_attempts (
  session_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  source TEXT NOT NULL,
  version TEXT NOT NULL,
  device TEXT NOT NULL,
  browser TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  elapsed_ms INTEGER NOT NULL,
  marks TEXT NOT NULL,
  metrics TEXT NOT NULL,
  PRIMARY KEY(session_key,attempt)
);
CREATE INDEX startup_retention ON startup_attempts(first_seen);
