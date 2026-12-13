// One query function for two backends: real Postgres when DATABASE_URL is set,
// embedded PGlite otherwise (local dev and tests). Same SQL runs on both.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id uuid PRIMARY KEY,
  key_hash text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS memories(
  id serial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project text NOT NULL DEFAULT '',
  kind text NOT NULL,
  content text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  source text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
);
CREATE INDEX IF NOT EXISTS memories_scope ON memories(user_id, project, kind, status);
CREATE INDEX IF NOT EXISTS memories_tsv ON memories USING GIN(tsv);
`;

// Added after v1. Each runs on its own so one missing feature (pgvector) never blocks the rest.
const UPGRADES = [
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS score int NOT NULL DEFAULT 0`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS expires_at timestamptz`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'agent'`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS held_reason text`,
  `CREATE TABLE IF NOT EXISTS seen(user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, agent text NOT NULL, project text NOT NULL, seen_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id, agent, project))`,
  `CREATE TABLE IF NOT EXISTS rate(k text PRIMARY KEY, n int NOT NULL, reset_at timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS waitlist(handle text PRIMARY KEY, apps text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'waiting', created_at timestamptz NOT NULL DEFAULT now(), invited_at timestamptz)`,
  `CREATE TABLE IF NOT EXISTS invites(code text PRIMARY KEY, handle text NOT NULL DEFAULT '', owner uuid REFERENCES users(id) ON DELETE CASCADE, used_by uuid REFERENCES users(id) ON DELETE SET NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`,
];
const VECTOR = [`CREATE EXTENSION IF NOT EXISTS vector`, `ALTER TABLE memories ADD COLUMN IF NOT EXISTS embedding vector(768)`];

async function upgrade(q, withVector) {
  for (const sql of UPGRADES) await q(sql);
  q.vector = false;
  if (!withVector) return;
  try {
    for (const sql of VECTOR) await q(sql);
    q.vector = true;
  } catch (err) {
    console.error('pgvector unavailable, search stays keyword-only:', err.message);
  }
}

let ready;

async function open() {
  const conn = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (conn) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: conn, max: 3 });
    await pool.query(SCHEMA);
    const q = (text, params) => pool.query(text, params);
    await upgrade(q, true);
    return q;
  }
  if (process.env.VERCEL) throw new Error('NO_DATABASE');
  // Name kept in a variable so the Vercel bundler doesn't ship the dev database.
  const mod = '@electric-sql/pglite';
  const { PGlite } = await import(mod);
  const db = new PGlite(process.env.PGLITE_DIR || undefined);
  await db.exec(SCHEMA);
  const q = (text, params) => db.query(text, params);
  await upgrade(q, false);
  return q;
}

export function db() {
  ready ??= open().catch((err) => {
    ready = undefined; // allow a retry once the database is connected
    throw err;
  });
  return ready;
}
