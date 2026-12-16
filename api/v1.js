import { encode } from '@toon-format/toon';
import { authUser, body, cors, send, url } from '../lib/http.js';
import { LIMITS, allow } from '../lib/limit.js';
import { KINDS, recall, remember, resume } from '../lib/store.js';

// Plain HTTP for anything that isn't an MCP client: hooks, scripts, the tabula CLI, any agent that can make a request.
//   GET  /v1/resume?project=&changes_only=1&budget=
//   GET  /v1/recall?q=&project=
//   POST /v1/remember   { project, items: [{ kind, content, ... }] }  or  { project, kind, content }
// Replies are plain text in the same compact format the MCP tools return.
export default async function handler(req, res) {
  if (cors(req, res)) return;
  const say = (status, text) => { res.statusCode = status; res.setHeader('content-type', 'text/plain; charset=utf-8'); res.end(text + '\n'); };
  try {
    const user = await authUser(req, { appKeys: true });
    if (!user) return say(401, 'Missing or invalid Tabula key.');
    if (!(await allow(`req:${user.id}`, LIMITS.requestsPerMinute, 60))) return say(429, 'Too many requests. Slow down.');
    const p = url(req).searchParams;
    const op = p.get('op');
    const agent = (p.get('agent') || user.app || 'api').slice(0, 40);
    const out = (v) => say(200, typeof v === 'string' ? v : encode(v));

    if (op === 'resume' && req.method === 'GET') {
      return out(await resume(user.id, { project: p.get('project') || '', budget: p.get('budget') || undefined, task: p.get('task') || '', changes_only: ['1', 'true'].includes(p.get('changes_only')), agent }));
    }
    if (op === 'recall' && req.method === 'GET') {
      const q = (p.get('q') || '').slice(0, 200);
      if (q.length < 2 && !p.get('project') && !p.get('kind')) return say(400, 'Pass a search with ?q=, or a project or kind to list.');
      const rows = await recall(user.id, { query: q, project: p.get('project') || undefined, kind: KINDS.includes(p.get('kind')) ? p.get('kind') : undefined });
      return out(rows.length ? { results: rows } : 'No matching memories.');
    }
    if (op === 'remember' && req.method === 'POST') {
      const b = await body(req);
      const items = (Array.isArray(b.items) ? b.items : [b]).slice(0, 10)
        .filter((i) => KINDS.includes(i?.kind) && typeof i.content === 'string' && i.content.trim().length >= 3)
        .map((i) => ({ kind: i.kind, content: i.content.slice(0, 600), replaces: Number(i.replaces) || undefined, global: Boolean(i.global), from: i.from, expires_in_days: i.expires_in_days }));
      if (!items.length) return say(400, `Send { kind, content }. kind is one of ${KINDS.join(', ')}.`);
      const r = await remember(user.id, { items, project: String(b.project || ''), source: agent });
      if (r.error) return say(400, r.error);
      const parts = [];
      if (r.saved.length) parts.push(`saved ${r.saved.join(',')}`);
      if (r.existing.length) parts.push(`already had ${r.existing.join(',')}`);
      if (r.refused.length) parts.push(`refused ${r.refused.length} (${r.refused[0]})`);
      if (r.held.length) parts.push(`held ${r.held.map((h) => h.id).join(',')} for review (${r.held[0].reason})`);
      return out(parts.join('; ') || 'nothing saved');
    }
    say(404, 'Unknown. Use GET /v1/resume, GET /v1/recall or POST /v1/remember.');
  } catch (err) {
    console.error(err);
    say(err.message === 'NO_DATABASE' ? 503 : 500, 'Server error.');
  }
}
