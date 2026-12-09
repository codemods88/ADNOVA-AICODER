import { Database as SqliteDatabase } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * SQLite-backed store. The schema is written in portable SQL and the access
 * layer keeps queries parameterised so a PostgreSQL driver can be added
 * without touching call sites.
 */
export class Db {
  readonly raw: SqliteDatabase

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.raw = new SqliteDatabase(path, { create: true })
    this.raw.exec('PRAGMA journal_mode = WAL;')
    this.raw.exec('PRAGMA foreign_keys = ON;')
    this.raw.exec('PRAGMA busy_timeout = 5000;')
    this.migrate()
  }

  migrate(): void {
    runMigrations(this)
  }

  get<T>(sql: string, ...params: unknown[]): T | null {
    return (this.raw.query(sql).get(...(params as any[])) as T | null) ?? null
  }

  all<T>(sql: string, ...params: unknown[]): T[] {
    return this.raw.query(sql).all(...(params as any[])) as T[]
  }

  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } {
    const result = this.raw.query(sql).run(...(params as any[]))
    return {
      changes: Number(result.changes ?? 0),
      lastInsertRowid: Number(result.lastInsertRowid ?? 0),
    }
  }

  exec(sql: string): void {
    this.raw.exec(sql)
  }

  transaction<T>(fn: () => T): T {
    return this.raw.transaction(fn)()
  }

  close(): void {
    this.raw.close()
  }
}

export interface Migration {
  /** Must increase by one per change; recorded in PRAGMA user_version. */
  version: number
  name: string
  up(db: Db): void
}

/**
 * Forward-only schema history. Append a new entry for every schema change so
 * existing installs are upgraded on startup instead of relying on CREATE TABLE.
 */
const MIGRATIONS: Migration[] = [
  { version: 1, name: 'baseline schema', up: (db) => db.exec(SCHEMA) },
  {
    version: 2,
    name: 'per-project secrets',
    up: (db) =>
      db.exec(`
CREATE TABLE IF NOT EXISTS project_secrets (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, name)
);
`),
  },
  {
    version: 3,
    name: 'per-user monthly budgets',
    up: (db) =>
      db.exec(`
ALTER TABLE plans ADD COLUMN monthly_budget_usd REAL NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS user_budgets (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  monthly_limit_usd REAL,
  period_start INTEGER,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);
`),
  },
  {
    version: 4,
    name: 'daily budget burst limits',
    up: (db) => db.exec('ALTER TABLE user_budgets ADD COLUMN daily_limit_usd REAL;'),
  },
  {
    version: 5,
    name: 'budget reservations',
    up: (db) =>
      db.exec(`
CREATE TABLE IF NOT EXISTS budget_reservations (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  amount_usd REAL NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, run_id)
);
CREATE INDEX IF NOT EXISTS idx_budget_reservations_created ON budget_reservations(created_at);
`),
  },
  {
    version: 6,
    name: 'budget block events',
    up: (db) =>
      db.exec(`
CREATE TABLE IF NOT EXISTS budget_blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  window_kind TEXT NOT NULL,
  model_id TEXT,
  limit_usd REAL NOT NULL,
  spent_usd REAL NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_budget_blocks_at ON budget_blocks(at);
`),
  },
  {
    version: 7,
    name: 'budget alerts',
    up: (db) =>
      db.exec(`
CREATE TABLE IF NOT EXISTS budget_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  window_kind TEXT NOT NULL,
  period_key TEXT NOT NULL,
  threshold INTEGER NOT NULL,
  limit_usd REAL NOT NULL,
  spent_usd REAL NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, window_kind, period_key, threshold)
);
CREATE INDEX IF NOT EXISTS idx_budget_alerts_created ON budget_alerts(created_at);
`),
  },
  {
    version: 8,
    name: 'budget history and blocked runs',
    up: (db) =>
      db.exec(`
CREATE TABLE IF NOT EXISTS budget_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  window_kind TEXT NOT NULL,
  before_limit_usd REAL,
  after_limit_usd REAL,
  actor_id TEXT,
  reason TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_budget_history_user ON budget_history(user_id, at);
ALTER TABLE budget_blocks ADD COLUMN run_id TEXT;
ALTER TABLE budget_blocks ADD COLUMN source TEXT NOT NULL DEFAULT 'call';
`),
  },

  {
    version: 9,
    name: 'personal providers and independent budgets',
    up: (db) =>
      db.exec(`
ALTER TABLE providers ADD COLUMN owner_id TEXT;
CREATE INDEX IF NOT EXISTS idx_providers_owner ON providers(owner_id);
ALTER TABLE user_budgets ADD COLUMN personal_monthly_limit_usd REAL;
ALTER TABLE user_budgets ADD COLUMN personal_daily_limit_usd REAL;
`),
  },
  {
    version: 10,
    name: 'per-run limits',
    up: (db) =>
      db.exec(`
ALTER TABLE agent_runs ADD COLUMN max_cost_usd REAL DEFAULT 0;
ALTER TABLE agent_runs ADD COLUMN max_tokens INTEGER DEFAULT 0;
ALTER TABLE agent_runs ADD COLUMN max_steps INTEGER DEFAULT 12;
ALTER TABLE agent_runs ADD COLUMN max_duration_ms INTEGER DEFAULT 600000;
`),
  },
  {
    version: 11,
    name: 'api token scopes and expiration',
    up: (db) =>
      db.exec(`
ALTER TABLE api_tokens ADD COLUMN scopes_json TEXT NOT NULL DEFAULT '["all"]';
ALTER TABLE api_tokens ADD COLUMN expires_at INTEGER;
`),
  },
  {
    version: 11,
    name: 'api token scopes and expiration',
    up: (db) =>
      db.exec(`
ALTER TABLE api_tokens ADD COLUMN scopes_json TEXT NOT NULL DEFAULT '["all"]';
ALTER TABLE api_tokens ADD COLUMN expires_at INTEGER;
`),
  },
  {
    version: 12,
    name: 'agent activity persistence',
    up: (db) =>
      db.exec(`
CREATE TABLE IF NOT EXISTS agent_activity (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  activity_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_activity_run ON agent_activity(run_id);
`),
  },
  {
    version: 13,
    name: 'agent activity text ids',
    up: (db) =>
      db.exec(`
ALTER TABLE agent_activity RENAME TO agent_activity_legacy;
CREATE TABLE agent_activity (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  activity_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
INSERT INTO agent_activity (id, conversation_id, run_id, activity_json, created_at)
  SELECT 'act_' || id, conversation_id, run_id, activity_json, created_at FROM agent_activity_legacy;
DROP TABLE agent_activity_legacy;
CREATE INDEX IF NOT EXISTS idx_agent_activity_run ON agent_activity(run_id);
`),
  },
]

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version

/**
 * Applies pending migrations in version order and records progress in
 * PRAGMA user_version. Each migration runs in its own transaction, so a failed
 * one leaves the database at the previous version.
 */
export function runMigrations(db: Db, migrations: Migration[] = MIGRATIONS): number {
  const row = db.raw.query('PRAGMA user_version').get() as { user_version?: number } | null
  let current = Number(row?.user_version ?? 0)
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (migration.version <= current) continue
    db.transaction(() => {
      migration.up(db)
      db.exec(`PRAGMA user_version = ${Math.trunc(migration.version)}`)
    })
    current = migration.version
  }
  return current
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  plan TEXT NOT NULL DEFAULT 'free',
  created_at INTEGER NOT NULL,
  last_login_at INTEGER,
  disabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  template TEXT NOT NULL DEFAULT 'empty',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  settings_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id);

CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'viewer',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'Conversation',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT,
  task TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL,
  subtasks_json TEXT NOT NULL DEFAULT '[]',
  usage_json TEXT NOT NULL DEFAULT '{}',
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_runs_project ON agent_runs(project_id, created_at);

CREATE TABLE IF NOT EXISTS agent_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_events_run ON agent_events(run_id, id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key_enc TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  models_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  project_id TEXT,
  run_id TEXT,
  model_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_events(user_id, at);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  monthly_price_gbp REAL NOT NULL DEFAULT 0,
  daily_token_limit INTEGER NOT NULL DEFAULT 200000,
  allowed_models_json TEXT NOT NULL DEFAULT '[]',
  features_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES plans(id),
  status TEXT NOT NULL DEFAULT 'active',
  started_at INTEGER NOT NULL,
  renews_at INTEGER
);

CREATE TABLE IF NOT EXISTS ad_campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  advertiser TEXT NOT NULL,
  slot TEXT NOT NULL DEFAULT 'sidebar',
  body TEXT NOT NULL,
  url TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  starts_at INTEGER,
  ends_at INTEGER,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  budget_gbp REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ad_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id TEXT NOT NULL,
  type TEXT NOT NULL,
  user_hash TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ad_events_campaign ON ad_events(campaign_id, at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  ip TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_logs(at);

CREATE TABLE IF NOT EXISTS preview_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  port INTEGER NOT NULL,
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  stopped_at INTEGER
);

CREATE TABLE IF NOT EXISTS project_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'doc',
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_project ON artifacts(project_id, created_at);

CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  account TEXT,
  token_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, kind)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`
