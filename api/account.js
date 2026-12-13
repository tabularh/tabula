import { authUser, cors, createUser, send } from '../lib/http.js';
import { deleteUser, list } from '../lib/store.js';

// POST creates a memory space and returns its key once.
// GET exports everything. DELETE wipes the account.
export default async function handler(req, res) {
  if (cors(req, res)) return;
  try {
    if (req.method === 'POST') return send(res, 201, { key: await createUser() });
    const user = await authUser(req);
    if (!user) return send(res, 401, { error: 'Invalid key.' });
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
