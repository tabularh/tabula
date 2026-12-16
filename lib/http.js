import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { db } from './db.js';

export const send = (res, status, obj) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(obj));
};

export const url = (req) => new URL(req.url, 'http://x');

export async function body(req) {
  try {
    if (req.body !== undefined) return req.body;
  } catch {
    return {};
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

// Returns true when the request was a preflight and has been answered.
export function cors(req, res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'authorization, content-type, mcp-protocol-version, mcp-session-id');
  res.setHeader('access-control-allow-methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  if (req.method !== 'OPTIONS') return false;
  res.statusCode = 204;
  res.end();
  return true;
}

const hash = (key) => createHash('sha256').update(key).digest('hex');

// Invite codes look like TAB-7K2M-9QXD: no 0/O or 1/I, so they survive being typed from a DM.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const chunk = () => [...randomBytes(4)].map((b) => ALPHABET[b % 32]).join('');
export async function mintInvite({ handle = '', owner = null } = {}) {
  const q = await db();
  const code = `TAB-${chunk()}-${chunk()}`;
  await q('INSERT INTO invites(code, handle, owner) VALUES($1, $2, $3)', [code, handle, owner]);
  return code;
}

export const INVITES_PER_USER = 2;

// Early access: an unused invite code is needed to create a memory space.
// Only the key's hash is stored, so the key can't be recovered from the database.
export async function createUser(code) {
  const q = await db();
  code = String(code || '').trim().toUpperCase();
  const id = randomUUID();
  const key = 'tb_' + randomBytes(24).toString('base64url');
  await q('INSERT INTO users(id, key_hash) VALUES($1, $2)', [id, hash(key)]);
  // Claiming is a single UPDATE, so two people racing for one code can't both win.
  const claimed = await q('UPDATE invites SET used_by = $1, used_at = now() WHERE code = $2 AND used_by IS NULL RETURNING code', [id, code]);
  if (!claimed.rows.length) {
    await q('DELETE FROM users WHERE id = $1', [id]);
    return null;
  }
  for (let i = 0; i < INVITES_PER_USER; i++) await mintInvite({ owner: id });
  return key;
}

// A key for one app, so a lost laptop can be cut off without breaking everything else. Shown once, stored hashed.
export async function mintAppKey(uid, label) {
  const q = await db();
  const key = 'tb_' + randomBytes(24).toString('base64url');
  const r = await q('INSERT INTO app_keys(user_id, label, key_hash) VALUES($1, $2, $3) RETURNING id', [uid, label, hash(key)]);
  return { id: r.rows[0].id, key };
}

export const isAdmin = (req) => {
  const want = process.env.ADMIN_KEY;
  const got = (req.headers.authorization || '').match(/^Bearer\s+(\S+)/i)?.[1];
  return Boolean(want && got && want.length === got.length && timingSafeEqual(Buffer.from(want), Buffer.from(got)));
};

// Key can arrive as a Bearer header, a ?key= param, or the /mcp/<key> path,
// because some chat apps only let the user paste a URL.
// The main key opens everything. An app key only reaches the memory (MCP and /v1), never the dashboard,
// and it names the app, so saves are labelled even when the URL has no ?agent=.
export async function authUser(req, { appKeys = false } = {}) {
  const u = url(req);
  const bearer = (req.headers.authorization || '').match(/^Bearer\s+(\S+)/i)?.[1];
  const inPath = u.pathname.match(/\/mcp\/(tb_[\w-]+)/)?.[1];
  const key = bearer || u.searchParams.get('key') || req.query?.key || inPath;
  if (!key || !key.startsWith('tb_')) return null;
  const q = await db();
  const h = hash(key);
  const r = await q('SELECT id FROM users WHERE key_hash = $1', [h]);
  if (r.rows[0]) return r.rows[0];
  if (!appKeys) return null;
  const a = await q('UPDATE app_keys SET last_used = now() WHERE key_hash = $1 AND revoked_at IS NULL RETURNING user_id, label', [h]);
  return a.rows[0] ? { id: a.rows[0].user_id, app: a.rows[0].label } : null;
}
