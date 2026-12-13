import { db } from './db.js';

export const KINDS = ['preference', 'fact', 'decision', 'architecture', 'mistake', 'task'];
const PER_KIND = 10; // cap per section so a resume brief stays small

export const slug = (p = '') => p.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const day = (d) => new Date(d).toISOString().slice(0, 10);

// Cheap guard so credentials don't end up in memory by accident.
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY|\b(sk|pk|rk)[-_][A-Za-z0-9_-]{20,}|\b(0x)?[a-fA-F0-9]{64}\b|\bgh[pousr]_[A-Za-z0-9]{30,}/;

export async function remember(uid, { content, kind, project = '', replaces, source = '' }) {
  const q = await db();
  content = content.trim().replace(/\s+/g, ' ');
  if (SECRET.test(content)) return { error: 'Looks like a secret or key. Not stored.' };
  project = slug(project);
  if (replaces) {
    await q(`UPDATE memories SET status = 'superseded', updated_at = now() WHERE id = $1 AND user_id = $2`, [replaces, uid]);
  }
  // Same fact saved twice (often by two different agents) refreshes the old row.
  const dup = await q(
    `SELECT id FROM memories WHERE user_id = $1 AND project = $2 AND kind = $3
     AND status <> 'superseded' AND lower(content) = lower($4) LIMIT 1`,
    [uid, project, kind, content],
  );
  if (dup.rows[0]) {
    await q('UPDATE memories SET updated_at = now() WHERE id = $1', [dup.rows[0].id]);
    return { id: dup.rows[0].id, duplicate: true };
  }
  const r = await q(
    'INSERT INTO memories(user_id, project, kind, content, source) VALUES($1, $2, $3, $4, $5) RETURNING id',
    [uid, project, kind, content, source],
  );
  return { id: r.rows[0].id };
}

export async function projects(uid) {
  const q = await db();
  const r = await q(
    `SELECT project, count(*)::int AS memories,
            count(*) FILTER (WHERE kind = 'task' AND status = 'active')::int AS open_tasks,
            max(updated_at) AS updated
     FROM memories WHERE user_id = $1 AND project <> '' AND status <> 'superseded'
     GROUP BY project ORDER BY max(updated_at) DESC`,
    [uid],
  );
  return r.rows.map((p) => ({ ...p, updated: day(p.updated) }));
}

// The handoff brief: what the next agent needs to continue, and nothing else.
export async function resume(uid, { project = '' } = {}) {
  const q = await db();
  project = slug(project);
  const r = await q(
    `SELECT id, project, kind, content FROM (
       SELECT *, row_number() OVER (PARTITION BY project, kind ORDER BY updated_at DESC, id DESC) AS rn
       FROM memories WHERE user_id = $1 AND status = 'active' AND (project = '' OR project = $2)
     ) t WHERE rn <= $3 ORDER BY updated_at DESC, id DESC`,
    [uid, project, PER_KIND],
  );
  const out = {};
  const about = r.rows.filter((m) => m.project === '').map(({ id, kind, content }) => ({ id, kind, content }));
  if (about.length) out.about_user = about;

  const mine = r.rows.filter((m) => m.project !== '');
  if (!project || !mine.length) {
    out.projects = await projects(uid);
    out.note = project
      ? `No memories for "${project}" yet. Existing projects are listed.`
      : 'Call resume again with a project name for its full state.';
    return out;
  }
  out.project = project;
  const names = { architecture: 'architecture', decision: 'decisions', mistake: 'mistakes', task: 'open_tasks', fact: 'facts', preference: 'preferences' };
  for (const [kind, label] of Object.entries(names)) {
    const items = mine.filter((m) => m.kind === kind).map(({ id, content }) => ({ id, content }));
    if (items.length) out[label] = items;
  }
  return out;
}

export async function recall(uid, { query, project, kind, limit = 8 }) {
  const q = await db();
  const words = [...new Set(query.toLowerCase().match(/[a-z0-9]{2,}/g) || [])].slice(0, 12);
  const where = [`user_id = $1`, `status <> 'superseded'`];
  const params = [uid];
  if (project) params.push(slug(project)), where.push(`project = $${params.length}`);
  if (kind) params.push(kind), where.push(`kind = $${params.length}`);
  const cols = 'id, project, kind, content, status, updated_at';
  let rows = [];
  if (words.length) {
    // Any-word match, ranked, so a loose question still finds the right rows.
    const p = [...params, words.join(' | '), limit];
    const ts = `to_tsquery('english', $${p.length - 1})`;
    rows = (await q(
      `SELECT ${cols} FROM memories WHERE ${where.join(' AND ')} AND tsv @@ ${ts}
       ORDER BY ts_rank(tsv, ${ts}) DESC, updated_at DESC LIMIT $${p.length}`, p,
    )).rows;
  }
  if (!rows.length) {
    const p = [...params, `%${query.trim()}%`, limit];
    rows = (await q(
      `SELECT ${cols} FROM memories WHERE ${where.join(' AND ')} AND content ILIKE $${p.length - 1}
       ORDER BY updated_at DESC LIMIT $${p.length}`, p,
    )).rows;
  }
  return rows.map(({ updated_at, ...m }) => ({ ...m, updated: day(updated_at) }));
}

export async function setTask(uid, id, done) {
  const q = await db();
  const r = await q(
    `UPDATE memories SET status = $1, updated_at = now() WHERE id = $2 AND user_id = $3 AND kind = 'task' RETURNING id`,
    [done ? 'done' : 'active', id, uid],
  );
  return r.rows.length > 0;
}

export async function forget(uid, id) {
  const q = await db();
  const r = await q('DELETE FROM memories WHERE id = $1 AND user_id = $2 RETURNING id', [id, uid]);
  return r.rows.length > 0;
}

// Dashboard helpers.
export async function list(uid, { project, kind, search } = {}) {
  const q = await db();
  const where = ['user_id = $1'];
  const params = [uid];
  if (project !== undefined && project !== null) params.push(slug(project)), where.push(`project = $${params.length}`);
  if (kind) params.push(kind), where.push(`kind = $${params.length}`);
  if (search) params.push(`%${search}%`), where.push(`content ILIKE $${params.length}`);
  const r = await q(
    `SELECT id, project, kind, content, status, source, created_at, updated_at
     FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT 500`, params,
  );
  return r.rows;
}

export async function edit(uid, id, { content, status }) {
  const q = await db();
  if (content !== undefined && SECRET.test(content)) return false;
  const r = await q(
    `UPDATE memories SET content = COALESCE($1, content), status = COALESCE($2, status), updated_at = now()
     WHERE id = $3 AND user_id = $4 RETURNING id`,
    [content?.trim() || null, status || null, id, uid],
  );
  return r.rows.length > 0;
}

export async function deleteUser(uid) {
  const q = await db();
  await q('DELETE FROM users WHERE id = $1', [uid]);
}
