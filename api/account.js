import { authUser, body, cors, createUser, send, url } from '../lib/http.js';
import { LIMITS, allow } from '../lib/limit.js';
import { deleteUser, list, restore } from '../lib/store.js';

// POST creates a memory space and returns its key once. POST ?restore imports an exported file.
// GET exports everything. DELETE wipes the account.
export default async function handler(req, res) {
  if (cors(req, res)) return;
  try {
    const restoring = url(req).searchParams.has('restore');
    if (req.method === 'POST' && !restoring) {
      const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
      if (!(await allow(`signup:${ip}`, LIMITS.signupsPerIpPerDay, 86400))) return send(res, 429, { error: 'Too many new memories from this network today. Try again tomorrow.' });
      const key = await createUser((await body(req)).code);
      if (!key) return send(res, 403, { error: 'That invite code is not valid or has been used. Tabula is in early access.' });
      return send(res, 201, { key });
    }
    const user = await authUser(req);
    if (!user) return send(res, 401, { error: 'Invalid key.' });
    if (req.method === 'POST') {
      const b = await body(req);
      if (!Array.isArray(b.memories)) return send(res, 400, { error: 'Expected an exported Tabula file.' });
      return send(res, 200, await restore(user.id, b.memories));
    }
    if (req.method === 'GET') return send(res, 200, { exported_at: new Date().toISOString(), memories: await list(user.id) });
    if (req.method === 'DELETE') {
      await deleteUser(user.id);
      return send(res, 200, { deleted: true });
    }
    send(res, 405, { error: 'Method not allowed.' });
  } catch (err) {
    console.error(err);
    if (err.message === 'NO_DATABASE') return send(res, 503, { error: 'No database connected yet. Add Postgres to this Vercel project and redeploy.' });
    send(res, 500, { error: 'Internal error.' });
  }
}
