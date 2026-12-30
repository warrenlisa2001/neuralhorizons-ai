-- HALU agent: cases it opens, actions it proposes, and everything that happens to them.
-- Nothing in halu_actions leaves HALU until a person approves it.

CREATE TABLE IF NOT EXISTS halu_cases (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  case_key TEXT NOT NULL,              -- stable across runs: <code>|<order or record id>
  code TEXT NOT NULL,
  severity TEXT NOT NULL,
  department TEXT NOT NULL,
  owner_name TEXT,
  status TEXT NOT NULL CHECK (status IN ('awaiting_approval', 'in_progress', 'on_hold', 'check_closed', 'closed')),
  order_id TEXT,
  record_id TEXT,
  expected TEXT,
  actual TEXT,
  first_run_id TEXT NOT NULL,
  last_run_id TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  due_at TEXT,
  closed_at TEXT,
  closed_by TEXT,
  chase_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, case_key)
);
CREATE INDEX IF NOT EXISTS idx_halu_cases_status ON halu_cases(tenant_id, status, due_at);

CREATE TABLE IF NOT EXISTS halu_actions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('follow_up', 'chase', 'escalate')),
  department TEXT NOT NULL,
  recipient TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  case_ids TEXT NOT NULL,              -- JSON array
  drafted_by TEXT NOT NULL CHECK (drafted_by IN ('template', 'model')),
  status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('pending_approval', 'approved', 'sent', 'rejected')),
  decided_by TEXT,
  decided_at TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_halu_actions_status ON halu_actions(tenant_id, status, created_at);

-- Who owns each department's gaps. Set up per client.
CREATE TABLE IF NOT EXISTS halu_owners (
  tenant_id TEXT NOT NULL,
  department TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  owner_contact TEXT,
  escalation_contact TEXT,
  PRIMARY KEY (tenant_id, department)
);

CREATE TABLE IF NOT EXISTS halu_case_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  actor TEXT NOT NULL,                 -- 'halu' or a person's id
  event TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_halu_case_events ON halu_case_events(tenant_id, case_id, created_at);
