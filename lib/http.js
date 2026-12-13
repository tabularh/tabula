import { createHash, randomBytes, randomUUID } from 'node:crypto';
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

// Only the hash is stored, so the key can't be recovered from the database.
export async function createUser() {
  const q = await db();
  const key = 'tb_' + randomBytes(24).toString('base64url');
  await q('INSERT INTO users(id, key_hash) VALUES($1, $2)', [randomUUID(), hash(key)]);
  return key;
}

// Key can arrive as a Bearer header, a ?key= param, or the /mcp/<key> path,
// because some chat apps only let the user paste a URL.
export async function authUser(req) {
  const u = url(req);
  const bearer = (req.headers.authorization || '').match(/^Bearer\s+(\S+)/i)?.[1];
  const inPath = u.pathname.match(/\/mcp\/(tb_[\w-]+)/)?.[1];
  const key = bearer || u.searchParams.get('key') || req.query?.key || inPath;
  if (!key || !key.startsWith('tb_')) return null;
  const q = await db();
  const r = await q('SELECT id FROM users WHERE key_hash = $1', [hash(key)]);
  return r.rows[0] || null;
}
