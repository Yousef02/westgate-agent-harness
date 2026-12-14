-- Every inbound email, stored before anything acts on it.
CREATE TABLE inbox (
  message_id   TEXT PRIMARY KEY,
  from_addr    TEXT NOT NULL,
  subject      TEXT NOT NULL,
  body         TEXT NOT NULL,
  in_reply_to  TEXT,
  received_at  INTEGER NOT NULL,
  case_id      TEXT,
  status       TEXT NOT NULL DEFAULT 'received'  -- received | dispatched
);

-- One per RFQ. Everything else hangs off it.
CREATE TABLE cases (
  id            TEXT PRIMARY KEY,
  customer      TEXT NOT NULL,
  subject       TEXT NOT NULL,
  status        TEXT NOT NULL,   -- open | quoted | ordered | closed | needs_human
  quote_number  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

-- One per piece of work. This is the table the sweep and the approval page read.
CREATE TABLE tasks (
  id          TEXT PRIMARY KEY,
  case_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  status      TEXT NOT NULL,     -- running | waiting | stale | done | failed
  waiting_on  TEXT,              -- agent | human | customer | vendor
  deadline    INTEGER,
  detail      TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX tasks_case ON tasks (case_id);
CREATE INDEX tasks_open ON tasks (status, deadline);

-- Append-only log of what happened, when, and by whom.
CREATE TABLE events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id  TEXT NOT NULL,
  at       INTEGER NOT NULL,
  actor    TEXT NOT NULL,        -- system | agent | human
  type     TEXT NOT NULL,
  detail   TEXT
);
CREATE INDEX events_case ON events (case_id, id);

-- A proposed action waiting for a person. Approving it sends an event to a workflow.
CREATE TABLE approvals (
  id           TEXT PRIMARY KEY,
  case_id      TEXT NOT NULL,
  kind         TEXT NOT NULL,    -- quote | vendor_order | question
  workflow     TEXT NOT NULL,    -- case | vendor
  instance_id  TEXT NOT NULL,
  event_type   TEXT NOT NULL,
  title        TEXT NOT NULL,
  payload      TEXT NOT NULL,    -- JSON
  status       TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | rejected
  note         TEXT,
  created_at   INTEGER NOT NULL,
  decided_at   INTEGER
);
CREATE INDEX approvals_status ON approvals (status, created_at);

CREATE TABLE quotes (
  id        TEXT PRIMARY KEY,
  case_id   TEXT NOT NULL,
  version   INTEGER NOT NULL,
  lines     TEXT NOT NULL,       -- JSON
  total     REAL NOT NULL,
  status    TEXT NOT NULL        -- proposed | sent | rejected
);

CREATE TABLE vendor_orders (
  id        TEXT PRIMARY KEY,
  case_id   TEXT NOT NULL,
  vendor    TEXT NOT NULL,
  lines     TEXT NOT NULL,       -- JSON
  total     REAL NOT NULL,
  status    TEXT NOT NULL        -- proposed | sent | rejected
);

-- Outgoing mail. The primary key is the idempotency key, so a retried send writes nothing.
CREATE TABLE outbox (
  key         TEXT PRIMARY KEY,
  case_id     TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  to_addr     TEXT NOT NULL,
  subject     TEXT NOT NULL,
  body        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX outbox_message ON outbox (message_id);

CREATE TABLE catalog (
  part_number  TEXT PRIMARY KEY,
  description  TEXT NOT NULL
);

CREATE TABLE vendor_prices (
  part_number  TEXT NOT NULL,
  vendor       TEXT NOT NULL,
  unit_cost    REAL NOT NULL,
  lead_days    INTEGER NOT NULL,
  PRIMARY KEY (part_number, vendor)
);
