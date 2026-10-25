-- The license service of Moss: the first schema.
-- D1 holds accounts, sign-in requests, sessions, the audit events and the rate counts.
-- It never holds the license key. It holds only the SHA-256 of each link token,
-- poll secret and session, so a leak of D1 gives no way to sign in.

-- One row per account. An admin account can never be blocked: the CHECK says so too.
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL CHECK (plan IN ('pro', 'team', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked')),
  created_at TEXT NOT NULL,
  last_seen TEXT,
  license_expires_at TEXT,
  CHECK (NOT (plan = 'admin' AND status = 'blocked'))
);

-- One row per sign-in. token_hash is NULL when no email was sent (an unknown email).
-- Times in milliseconds since 1970.
CREATE TABLE signin_requests (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  app_id TEXT NOT NULL,
  token_hash TEXT,
  poll_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  done_at INTEGER
);

-- One row per session. The key is the SHA-256 of the session token, in hex.
CREATE TABLE sessions (
  hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id),
  app_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_account ON sessions (account_id);

-- The audit events, in a hash chain. Each hash covers the hash before it.
-- meta is JSON with names and numbers only.
CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  account TEXT,
  type TEXT NOT NULL,
  meta TEXT NOT NULL,
  prev TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE
);
CREATE INDEX events_type ON events (type, seq);
CREATE INDEX events_account ON events (account, seq);

-- The rate counts. The key is a scope and a salted SHA-256, never a plain IP or email.
CREATE TABLE rate (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  locked_until INTEGER,
  expires_at INTEGER NOT NULL
);

-- One random salt per day (UTC) for the rate keys. The daily clean-up drops old ones.
CREATE TABLE salts (
  day TEXT PRIMARY KEY,
  salt TEXT NOT NULL
);
