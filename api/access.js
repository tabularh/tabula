import { authUser, body, cors, isAdmin, mintInvite, send, url } from '../lib/http.js';
import { db } from '../lib/db.js';
import { allow } from '../lib/limit.js';

// Early access.
//   POST            join the list with an X handle (public)
//   GET  ?mine      a signed-in user's own invite codes
//   GET             the whole list (admin)
//   POST ?approve   mark a handle invited and return its code (admin)
//   POST ?mint      make a spare code (admin)
export default async function handler(req, res) {
  if (cors(req, res)) return;
  try {
    const q = await db();
    const p = url(req).searchParams;

    if (req.method === 'GET' && p.has('mine')) {
      const user = await authUser(req);
      if (!user) return send(res, 401, { error: 'Invalid key.' });
      const r = await q('SELECT code, used_at IS NOT NULL AS used FROM invites WHERE owner = $1 ORDER BY created_at', [user.id]);
      return send(res, 200, { invites: r.rows });
    }

    if (req.method === 'POST' && !p.has('approve') && !p.has('mint')) {
      const b = await body(req);
      const handle = String(b.handle || '').trim().replace(/^@/, '').toLowerCase();
      if (!/^[a-z0-9_]{1,15}$/.test(handle)) return send(res, 400, { error: 'Enter your X handle, like @yourname.' });
      const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
      if (!(await allow(`join:${ip}`, 10, 86400))) return send(res, 429, { error: 'Too many requests from this network today.' });
      const apps = String(b.apps || '').slice(0, 200);
      await q('INSERT INTO waitlist(handle, apps) VALUES($1, $2) ON CONFLICT(handle) DO NOTHING', [handle, apps]);
      const n = (await q(`SELECT count(*)::int AS n FROM waitlist WHERE created_at <= (SELECT created_at FROM waitlist WHERE handle = $1)`, [handle])).rows[0].n;
      return send(res, 200, { ok: true, handle, position: n });
    }

    if (!isAdmin(req)) return send(res, 401, { error: 'Admin key needed.' });

    if (req.method === 'GET') {
      const list = await q(
        `SELECT w.handle, w.apps, w.status, w.created_at, w.invited_at, i.code, i.used_at
         FROM waitlist w LEFT JOIN invites i ON i.handle = w.handle AND i.owner IS NULL ORDER BY w.created_at`,
      );
      const users = (await q('SELECT count(*)::int AS n FROM users')).rows[0].n;
      return send(res, 200, { users, waitlist: list.rows });
    }
    if (req.method === 'POST' && p.has('mint')) return send(res, 201, { code: await mintInvite({ handle: String(p.get('mint') || '').slice(0, 15) }) });
    if (req.method === 'POST') {
      const handle = String(p.get('approve')).replace(/^@/, '').toLowerCase();
      const row = (await q('SELECT status FROM waitlist WHERE handle = $1', [handle])).rows[0];
      if (!row) return send(res, 404, { error: 'Not on the list.' });
      const existing = (await q('SELECT code FROM invites WHERE handle = $1 AND owner IS NULL LIMIT 1', [handle])).rows[0];
      const code = existing?.code || (await mintInvite({ handle }));
      await q(`UPDATE waitlist SET status = 'invited', invited_at = COALESCE(invited_at, now()) WHERE handle = $1`, [handle]);
      return send(res, 200, { handle, code });
    }
    send(res, 405, { error: 'Method not allowed.' });
  } catch (err) {
    console.error(err);
    if (err.message === 'NO_DATABASE') return send(res, 503, { error: 'No database connected yet.' });
    send(res, 500, { error: 'Internal error.' });
  }
}
