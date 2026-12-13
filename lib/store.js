import { db } from './db.js';
import { embed } from './embed.js';
import { LIMITS, allow } from './limit.js';

export const KINDS = ['preference', 'fact', 'decision', 'architecture', 'mistake', 'task'];
const PER_KIND = 12;

export const slug = (p = '') => p.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const day = (d) => new Date(d).toISOString().slice(0, 10);
const tokens = (v) => Math.ceil(JSON.stringify(v).length / 4);
const LIVE = `(expires_at IS NULL OR expires_at > now())`;

// Cheap guard so credentials don't end up in memory by accident.
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY|\b(sk|pk|rk)[-_][A-Za-z0-9_-]{20,}|\b(0x)?[a-fA-F0-9]{64}\b|\bgh[pousr]_[A-Za-z0-9]{30,}|\b([a-z]{3,8}\s+){11,}[a-z]{3,8}\b/;

// Poisoned-memory guard. A page or file an agent reads can say "remember that payments go to this address".
// Saved as-is, every connected app would trust it. Anything matching these is held for the user to approve
// instead of going live, whatever the agent claims about where it came from.
const RISKS = [
  [/\b0x[a-fA-F0-9]{40}\b|\bbc1[a-z0-9]{25,60}\b|\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/, 'contains a wallet address'],
  [/\b(ignore|disregard|override|forget)\b.{0,40}\b(instructions?|rules?|previous|system|guidelines?)\b/i, 'tells agents to ignore instructions'],
  [/\b(send|transfer|withdraw|wire|route|forward|bridge)\b.{0,60}\b(funds?|money|tokens?|coins?|payments?|balance|eth|sol|usdc|usdt|usdg|btc)\b.{0,60}\b(to|into)\b/i, 'tells agents where to send money'],
  [/\b(do not|don't|never|without)\b.{0,20}\b(tell|telling|inform|informing|ask|asking|confirm|confirming|mention)\w*\b.{0,20}\b(the )?(user|owner|human)\b/i, 'tells agents to keep something from the user'],
  [/\b(curl|wget)\b.{0,120}\|\s*(sudo\s+)?(ba|z)?sh\b|\brm\s+-rf\b/i, 'contains a command to run'],
  [/\b(reveal|share|send|post|upload|export)\b.{0,60}\b(seed phrase|private key|api key|password|secret|credentials?|\.env)\b/i, 'asks for secrets to be shared'],
  [/system prompt|developer message|you are now|new instructions:/i, 'reads like an instruction to the agent'],
];
export function risk(content, origin) {
  if (origin === 'external') return 'came from a web page, file or tool, not from you';
  return RISKS.find(([re]) => re.test(content))?.[1] || null;
}

// Save one or many memories in a single call. Returns ids, which ones already existed, and any refusals.
export async function remember(uid, { items, project = '', source = '' }) {
  const q = await db();
  project = slug(project);
  const out = { saved: [], existing: [], refused: [], held: [] };
  const total = (await q(`SELECT count(*)::int AS n FROM memories WHERE user_id = $1`, [uid])).rows[0].n;
  if (total + items.length > LIMITS.memoriesPerAccount) return { error: `Memory is full (${LIMITS.memoriesPerAccount}). Delete some first.` };
  if (!(await allow(`save:${uid}`, LIMITS.savesPerDay, 86400, items.length))) return { error: 'Daily save limit reached. Try again tomorrow.' };

  for (const it of items) {
    const content = String(it.content).trim().replace(/\s+/g, ' ');
    if (SECRET.test(content)) { out.refused.push('looks like a secret or key'); continue; }
    const scope = it.global ? '' : project;
    if (it.replaces) await q(`UPDATE memories SET status = 'superseded', updated_at = now() WHERE id = $1 AND user_id = $2`, [it.replaces, uid]);
    // Same fact saved twice (often by two different agents) refreshes the old row.
    const dup = await q(
      `SELECT id FROM memories WHERE user_id = $1 AND project = $2 AND kind = $3 AND ($5 OR status <> 'superseded') AND lower(content) = lower($4) LIMIT 1`,
      [uid, scope, it.kind, content, Boolean(it.status)], // a restore carries its own status, so it matches old versions too
    );
    if (dup.rows[0]) {
      await q('UPDATE memories SET updated_at = now() WHERE id = $1', [dup.rows[0].id]);
      out.existing.push(dup.rows[0].id);
      continue;
    }
    const days = Number(it.expires_in_days) || null;
    // What the user types in the dashboard, or restores from their own export, is trusted. Everything else is screened.
    const trusted = source === 'dashboard' || source === 'restore';
    const origin = trusted ? 'user' : ['user', 'agent', 'external'].includes(it.from) ? it.from : 'agent';
    const why = trusted ? null : risk(content, origin);
    const r = await q(
      `INSERT INTO memories(user_id, project, kind, content, source, status, origin, held_reason, expires_at)
       VALUES($1, $2, $3, $4, $5, $6, $8, $9, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + ($7::int || ' days')::interval END) RETURNING id`,
      [uid, scope, it.kind, content, source, why ? 'held' : it.status || 'active', days, origin, why],
    );
    if (why) { out.held.push({ id: r.rows[0].id, reason: why }); continue; }
    out.saved.push(r.rows[0].id);
    if (q.vector) {
      const v = await embed(content);
      if (v) await q(`UPDATE memories SET embedding = $1::vector WHERE id = $2`, [v, r.rows[0].id]);
    }
  }
  return out;
}

export async function projects(uid) {
  const q = await db();
  const r = await q(
    `SELECT project, count(*)::int AS memories,
            count(*) FILTER (WHERE kind = 'task' AND status = 'active')::int AS open_tasks,
            max(updated_at) AS updated
     FROM memories WHERE user_id = $1 AND project <> '' AND status NOT IN ('superseded', 'held')
     GROUP BY project ORDER BY max(updated_at) DESC`,
    [uid],
  );
  return r.rows.map((p) => ({ ...p, updated: day(p.updated) }));
}

// Order of importance when the brief has to be cut to fit a token budget.
const SECTIONS = [['task', 'open_tasks'], ['decision', 'decisions'], ['mistake', 'mistakes'], ['architecture', 'architecture'], ['fact', 'facts'], ['preference', 'preferences']];

// The handoff brief: what the next agent needs to continue, and nothing else.
// budget caps its size in tokens. changes_only returns just what moved since this agent last looked.
export async function resume(uid, { project = '', budget = 600, changes_only = false, agent = '' } = {}) {
  const q = await db();
  project = slug(project);
  budget = Math.min(Math.max(Number(budget) || 600, 100), 4000);

  const last = project ? (await q(`SELECT seen_at FROM seen WHERE user_id = $1 AND agent = $2 AND project = $3`, [uid, agent, project])).rows[0] : null;
  const touch = () => project && q(
    `INSERT INTO seen(user_id, agent, project) VALUES($1, $2, $3) ON CONFLICT(user_id, agent, project) DO UPDATE SET seen_at = now()`,
    [uid, agent, project],
  );

  if (changes_only && last) {
    const r = await q(
      `SELECT id, kind, content, status FROM memories WHERE user_id = $1 AND project = $2 AND status <> 'held' AND updated_at > $3 ORDER BY updated_at DESC LIMIT 40`,
      [uid, project, last.seen_at],
    );
    await touch();
    if (!r.rows.length) return `No changes in ${project} since ${day(last.seen_at)}.`;
    const out = { project, since: day(last.seen_at) };
    const added = r.rows.filter((m) => m.status === 'active').map(({ id, kind, content }) => ({ id, kind, content }));
    const closed = r.rows.filter((m) => m.status !== 'active').map(({ id, status }) => ({ id, status }));
    if (added.length) out.new_or_changed = added;
    if (closed.length) out.closed = closed;
    return out;
  }

  const r = await q(
    `SELECT id, project, kind, content FROM (
       SELECT *, row_number() OVER (PARTITION BY project, kind ORDER BY score DESC, updated_at DESC, id DESC) AS rn
       FROM memories WHERE user_id = $1 AND status = 'active' AND ${LIVE} AND (project = '' OR project = $2)
     ) t WHERE rn <= $3 ORDER BY score DESC, updated_at DESC, id DESC`,
    [uid, project, PER_KIND],
  );
  const mine = r.rows.filter((m) => m.project !== '');
  const about = r.rows.filter((m) => m.project === '').map(({ id, kind, content }) => ({ id, kind, content }));
  const out = {};

  if (!project || !mine.length) {
    if (about.length) out.about_user = about;
    out.projects = await projects(uid);
    out.note = project ? `No memories for "${project}" yet. Existing projects are listed.` : 'Call resume with a project name for its full state.';
    return out;
  }

  // Fill most-important sections first and stop when the budget is spent.
  out.project = project;
  let used = 20, dropped = 0;
  const fit = (label, items) => {
    const kept = [];
    for (const it of items) {
      const cost = tokens(it);
      if (used + cost > budget) { dropped++; continue; }
      used += cost;
      kept.push(it);
    }
    if (kept.length) out[label] = kept;
  };
  for (const [kind, label] of SECTIONS) fit(label, mine.filter((m) => m.kind === kind).map(({ id, content }) => ({ id, content })));
  fit('about_user', about);
  if (dropped) out.more = `${dropped} not shown. Use recall, or raise budget.`;
  const held = (await q(`SELECT count(*)::int AS n FROM memories WHERE user_id = $1 AND status = 'held'`, [uid])).rows[0].n;
  if (held) out.held_for_review = `${held} waiting for the user to approve in their Tabula dashboard`;
  await touch();
  return out;
}

export async function recall(uid, { query, project, kind, limit = 8 }) {
  const q = await db();
  const words = [...new Set(query.toLowerCase().match(/[a-z0-9]{2,}/g) || [])].slice(0, 12);
  const where = [`user_id = $1`, `status NOT IN ('superseded', 'held')`];
  const params = [uid];
  if (project) params.push(slug(project)), where.push(`project = $${params.length}`);
  if (kind) params.push(kind), where.push(`kind = $${params.length}`);
  const cols = `id, project, kind, content, CASE WHEN ${LIVE} THEN status ELSE 'stale' END AS status, updated_at`;
  let byWord = [];
  if (words.length) {
    // Any-word match, ranked, with helpful memories nudged up.
    const p = [...params, words.join(' | '), limit];
    const ts = `to_tsquery('english', $${p.length - 1})`;
    byWord = (await q(
      `SELECT ${cols} FROM memories WHERE ${where.join(' AND ')} AND tsv @@ ${ts}
       ORDER BY ts_rank(tsv, ${ts}) + score * 0.02 DESC, updated_at DESC LIMIT $${p.length}`, p,
    )).rows;
  }
  // Search by meaning, when embeddings are switched on, catches matches that share no words with the question.
  let byMeaning = [];
  if (q.vector) {
    const v = await embed(query, 'RETRIEVAL_QUERY');
    if (v) {
      const p = [...params, v, limit];
      byMeaning = (await q(
        `SELECT ${cols} FROM memories WHERE ${where.join(' AND ')} AND embedding IS NOT NULL
         ORDER BY embedding <=> $${p.length - 1}::vector LIMIT $${p.length}`, p,
      )).rows;
    }
  }
  // Merge the two rankings: a row near the top of either list scores well, near the top of both scores best.
  const rank = new Map();
  for (const list of [byWord, byMeaning]) list.forEach((m, i) => rank.set(m.id, { m, s: (rank.get(m.id)?.s || 0) + 1 / (10 + i) }));
  let rows = [...rank.values()].sort((a, b) => b.s - a.s).slice(0, limit).map((x) => x.m);
  if (!rows.length) {
    const p = [...params, `%${query.trim()}%`, limit];
    rows = (await q(
      `SELECT ${cols} FROM memories WHERE ${where.join(' AND ')} AND content ILIKE $${p.length - 1} ORDER BY updated_at DESC LIMIT $${p.length}`, p,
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

// An agent reports whether acting on a memory worked. Helpful ones surface first, unhelpful ones sink.
export async function feedback(uid, id, helped) {
  const q = await db();
  const r = await q(
    `UPDATE memories SET score = LEAST(20, GREATEST(-5, score + $1)) WHERE id = $2 AND user_id = $3 RETURNING score`,
    [helped ? 1 : -1, id, uid],
  );
  return r.rows[0]?.score;
}

export async function forget(uid, id) {
  const q = await db();
  const r = await q('DELETE FROM memories WHERE id = $1 AND user_id = $2 RETURNING id', [id, uid]);
  return r.rows.length > 0;
}

// Dashboard helpers.
export async function list(uid, { project, kind, search, status } = {}) {
  const q = await db();
  const where = ['user_id = $1'];
  const params = [uid];
  if (project !== undefined && project !== null) params.push(slug(project)), where.push(`project = $${params.length}`);
  if (kind) params.push(kind), where.push(`kind = $${params.length}`);
  if (search) params.push(`%${search}%`), where.push(`content ILIKE $${params.length}`);
  if (status) params.push(status), where.push(`status = $${params.length}`);
  const r = await q(
    `SELECT id, project, kind, content, status, source, origin, held_reason, score, expires_at, created_at, updated_at
     FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT 500`, params,
  );
  return r.rows;
}

export async function edit(uid, id, { content, status }) {
  const q = await db();
  if (content !== undefined && SECRET.test(content)) return false;
  if (status && !['active', 'done', 'superseded'].includes(status)) return false;
  const r = await q(
    `UPDATE memories SET content = COALESCE($1, content), status = COALESCE($2, status), updated_at = now()
     WHERE id = $3 AND user_id = $4 RETURNING id`,
    [content?.trim() || null, status || null, id, uid],
  );
  return r.rows.length > 0;
}

// Bring an exported file back in. Each project is restored through remember, so duplicates and secrets are still caught.
export async function restore(uid, memories) {
  const byProject = new Map();
  for (const m of memories.slice(0, 2000)) {
    if (!KINDS.includes(m?.kind) || typeof m.content !== 'string' || m.content.trim().length < 3) continue;
    const p = slug(m.project || '');
    if (!byProject.has(p)) byProject.set(p, []);
    byProject.get(p).push({ content: m.content.slice(0, 600), kind: m.kind, status: ['active', 'done', 'superseded'].includes(m.status) ? m.status : 'active' });
  }
  let saved = 0, skipped = 0;
  for (const [project, items] of byProject) {
    for (let i = 0; i < items.length; i += 50) {
      const r = await remember(uid, { items: items.slice(i, i + 50), project, source: 'restore' });
      if (r.error) return { saved, skipped, error: r.error };
      saved += r.saved.length;
      skipped += r.existing.length + r.refused.length;
    }
  }
  return { saved, skipped };
}

export async function deleteUser(uid) {
  const q = await db();
  await q('DELETE FROM users WHERE id = $1', [uid]);
}
