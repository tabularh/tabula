import { authUser, body, cors, mintAppKey, send, url } from '../lib/http.js';
import { db } from '../lib/db.js';
import { confirm, limits, linkMessage, linkWallet, quote } from '../lib/plans.js';
import { createLink, createPack, deletePack, joinShare, listLinks, listPacks, revokeLink, shareCode, sharesFor, unshare, usePack } from '../lib/social.js';

// Dashboard features beyond the memory list: app keys, shared projects, brief links, packs and the plan.
//   /api/hub?op=keys|share|links|packs|plan   GET lists, POST creates, DELETE removes.
export default async function handler(req, res) {
  if (cors(req, res)) return;
  try {
    const user = await authUser(req);
    if (!user) return send(res, 401, { error: 'Invalid key.' });
    const p = url(req).searchParams, op = p.get('op'), m = req.method, b = m === 'GET' || m === 'DELETE' ? {} : await body(req);
    const q = await db();
    const ok = (r) => send(res, r?.error ? 400 : 200, r);

    if (op === 'keys') {
      if (m === 'GET') return ok({ keys: (await q('SELECT id, label, created_at, last_used FROM app_keys WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC', [user.id])).rows });
      if (m === 'POST') {
        const label = String(b.label || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 30);
        if (!label) return ok({ error: 'Name the app this key is for.' });
        return ok({ ...(await mintAppKey(user.id, label)), label });
      }
      if (m === 'DELETE') return ok({ ok: (await q('UPDATE app_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id', [Number(p.get('id')), user.id])).rows.length > 0 });
    }
    if (op === 'share') {
      if (m === 'GET') return ok(await sharesFor(user.id));
      if (m === 'POST') return ok(b.code ? await joinShare(user.id, b.code) : await shareCode(user.id, b.project));
      if (m === 'DELETE') return ok({ ok: await unshare(user.id, p.get('project'), p.get('member') || null) });
    }
    if (op === 'links') {
      if (m === 'GET') return ok({ links: await listLinks(user.id) });
      if (m === 'POST') return ok(await createLink(user.id, b.project, b.days));
      if (m === 'DELETE') return ok({ ok: await revokeLink(user.id, p.get('token')) });
    }
    if (op === 'packs') {
      if (m === 'GET') return ok({ packs: await listPacks(user.id) });
      if (m === 'POST') return ok(b.use ? await usePack(user.id, b.use, b.project) : await createPack(user.id, b));
      if (m === 'DELETE') return ok({ ok: await deletePack(user.id, p.get('slug')) });
    }
    if (op === 'plan') {
      if (m === 'GET') {
        const ts = Date.now();
        return ok({ ...(await quote(user.id)), limits: await limits(user.id), sign: { ts, message: linkMessage(user.id, ts) } });
      }
      if (m === 'POST') return ok(b.tx ? await confirm(user.id, b.tx) : await linkWallet(user.id, b));
    }
    send(res, 404, { error: 'Unknown operation.' });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: 'Internal error.' });
  }
}
