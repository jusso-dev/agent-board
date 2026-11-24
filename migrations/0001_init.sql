-- Cross-board index, agent registry, policies and usage. Board state lives in each BoardDO.

CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL,
  name TEXT NOT NULL,
  jurisdiction TEXT NOT NULL DEFAULT 'oc-hint',
  retention_days INTEGER NOT NULL DEFAULT 2555,
  created_by TEXT NOT NULL,
  created INTEGER NOT NULL
);

-- Mirror of BoardDO membership, used only to list boards a person can see.
CREATE TABLE IF NOT EXISTS board_members (
  board_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  role TEXT NOT NULL,
  PRIMARY KEY (board_id, principal)
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('internal', 'a2a', 'external')),
  card_url TEXT,
  card_hash TEXT,
  signing_key TEXT,
  transport TEXT NOT NULL DEFAULT 'http' CHECK (transport IN ('http', 'loopback')),
  scopes TEXT NOT NULL DEFAULT '{"boards":["*"],"tool_tags":["internal"]}',
  budgets TEXT NOT NULL DEFAULT '{"daily_tokens":200000,"daily_cost_usd":5,"daily_requests":500}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('active', 'pending', 'disabled', 'needs_review', 'paused')),
  created INTEGER NOT NULL
);

-- Access service token client id -> agent.
CREATE TABLE IF NOT EXISTS service_tokens (
  client_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id)
);

CREATE TABLE IF NOT EXISTS policies (
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  rules TEXT NOT NULL,
  applies_to TEXT NOT NULL DEFAULT '*',
  created_by TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (id, version)
);

CREATE TABLE IF NOT EXISTS agent_usage (
  agent_id TEXT NOT NULL,
  day TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, day)
);

-- Seed: one internal agent and one remote A2A agent (the bundled demo agent, reached over loopback).
INSERT OR IGNORE INTO agents (id, name, kind, card_url, transport, scopes, status, created) VALUES
  ('coder', 'Coder (internal)', 'internal', NULL, 'loopback',
   '{"boards":["*"],"tool_tags":["internal","external_write","email","deploy","spend"]}', 'active', 0),
  ('demo-remote', 'Demo remote agent (A2A)', 'a2a', 'loopback:/demo-agent/.well-known/agent-card.json', 'loopback',
   '{"boards":["*"],"tool_tags":[]}', 'active', 0);

INSERT OR IGNORE INTO policies (id, version, rules, applies_to, created_by, created) VALUES
  ('default', 1,
   '[{"id":"high-risk","match_tags":["deploy","spend"],"effect":"require_approval","risk":"high","approvers":2,"expires_in":86400},{"id":"gated","match_tags":["external_write","email"],"effect":"require_approval","risk":"low","approvers":1,"expires_in":86400}]',
   '*', 'system', 0);
