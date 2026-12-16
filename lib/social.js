import { randomBytes } from 'node:crypto';
import { encode } from '@toon-format/toon';
import { db } from './db.js';
import { KINDS, remember, resume, risk, slug } from './store.js';
import { limits } from './plans.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const chunk = () => [...randomBytes(4)].map((b) => ALPHABET[b % 32]).join('');
const token = (p) => p + randomBytes(18).toString('base64url');

// Shared projects. The owner makes a one-time code, a teammate pastes it, and from then on
// both people's agents read and write the same project. It stays in the owner's memory.
export async function shareCode(uid, project) {
  project = slug(project);
  if (!project) return { error: 'Pick a project to share.' };
  const q = await db();
  const { teammates } = await limits(uid);
  const n = (await q('SELECT count(*)::int AS n FROM shares WHERE owner = $1 AND project = $2', [uid, project])).rows[0].n;
  if (n >= teammates) return { error: `This plan shares a project with up to ${teammates} ${teammates === 1 ? 'teammate' : 'teammates'}.` };
  const code = `TBS-${chunk()}-${chunk()}`;
  await q('INSERT INTO share_codes(code, owner, project) VALUES($1, $2, $3)', [code, uid, project]);
  return { code, project };
}
export async function joinShare(uid, code) {
  const q = await db();
  code = String(code || '').trim().toUpperCase();
  const c = (await q('SELECT owner, project FROM share_codes WHERE code = $1 AND used_by IS NULL', [code])).rows[0];
  if (!c) return { error: 'That share code is not valid or has been used.' };
  if (c.owner === uid) return { error: 'That is your own project.' };
  if ((await q('SELECT 1 FROM memories WHERE user_id = $1 AND project = $2 LIMIT 1', [uid, c.project])).rows.length) {
    return { error: `You already have a project called "${c.project}". Rename yours first, then join.` };
  }
  const won = await q('UPDATE share_codes SET used_by = $1 WHERE code = $2 AND used_by IS NULL RETURNING code', [uid, code]);
  if (!won.rows.length) return { error: 'That share code has just been used.' };
  await q('INSERT INTO shares(owner, project, member) VALUES($1, $2, $3) ON CONFLICT DO NOTHING', [c.owner, c.project, uid]);
  await q('DELETE FROM briefs WHERE user_id = $1 OR user_id = $2', [uid, c.owner]);
  return { project: c.project };
}
export async function sharesFor(uid) {
  const q = await db();
  const owned = (await q('SELECT project, member, created_at FROM shares WHERE owner = $1 ORDER BY project, created_at', [uid])).rows;
  const joined = (await q('SELECT project, owner, created_at FROM shares WHERE member = $1 ORDER BY created_at', [uid])).rows;
  return {
    owned: owned.map((s) => ({ project: s.project, member: s.member.slice(0, 8), member_id: s.member, since: s.created_at })),
    joined: joined.map((s) => ({ project: s.project, owner: s.owner.slice(0, 8), since: s.created_at })),
  };
}
// The owner removes a teammate, or a teammate leaves.
export async function unshare(uid, project, member) {
  const q = await db();
  project = slug(project);
  const r = member
    ? await q('DELETE FROM shares WHERE owner = $1 AND project = $2 AND member = $3 RETURNING member', [uid, project, member])
    : await q('DELETE FROM shares WHERE member = $1 AND project = $2 RETURNING owner', [uid, project]);
  await q('DELETE FROM briefs WHERE user_id = $1', [uid]);
  return r.rows.length > 0;
}

// Brief links: a read-only, expiring link any AI can open, so it works with apps that can't connect over MCP.
export async function createLink(uid, project, days = 7) {
  project = slug(project);
  if (!project) return { error: 'Pick a project.' };
  const q = await db();
  const { links } = await limits(uid);
  const n = (await q('SELECT count(*)::int AS n FROM links WHERE user_id = $1 AND NOT revoked AND expires_at > now()', [uid])).rows[0].n;
  if (n >= links) return { error: `This plan has up to ${links} live brief links. Revoke one first.` };
  days = Math.min(Math.max(Number(days) || 7, 1), 30);
  const t = token('tbl_');
  await q(`INSERT INTO links(token, user_id, project, expires_at) VALUES($1, $2, $3, now() + ($4::int || ' days')::interval)`, [t, uid, project, days]);
  return { token: t, project, days };
}
export async function listLinks(uid) {
  const q = await db();
  return (await q('SELECT token, project, expires_at, views, created_at FROM links WHERE user_id = $1 AND NOT revoked AND expires_at > now() ORDER BY created_at DESC', [uid])).rows;
}
export async function revokeLink(uid, t) {
  const q = await db();
  return (await q('UPDATE links SET revoked = true WHERE user_id = $1 AND token = $2 RETURNING token', [uid, t])).rows.length > 0;
}
export async function readLink(t) {
  const q = await db();
  const l = (await q('UPDATE links SET views = views + 1 WHERE token = $1 AND NOT revoked AND expires_at > now() RETURNING user_id, project, expires_at', [String(t || '')])).rows[0];
  if (!l) return null;
  const brief = await resume(l.user_id, { project: l.project, peek: true });
  return { project: l.project, expires_at: l.expires_at, brief: typeof brief === 'string' ? brief : encode(brief) };
}

// Memory packs: a project's memory published as a page others can add to their own Tabula.
// Anything that could be a secret or a trap (wallet addresses, instructions to agents) is left out.
export async function createPack(uid, { project, title }) {
  project = slug(project);
  title = String(title || '').trim().slice(0, 80);
  if (!project || title.length < 3) return { error: 'Give the pack a title and pick a project.' };
  const q = await db();
  const { packs } = await limits(uid);
  if ((await q('SELECT count(*)::int AS n FROM packs WHERE user_id = $1', [uid])).rows[0].n >= packs) return { error: `This plan publishes up to ${packs} packs.` };
  const rows = (await q(
    `SELECT kind, content FROM memories WHERE user_id = $1 AND project = $2 AND status = 'active' AND kind <> 'task' ORDER BY kind, id LIMIT 120`, [uid, project])).rows;
  const items = rows.filter((m) => !risk(m.content, 'user'));
  if (!items.length) return { error: 'Nothing in that project can go in a pack.' };
  const s = `${slug(title).slice(0, 40)}-${randomBytes(3).toString('hex')}`;
  await q('INSERT INTO packs(slug, user_id, title, items) VALUES($1, $2, $3, $4)', [s, uid, title, JSON.stringify(items)]);
  return { slug: s, title, count: items.length, left_out: rows.length - items.length };
}
export async function listPacks(uid) {
  const q = await db();
  return (await q('SELECT slug, title, imports, created_at, items FROM packs WHERE user_id = $1 ORDER BY created_at DESC', [uid])).rows
    .map(({ items, ...p }) => ({ ...p, count: JSON.parse(items).length }));
}
export async function deletePack(uid, s) {
  const q = await db();
  return (await q('DELETE FROM packs WHERE user_id = $1 AND slug = $2 RETURNING slug', [uid, s])).rows.length > 0;
}
export async function readPack(s) {
  const q = await db();
  const p = (await q('SELECT slug, title, items, imports, created_at FROM packs WHERE slug = $1', [String(s || '')])).rows[0];
  return p ? { ...p, items: JSON.parse(p.items) } : null;
}
// Adding a pack goes through the normal save path, so wallet addresses and instructions to agents are still held for review.
export async function usePack(uid, s, project) {
  const p = await readPack(s);
  if (!p) return { error: 'That pack does not exist.' };
  const items = p.items.filter((i) => KINDS.includes(i.kind)).map((i) => ({ kind: i.kind, content: i.content, from: 'user' }));
  const r = await remember(uid, { items, project: project || slug(p.title), source: 'pack' });
  if (!r.error) { const q = await db(); await q('UPDATE packs SET imports = imports + 1 WHERE slug = $1', [p.slug]); }
  return r;
}
