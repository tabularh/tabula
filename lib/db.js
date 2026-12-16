// One query function for two backends: real Postgres when DATABASE_URL is set,
// embedded PGlite otherwise (local dev and tests). Same SQL runs on both.

// Bump this whenever SETUP changes. A server that finds this version already recorded skips setup entirely,
// so a cold start costs one small query instead of running every statement again.
const VERSION = '7';

const SETUP = [
  `CREATE TABLE IF NOT EXISTS users(id uuid PRIMARY KEY, key_hash text UNIQUE NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS memories(
     id serial PRIMARY KEY,
     user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     project text NOT NULL DEFAULT '',
     kind text NOT NULL,
     content text NOT NULL,
     status text NOT NULL DEFAULT 'active',
     source text NOT NULL DEFAULT '',
     created_at timestamptz NOT NULL DEFAULT now(),
     updated_at timestamptz NOT NULL DEFAULT now(),
     tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED)`,
  `CREATE INDEX IF NOT EXISTS memories_scope ON memories(user_id, project, kind, status)`,
  `CREATE INDEX IF NOT EXISTS memories_tsv ON memories USING GIN(tsv)`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS score int NOT NULL DEFAULT 0`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS expires_at timestamptz`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'agent'`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS held_reason text`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS conflict_with int`,
  `CREATE TABLE IF NOT EXISTS seen(user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, agent text NOT NULL, project text NOT NULL, seen_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id, agent, project))`,
  `CREATE TABLE IF NOT EXISTS rate(k text PRIMARY KEY, n int NOT NULL, reset_at timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS waitlist(handle text PRIMARY KEY, apps text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'waiting', created_at timestamptz NOT NULL DEFAULT now(), invited_at timestamptz)`,
  `CREATE TABLE IF NOT EXISTS invites(code text PRIMARY KEY, handle text NOT NULL DEFAULT '', owner uuid REFERENCES users(id) ON DELETE CASCADE, used_by uuid REFERENCES users(id) ON DELETE SET NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`,
  // A ready-made brief per project, rebuilt only after something changes. Reads far outnumber writes.
  `CREATE TABLE IF NOT EXISTS briefs(user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, k text NOT NULL, body text NOT NULL, valid_until timestamptz, PRIMARY KEY(user_id, k))`,
  `CREATE TABLE IF NOT EXISTS meta(k text PRIMARY KEY, v text NOT NULL)`,
  // v7: plans, per-app keys, history, shared projects, brief links, packs, payments.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS pro_until timestamptz`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet text`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS author uuid`,
  `CREATE TABLE IF NOT EXISTS app_keys(id serial PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, label text NOT NULL, key_hash text UNIQUE NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), last_used timestamptz, revoked_at timestamptz)`,
  `CREATE TABLE IF NOT EXISTS versions(id serial PRIMARY KEY, memory_id int NOT NULL, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, content text NOT NULL, by text NOT NULL DEFAULT '', at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS versions_mem ON versions(memory_id)`,
  `CREATE TABLE IF NOT EXISTS shares(owner uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, project text NOT NULL, member uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(owner, project, member))`,
  `CREATE TABLE IF NOT EXISTS share_codes(code text PRIMARY KEY, owner uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, project text NOT NULL, used_by uuid, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS links(token text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, project text NOT NULL, expires_at timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false, views int NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS packs(slug text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, title text NOT NULL, items text NOT NULL, imports int NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS payments(tx text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, token text NOT NULL, amount text NOT NULL, usd numeric NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
];

// Search by meaning. Stored at half precision, which halves the space each memory takes with almost no loss in quality.
const VECTOR = [
  `CREATE EXTENSION IF NOT EXISTS vector`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS embedding halfvec(768)`,
  `DO $$ BEGIN
     IF (SELECT udt_name FROM information_schema.columns WHERE table_name = 'memories' AND column_name = 'embedding') = 'vector' THEN
       ALTER TABLE memories ALTER COLUMN embedding TYPE halfvec(768) USING embedding::halfvec(768);
     END IF;
   END $$`,
  `CREATE INDEX IF NOT EXISTS memories_embedding ON memories USING hnsw (embedding halfvec_cosine_ops)`,
];

async function setup(q) {
  try {
    const m = Object.fromEntries((await q(`SELECT k, v FROM meta WHERE k IN ('schema', 'vector')`)).rows.map((r) => [r.k, r.v]));
    if (m.schema === VERSION) { q.vector = m.vector === '1'; return; }
  } catch { /* first run: the meta table doesn't exist yet */ }
  for (const sql of SETUP) await q(sql);
  q.vector = true;
  try {
    for (const sql of VECTOR) await q(sql);
  } catch (err) {
    q.vector = false;
    console.error('pgvector unavailable, search stays keyword-only:', err.message);
  }
  await q(`INSERT INTO meta(k, v) VALUES('schema', $1), ('vector', $2) ON CONFLICT(k) DO UPDATE SET v = EXCLUDED.v`, [VERSION, q.vector ? '1' : '0']);
}

let ready;

async function open() {
  const conn = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  let q;
  if (conn) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: conn, max: 3 });
    q = (text, params) => pool.query(text, params);
  } else {
    if (process.env.VERCEL) throw new Error('NO_DATABASE');
    // Names kept in variables so the Vercel bundler doesn't ship the dev database.
    const mod = '@electric-sql/pglite', ext = '@electric-sql/pglite-pgvector';
    const { PGlite } = await import(mod);
    const extensions = await import(ext).then((m) => ({ vector: m.vector }), () => ({}));
    const local = new PGlite({ dataDir: process.env.PGLITE_DIR || undefined, extensions });
    q = (text, params) => local.query(text, params);
  }
  // Counts round trips to the database, so tests can check that hot paths stay cheap.
  const counted = (text, params) => { counted.count++; return q(text, params); };
  counted.count = 0;
  await setup(counted);
  return counted;
}

export function db() {
  ready ??= open().catch((err) => {
    ready = undefined; // allow a retry once the database is connected
    throw err;
  });
  return ready;
}
