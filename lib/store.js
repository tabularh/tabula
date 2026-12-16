import { db } from './db.js';
import { embed } from './embed.js';
import { LIMITS, allow } from './limit.js';
import { limits } from './plans.js';

export const KINDS = ['preference', 'fact', 'decision', 'architecture', 'mistake', 'task'];
const PER_KIND = 12;

export const slug = (p = '') => p.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const day = (d) => new Date(d).toISOString().slice(0, 10);
const tokens = (v) => Math.ceil(JSON.stringify(v).length / 4);
const LIVE = `(expires_at IS NULL OR expires_at > now())`;
// Any change to a user's memory throws away their stored briefs, so the next read rebuilds from the truth.
// Shared projects mean one person's change can alter another's brief, so those go too.
const bust = (q, uid) => q(
  `DELETE FROM briefs WHERE user_id = $1 OR user_id IN (SELECT owner FROM shares WHERE member = $1) OR user_id IN (SELECT member FROM shares WHERE owner = $1)`, [uid]);

// A row this user may touch: their own, or one in a project someone shared with them.
const CAN = (n) => `(user_id = $${n} OR (user_id, project) IN (SELECT owner, project FROM shares WHERE member = $${n}))`;

// Shared projects live in the owner's memory. A member's agent names the project as usual and lands there.
export async function route(uid, project) {
  project = slug(project);
  if (!project) return { uid, project, guest: false };
  const q = await db();
  const r = (await q('SELECT owner FROM shares WHERE member = $1 AND project = $2 LIMIT 1', [uid, project])).rows[0];
  return r ? { uid: r.owner, project, guest: true } : { uid, project, guest: false };
}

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

// Two memories of the same kind in the same place that share most of their words but say different things,
// like "We use Postgres for the database" and "We use SQLite for the database", are flagged for the user.
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'are', 'was', 'not', 'but', 'from', 'all', 'our', 'you', 'its']);
const words = (t) => new Set((t.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((w) => !STOP.has(w)));
export function clash(a, b) {
  const x = words(a), y = words(b);
  if (x.size < 3 || y.size < 3) return false;
  let same = 0;
  for (const w of x) if (y.has(w)) same++;
  const j = same / (x.size + y.size - same);
  return j >= 0.5 && j < 1;
}
// With search by meaning on, a near neighbour of the same kind counts too, which catches pairs worded differently.
const NEAR = Number(process.env.TABULA_CLASH_DISTANCE || 0.16);
async function flagClash(q, uid, id, scope, kind, content, vec) {
  if (kind === 'task') return;
  const rows = (await q(
    `SELECT id, content FROM memories WHERE user_id = $1 AND project = $2 AND kind = $3 AND status = 'active' AND id <> $4 ORDER BY updated_at DESC LIMIT 200`,
    [uid, scope, kind, id],
  )).rows;
  let other = rows.find((r) => clash(content, r.content));
  if (!other && vec) {
    other = (await q(
      `SELECT id FROM memories WHERE user_id = $1 AND project = $2 AND kind = $3 AND status = 'active' AND id <> $4 AND embedding IS NOT NULL
         AND embedding <=> $5::halfvec < $6 ORDER BY embedding <=> $5::halfvec LIMIT 1`,
      [uid, scope, kind, id, vec, NEAR],
    )).rows[0];
  }
  if (other) await q('UPDATE memories SET conflict_with = $1 WHERE id = $2', [other.id, id]);
}

// Save one or many memories in a single call. Returns ids, which ones already existed, and any refusals.
export async function remember(uid, { items, project = '', source = '' }) {
  const q = await db();
  const me = uid;
  const shared = await route(uid, project);
  project = shared.project;
  const owner = shared.uid;
  const out = { saved: [], existing: [], refused: [], held: [] };
  const total = (await q(`SELECT count(*)::int AS n FROM memories WHERE user_id = $1`, [owner])).rows[0].n;
  const cap = (await limits(me)).memories;
  if (total + items.length > cap) return { error: `Memory is full (${cap}). Delete some first.` };
  if (!(await allow(`save:${uid}`, LIMITS.savesPerDay, 86400, items.length))) return { error: 'Daily save limit reached. Try again tomorrow.' };

  for (const it of items) {
    const content = String(it.content).trim().replace(/\s+/g, ' ');
    if (SECRET.test(content)) { out.refused.push('looks like a secret or key'); continue; }
    const scope = it.global ? '' : project;
    // Global memories are about this person, so they stay in their own space even from a shared project.
    uid = it.global || !shared.guest ? me : owner;
    // replaces can be one id or several, which is how many small memories get merged into one.
    const old = [].concat(it.replaces ?? []).map(Number).filter(Number.isInteger).slice(0, 30);
    if (old.length) await q(`UPDATE memories SET status = 'superseded', updated_at = now() WHERE id = ANY($1::int[]) AND ${CAN(2)}`, [old, me]);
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
    const trusted = source === 'dashboard' || source === 'restore'; // 'import' is pasted text, often from a repo, so it is screened
    const origin = trusted ? 'user' : ['user', 'agent', 'external'].includes(it.from) ? it.from : 'agent';
    const why = trusted ? null : risk(content, origin);
    const r = await q(
      `INSERT INTO memories(user_id, project, kind, content, source, status, origin, held_reason, expires_at, author)
       VALUES($1, $2, $3, $4, $5, $6, $8, $9, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + ($7::int || ' days')::interval END, $10) RETURNING id`,
      [uid, scope, it.kind, content, source, why ? 'held' : it.status || 'active', days, origin, why, me],
    );
    if (why) { out.held.push({ id: r.rows[0].id, reason: why }); continue; }
    out.saved.push(r.rows[0].id);
    let v = null;
    if (q.vector) {
      v = await embed(content);
      if (v) await q(`UPDATE memories SET embedding = $1::halfvec WHERE id = $2`, [v, r.rows[0].id]);
    }
    // A memory that replaces another is meant to change it, so it isn't a clash.
    if (!old.length) await flagClash(q, uid, r.rows[0].id, scope, it.kind, content, v);
  }
  // Memories saved before search by meaning was switched on have no embedding yet. Catch a few up on each save.
  if (q.vector && (process.env.GEMINI_API_KEY || process.env.TABULA_TEST_EMBED)) {
    const missing = (await q(`SELECT id, content FROM memories WHERE user_id = $1 AND embedding IS NULL AND status <> 'superseded' ORDER BY id DESC LIMIT 4`, [me])).rows;
    for (const m of missing) {
      const v = await embed(m.content);
      if (!v) break;
      await q(`UPDATE memories SET embedding = $1::halfvec WHERE id = $2`, [v, m.id]);
    }
  }
  await bust(q, me);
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
  const s = await q(
    `SELECT s.project, count(m.id)::int AS memories,
            count(m.id) FILTER (WHERE m.kind = 'task' AND m.status = 'active')::int AS open_tasks,
            coalesce(max(m.updated_at), s.created_at) AS updated
     FROM shares s LEFT JOIN memories m ON m.user_id = s.owner AND m.project = s.project AND m.status NOT IN ('superseded', 'held')
     WHERE s.member = $1 GROUP BY s.project, s.created_at`, [uid],
  );
  const mine = new Set(r.rows.map((p) => p.project));
  return [...r.rows, ...s.rows.filter((p) => !mine.has(p.project)).map((p) => ({ ...p, shared: true }))].map((p) => ({ ...p, updated: day(p.updated) }));
}

// Order of importance when the brief has to be cut to fit a token budget.
const SECTIONS = [['task', 'open_tasks'], ['decision', 'decisions'], ['mistake', 'mistakes'], ['architecture', 'architecture'], ['fact', 'facts'], ['preference', 'preferences']];
const CROWDED = 20; // past this many live entries of one kind, the brief asks the agent to merge them

// The handoff brief: what the next agent needs to continue, and nothing else.
//   budget        caps its size in tokens
//   changes_only  returns just what moved since this agent last looked
//   task          says what the agent is about to do, so only memories related to that are sent
//   peek          the dashboard's preview: same brief, but no agent is marked as having looked
export async function resume(uid, { project = '', budget = 600, changes_only = false, agent = '', task = '', peek = false } = {}) {
  const q = await db();
  if (peek) changes_only = false;
  const me = uid;
  project = slug(project);
  // In someone else's project: read their project rows, but this person's own about-me and rules, never the owner's.
  // The share lookup rides along with the cached-brief read below, so a repeat resume stays one round trip.
  let guest = false;
  const enter = (owner) => { guest = true; uid = owner; agent = `${agent}:${me.slice(0, 6)}`; };
  if (task || changes_only) { const sh = await route(uid, project); if (sh.guest) enter(sh.uid); }
  budget = Math.min(Math.max(Number(budget) || 600, 100), 4000);
  task = String(task || '').trim().slice(0, 200);

  if (changes_only && project) {
    // Read the last-seen time and move it forward in one statement.
    const last = (await q(
      `WITH old AS (SELECT seen_at FROM seen WHERE user_id = $1 AND agent = $2 AND project = $3),
            up AS (INSERT INTO seen(user_id, agent, project) VALUES($1, $2, $3) ON CONFLICT(user_id, agent, project) DO UPDATE SET seen_at = now())
       SELECT seen_at FROM old`, [uid, agent, project],
    )).rows[0];
    if (last) {
      const r = await q(
        `SELECT id, kind, content, status FROM memories WHERE user_id = $1 AND project = $2 AND status <> 'held' AND updated_at > $3 ORDER BY updated_at DESC LIMIT 40`,
        [uid, project, last.seen_at],
      );
      if (!r.rows.length) return `No changes in ${project} since ${day(last.seen_at)}.`;
      const out = { project, since: day(last.seen_at) };
      const added = r.rows.filter((m) => m.status === 'active').map(({ id, kind, content }) => ({ id, kind, content }));
      const closed = r.rows.filter((m) => m.status !== 'active').map(({ id, status }) => ({ id, status }));
      if (added.length) out.new_or_changed = added;
      if (closed.length) out.closed = closed;
      return out;
    }
  }

  // The common case is one round trip: note that this agent looked, and hand back the stored brief.
  const cacheKey = `${project}|${budget}`;
  if (!task && !guest) {
    const hit = (await q(
      `WITH sh AS (SELECT owner FROM shares WHERE member = $1 AND project = $3 AND $3 <> '' LIMIT 1),
            up AS (INSERT INTO seen(user_id, agent, project) SELECT $1, $2, $3 WHERE $3 <> '' AND NOT $5 AND NOT EXISTS (SELECT 1 FROM sh) ON CONFLICT(user_id, agent, project) DO UPDATE SET seen_at = now())
       SELECT (SELECT owner FROM sh) AS owner, (SELECT body FROM briefs WHERE user_id = $1 AND k = $4 AND (valid_until IS NULL OR valid_until > now())) AS body`,
      [uid, agent, project, cacheKey, peek],
    )).rows[0];
    if (hit.owner) enter(hit.owner);
    else if (hit.body) return JSON.parse(hit.body);
  }

  const words = [...new Set(task.toLowerCase().match(/[a-z0-9]{3,}/g) || [])].slice(0, 12);
  const tsq = words.length ? words.join(' | ') : null;
  const r = await q(
    `SELECT id, project, kind, content, rel FROM (
       SELECT *, row_number() OVER (PARTITION BY project, kind ORDER BY rel DESC, score DESC, updated_at DESC, id DESC) AS rn FROM (
         SELECT *, CASE WHEN $4::text IS NULL THEN 0 ELSE ts_rank(tsv, to_tsquery('english', $4)) END AS rel
         FROM memories WHERE status = 'active' AND NOT pinned AND ${LIVE} AND ((user_id = $1 AND project = $2) OR (user_id = $5 AND project = ''))
       ) a
     ) t WHERE rn <= $3 ORDER BY rel DESC, score DESC, updated_at DESC, id DESC`,
    [uid, project, PER_KIND, tsq, me],
  );
  const extra = (await q(
    `SELECT (SELECT count(*)::int FROM memories WHERE status = 'held' AND (user_id = $4 OR (user_id = $1 AND project = $2 AND project <> ''))) AS held,
            (SELECT min(expires_at) FROM memories WHERE user_id = $1 AND status = 'active' AND expires_at > now()) AS next_expiry,
            (SELECT string_agg(kind || ' has ' || n, ', ') FROM (SELECT kind, count(*) AS n FROM memories WHERE user_id = $1 AND project = $2 AND project <> '' AND status = 'active' GROUP BY kind HAVING count(*) > $3) c) AS crowded,
            (SELECT string_agg(m.id || ' and ' || o.id, ', ') FROM memories m JOIN memories o ON o.id = m.conflict_with AND o.user_id = m.user_id AND o.status = 'active'
              WHERE m.status = 'active' AND ((m.user_id = $1 AND m.project = $2) OR (m.user_id = $4 AND m.project = ''))) AS clashes`,
    [uid, project, CROWDED, me],
  )).rows[0];
  // Pinned rules come with every brief, ahead of everything else and outside the budget, whatever the task.
  const rules = (await q(
    `SELECT id, content FROM memories WHERE pinned AND status = 'active' AND ${LIVE} AND ((user_id = $1 AND project = $2) OR (user_id = $3 AND project = '')) ORDER BY project DESC, id LIMIT 20`,
    [uid, project, me],
  )).rows;

  let mine = r.rows.filter((m) => m.project !== '');
  const about = r.rows.filter((m) => m.project === '').map(({ id, kind, content }) => ({ id, kind, content }));
  const out = {};
  if (rules.length) out.rules = rules;

  if (!project || !mine.length) {
    if (about.length) out.about_user = about;
    out.projects = await projects(me);
    out.note = project ? `No memories for "${project}" yet. Existing projects are listed.` : 'Call resume with a project name for its full state.';
  } else {
    out.project = project;
    if (guest) out.shared = 'This project is shared. Others on the team read and write it too.';
    let unrelated = 0;
    if (task && mine.some((m) => m.rel > 0)) {
      // Keep what relates to the task, plus the three most pressing open tasks so nothing urgent is hidden.
      const keep = new Set(mine.filter((m) => m.rel > 0).map((m) => m.id));
      mine.filter((m) => m.kind === 'task').slice(0, 3).forEach((m) => keep.add(m.id));
      unrelated = mine.length - keep.size;
      mine = mine.filter((m) => keep.has(m.id));
      out.for_task = task;
    }
    // Fill most-important sections first and stop when the budget is spent.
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
    fit('about_user', task ? about.slice(0, 5) : about);
    if (dropped) out.more = `${dropped} not shown. Use recall, or raise budget.`;
    if (unrelated) out.unrelated = `${unrelated} memories not related to this task were left out. Call resume without task to see everything.`;
    if (extra.crowded) out.tidy = `${extra.crowded} entries. List them with recall (kind and project, no query), then merge related ones: remember each merged line with replaces: [the ids it covers].`;
  }
  if (extra.clashes) out.check = `Memories ${extra.clashes} may disagree. Ask the user which is right before relying on either.`;
  if (extra.held) out.held_for_review = `${extra.held} waiting for the user to approve in their Tabula dashboard`;

  if (task || guest) {
    if (!peek) await q(`INSERT INTO seen(user_id, agent, project) SELECT $1, $2, $3 WHERE $3 <> '' ON CONFLICT(user_id, agent, project) DO UPDATE SET seen_at = now()`, [uid, agent, project]);
  } else {
    await q(
      `INSERT INTO briefs(user_id, k, body, valid_until) VALUES($1, $2, $3, $4) ON CONFLICT(user_id, k) DO UPDATE SET body = EXCLUDED.body, valid_until = EXCLUDED.valid_until`,
      [uid, cacheKey, JSON.stringify(out), extra.next_expiry],
    );
  }
  return out;
}

export async function recall(uid, { query = '', project, kind, limit = 8 }) {
  const q = await db();
  const words = [...new Set(query.toLowerCase().match(/[a-z0-9]{2,}/g) || [])].slice(0, 12);
  const where = [CAN(1), `status NOT IN ('superseded', 'held')`];
  const params = [uid];
  if (project) params.push(slug(project)), where.push(`project = $${params.length}`);
  if (kind) params.push(kind), where.push(`kind = $${params.length}`);
  const cols = `id, project, kind, content, CASE WHEN ${LIVE} THEN status ELSE 'stale' END AS status, updated_at`;
  if (!query.trim()) {
    // No search words: list what's there, newest first. Used to pull a crowded kind for merging.
    const p = [...params, Math.min(limit, 50)];
    const rows = (await q(`SELECT ${cols} FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT $${p.length}`, p)).rows;
    return rows.map(({ updated_at, ...m }) => ({ ...m, updated: day(updated_at) }));
  }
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
      // Nearest neighbours always exist, so anything further than this is treated as unrelated and left out.
      const p = [...params, v, Number(process.env.TABULA_MAX_DISTANCE || 0.42), limit];
      byMeaning = (await q(
        `SELECT ${cols} FROM memories WHERE ${where.join(' AND ')} AND embedding IS NOT NULL AND embedding <=> $${p.length - 2}::halfvec < $${p.length - 1}
         ORDER BY embedding <=> $${p.length - 2}::halfvec LIMIT $${p.length}`, p,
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
    `UPDATE memories SET status = $1, updated_at = now() WHERE id = $2 AND ${CAN(3)} AND kind = 'task' RETURNING id`,
    [done ? 'done' : 'active', id, uid],
  );
  await bust(q, uid);
  return r.rows.length > 0;
}

// An agent reports whether acting on a memory worked. Helpful ones surface first, unhelpful ones sink.
export async function feedback(uid, id, helped) {
  const q = await db();
  const r = await q(
    `UPDATE memories SET score = LEAST(20, GREATEST(-5, score + $1)) WHERE id = $2 AND ${CAN(3)} RETURNING score`,
    [helped ? 1 : -1, id, uid],
  );
  await bust(q, uid);
  return r.rows[0]?.score;
}

export async function forget(uid, id) {
  const q = await db();
  const r = await q(`DELETE FROM memories WHERE id = $1 AND ${CAN(2)} RETURNING id`, [id, uid]);
  await bust(q, uid);
  return r.rows.length > 0;
}

// Dashboard helpers.
// Which agents have connected: any that loaded a brief or saved a memory.
export async function agents(uid) {
  const q = await db();
  const r = await q(
    `SELECT agent FROM seen WHERE user_id = $1
     UNION SELECT source FROM memories WHERE user_id = $1 AND source IS NOT NULL AND source NOT IN ('dashboard', 'restore', 'import', 'pack')`, [uid],
  );
  return r.rows.map((x) => x.agent).filter(Boolean).sort();
}

export async function list(uid, { project, kind, search, status } = {}) {
  const q = await db();
  const where = [CAN(1)];
  const params = [uid];
  if (project !== undefined && project !== null) params.push(slug(project)), where.push(`project = $${params.length}`);
  if (kind) params.push(kind), where.push(`kind = $${params.length}`);
  if (search) params.push(`%${search}%`), where.push(`content ILIKE $${params.length}`);
  if (status) params.push(status), where.push(`status = $${params.length}`);
  const r = await q(
    `SELECT id, project, kind, content, status, source, origin, held_reason, score, pinned, conflict_with, expires_at, created_at, updated_at,
            user_id <> $1 AS shared, (author IS NOT NULL AND author <> $1) AS by_teammate
     FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT 500`, params,
  );
  return r.rows;
}

// Only the user pins, from the dashboard. Agents can't, since a pinned line reaches every app on every resume.
//   expires_in_days  0 clears it.   project  moves the memory (own memories only).   touch  marks it as still true.
export async function edit(uid, id, { content, status, pinned, settled, expires_in_days, project, touch }) {
  const q = await db();
  if (content !== undefined && SECRET.test(content)) return false;
  if (status && !['active', 'done', 'superseded'].includes(status)) return false;
  const old = (await q(`SELECT content, user_id FROM memories WHERE id = $1 AND ${CAN(2)}`, [id, uid])).rows[0];
  if (!old) return false;
  const own = old.user_id === uid;
  // Pinning and moving reach beyond one project, so only the owner of the memory can do them.
  if ((typeof pinned === 'boolean' || project !== undefined) && !own) return false;
  const exp = expires_in_days === undefined ? undefined : Number(expires_in_days) || 0;
  const r = await q(
    `UPDATE memories SET content = COALESCE($1, content), status = COALESCE($2, status), pinned = COALESCE($5, pinned),
       expires_at = CASE WHEN $6::int IS NULL THEN expires_at WHEN $6::int = 0 THEN NULL ELSE now() + ($6::int || ' days')::interval END,
       project = COALESCE($7, project), updated_at = now()
     WHERE id = $3 AND user_id = $4 AND (NOT COALESCE($5, false) OR status = 'active') RETURNING id`,
    [content?.trim() || null, status || null, id, old.user_id, typeof pinned === 'boolean' ? pinned : null, exp ?? null, project === undefined ? null : slug(project)],
  );
  if (r.rows.length && content?.trim() && content.trim() !== old.content) {
    await q('INSERT INTO versions(memory_id, user_id, content, by) VALUES($1, $2, $3, $4)', [id, old.user_id, old.content, own ? 'you' : 'teammate']);
    if (q.vector) { const v = await embed(content.trim()); if (v) await q('UPDATE memories SET embedding = $1::halfvec WHERE id = $2', [v, id]); }
  }
  // Keeping both, or retiring one side, settles a flagged pair.
  if (r.rows.length && (settled || status === 'superseded')) {
    await q('UPDATE memories SET conflict_with = NULL WHERE user_id = $1 AND (id = $2 OR conflict_with = $2)', [old.user_id, id]);
  }
  await bust(q, old.user_id); await bust(q, uid);
  return r.rows.length > 0;
}

export async function history(uid, id) {
  const q = await db();
  return (await q(
    `SELECT v.content, v.by, v.at FROM versions v JOIN memories m ON m.id = v.memory_id
     WHERE v.memory_id = $1 AND (m.user_id = $2 OR (m.user_id, m.project) IN (SELECT owner, project FROM shares WHERE member = $2))
     ORDER BY v.at DESC LIMIT 20`, [id, uid])).rows;
}

// Many memories at once: delete, move to a project, change kind, or mark done.
export async function bulk(uid, ids, action, value) {
  const q = await db();
  ids = [].concat(ids).map(Number).filter(Number.isInteger).slice(0, 200);
  if (!ids.length) return 0;
  let r;
  if (action === 'delete') r = await q(`DELETE FROM memories WHERE id = ANY($1::int[]) AND ${CAN(2)} RETURNING id`, [ids, uid]);
  else if (action === 'move') r = await q(`UPDATE memories SET project = $3, updated_at = now() WHERE id = ANY($1::int[]) AND user_id = $2 RETURNING id`, [ids, uid, slug(value || '')]);
  else if (action === 'kind' && KINDS.includes(value)) r = await q(`UPDATE memories SET kind = $3, updated_at = now() WHERE id = ANY($1::int[]) AND ${CAN(2)} RETURNING id`, [ids, uid, value]);
  else if (action === 'done') r = await q(`UPDATE memories SET status = 'done', updated_at = now() WHERE id = ANY($1::int[]) AND ${CAN(2)} AND kind = 'task' RETURNING id`, [ids, uid]);
  else return 0;
  await bust(q, uid);
  return r.rows.length;
}

// Rename a project everywhere it is referenced. Renaming onto an existing project merges them.
export async function rename(uid, from, to) {
  const q = await db();
  from = slug(from); to = slug(to);
  if (!from || !to || from === to) return false;
  if ((await q('SELECT 1 FROM shares WHERE owner = $1 AND project = $2', [uid, to])).rows.length) return false;
  const r = await q('UPDATE memories SET project = $3, updated_at = now() WHERE user_id = $1 AND project = $2 RETURNING id', [uid, from, to]);
  for (const t of ['shares', 'share_codes']) await q(`UPDATE ${t} SET project = $3 WHERE owner = $1 AND project = $2`, [uid, from, to]);
  await q('UPDATE links SET project = $3 WHERE user_id = $1 AND project = $2', [uid, from, to]);
  await q('DELETE FROM seen WHERE user_id = $1 AND project = $2', [uid, from]);
  await bust(q, uid);
  return r.rows.length > 0;
}

// When each app last read or wrote, newest first.
export async function agentStatus(uid) {
  const q = await db();
  return (await q(
    `SELECT agent, max(t) AS last FROM (
       SELECT agent, seen_at AS t FROM seen WHERE user_id = $1
       UNION ALL SELECT source, created_at FROM memories WHERE user_id = $1 AND source NOT IN ('', 'dashboard', 'restore', 'import', 'pack')
       UNION ALL SELECT label, last_used FROM app_keys WHERE user_id = $1 AND last_used IS NOT NULL AND revoked_at IS NULL
     ) x WHERE agent <> '' AND agent NOT LIKE '%:%' GROUP BY agent ORDER BY max(t) DESC`, [uid],
  )).rows;
}

// Memory health: near-duplicates by meaning, open tasks nobody has touched, and old facts worth a second look.
export async function health(uid) {
  const q = await db();
  const out = { similar: [], stale_tasks: [], old: [] };
  if (q.vector) {
    out.similar = (await q(
      `WITH r AS (SELECT id, project, kind, content, embedding FROM memories WHERE user_id = $1 AND status = 'active' AND embedding IS NOT NULL AND kind <> 'task' ORDER BY updated_at DESC LIMIT 400)
       SELECT a.id AS a, b.id AS b, a.content AS a_content, b.content AS b_content, a.kind, a.project, round((1 - (a.embedding <=> b.embedding))::numeric, 2)::float AS sim
       FROM r a JOIN r b ON a.project = b.project AND a.kind = b.kind AND a.id < b.id
       WHERE a.embedding <=> b.embedding < $2 ORDER BY a.embedding <=> b.embedding LIMIT 12`,
      [uid, Number(process.env.TABULA_SIMILAR_DISTANCE || 0.14)],
    )).rows;
  }
  out.stale_tasks = (await q(
    `SELECT id, project, content, updated_at FROM memories WHERE user_id = $1 AND kind = 'task' AND status = 'active' AND updated_at < now() - interval '14 days' ORDER BY updated_at LIMIT 12`, [uid])).rows;
  out.old = (await q(
    `SELECT id, project, kind, content, updated_at FROM memories WHERE user_id = $1 AND kind IN ('fact', 'architecture', 'decision') AND status = 'active' AND NOT pinned AND updated_at < now() - interval '60 days' ORDER BY updated_at LIMIT 12`, [uid])).rows;
  return out;
}
export async function touch(uid, id) {
  const q = await db();
  const r = await q(`UPDATE memories SET updated_at = now() WHERE id = $1 AND ${CAN(2)} RETURNING id`, [id, uid]);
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
