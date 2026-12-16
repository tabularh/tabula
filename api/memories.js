import { authUser, body, cors, send, url } from '../lib/http.js';
import { encode } from '@toon-format/toon';
import { KINDS, agentStatus, agents, bulk, edit, forget, health, history, list, projects, recall, remember, rename, resume, touch } from '../lib/store.js';

// Dashboard API. Same key as the MCP endpoint, sent as a Bearer header.
export default async function handler(req, res) {
  if (cors(req, res)) return;
  try {
    const user = await authUser(req);
    if (!user) return send(res, 401, { error: 'Invalid key.' });
    const p = url(req).searchParams;
    const id = Number(p.get('id'));

    // Exactly what an agent receives when it resumes this project, without counting as an agent looking.
    if (req.method === 'GET' && p.has('brief')) {
      const out = await resume(user.id, { project: p.get('brief'), peek: true });
      const brief = typeof out === 'string' ? out : encode(out);
      return send(res, 200, { brief, tokens: Math.ceil(brief.length / 4) });
    }
    if (req.method === 'GET' && p.has('health')) return send(res, 200, await health(user.id));
    if (req.method === 'GET' && p.has('history')) return send(res, 200, { versions: await history(user.id, Number(p.get('history'))) });
    // The command palette searches by meaning as well as by words.
    if (req.method === 'GET' && p.has('find')) return send(res, 200, { results: await recall(user.id, { query: String(p.get('find')).slice(0, 200), limit: 12 }) });
    if (req.method === 'GET') {
      const memories = await list(user.id, {
        project: p.has('project') ? p.get('project') : undefined,
        kind: p.get('kind') || undefined,
        search: p.get('q') || undefined,
        status: p.get('status') || undefined,
      });
      return send(res, 200, { projects: await projects(user.id), memories, agents: await agents(user.id), agent_status: await agentStatus(user.id) });
    }
    if (req.method === 'POST') {
      const b = await body(req);
      if (p.has('bulk')) return send(res, 200, { changed: await bulk(user.id, b.ids, b.action, b.value) });
      if (p.has('rename')) { const ok = await rename(user.id, b.from, b.to); return send(res, ok ? 200 : 400, ok ? { ok } : { error: 'Could not rename. The new name may belong to a shared project.' }); }
      // Import: lines pulled from a CLAUDE.md, rules file or another assistant's memory, checked by the user first.
      if (Array.isArray(b.items)) {
        const items = b.items.filter((i) => KINDS.includes(i?.kind) && typeof i.content === 'string' && i.content.trim().length >= 3)
          .slice(0, 50).map((i) => ({ kind: i.kind, content: i.content.slice(0, 600), from: 'user' }));
        if (!items.length) return send(res, 400, { error: 'Nothing to import.' });
        const r = await remember(user.id, { items, project: b.project || '', source: 'import' });
        return send(res, r.error ? 400 : 201, r);
      }
      if (!KINDS.includes(b.kind) || typeof b.content !== 'string' || b.content.trim().length < 3) {
        return send(res, 400, { error: 'Need a kind and some content.' });
      }
      const r = await remember(user.id, { items: [{ content: b.content.slice(0, 600), kind: b.kind }], project: b.project || '', source: 'dashboard' });
      if (r.refused?.length) return send(res, 400, { error: 'That looks like a secret or key, so it was not stored.' });
      return send(res, r.error ? 400 : 201, r);
    }
    if (req.method === 'PATCH') {
      const b = await body(req);
      const ok = b.touch ? await touch(user.id, id)
        : await edit(user.id, id, { content: b.content?.slice(0, 600), status: b.status, pinned: b.pinned, settled: b.settled, expires_in_days: b.expires_in_days, project: b.project });
      return send(res, ok ? 200 : 404, { ok });
    }
    if (req.method === 'DELETE') {
      const ok = await forget(user.id, id);
      return send(res, ok ? 200 : 404, { ok });
    }
    send(res, 405, { error: 'Method not allowed.' });
  } catch (err) {
    console.error(err);
    if (err.message === 'NO_DATABASE') return send(res, 503, { error: 'No database connected yet. Add Postgres to this Vercel project and redeploy.' });
    send(res, 500, { error: 'Internal error.' });
  }
}
