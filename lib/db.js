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

let ready;

async function open() {
  const conn = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (conn) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: conn, max: 3 });
    await pool.query(SCHEMA);
    return (text, params) => pool.query(text, params);
  }
  if (process.env.VERCEL) throw new Error('NO_DATABASE');
  // Name kept in a variable so the Vercel bundler doesn't ship the dev database.
  const mod = '@electric-sql/pglite';
  const { PGlite } = await import(mod);
  const db = new PGlite(process.env.PGLITE_DIR || undefined);
  await db.exec(SCHEMA);
  return (text, params) => db.query(text, params);
}

export function db() {
  ready ??= open().catch((err) => {
    ready = undefined; // allow a retry once the database is connected
    throw err;
  });
  return ready;
}
