// Tests for the December 16 features: app keys, shared projects, brief links, packs, health, bulk edits,
// rename, history, expiry, agent status and plans. Runs against the local server with PGlite.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { server } from '../dev.js';
import { db } from '../lib/db.js';

await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
process.env.ADMIN_KEY = 'test-admin';
process.env.TABULA_TEST_EMBED = '1';
const json = (r) => r.json();
const signup = async () => {
  const code = (await json(await fetch(`${base}/api/access?mint=t`, { method: 'POST', headers: { authorization: 'Bearer test-admin' } }))).code;
  return (await json(await fetch(`${base}/api/account`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) }))).key;
};
const H = (k) => ({ authorization: `Bearer ${k}`, 'content-type': 'application/json' });
const get = async (k, path) => json(await fetch(base + path, { headers: H(k) }));
const post = async (k, path, b, method = 'POST') => json(await fetch(base + path, { method, headers: H(k), body: JSON.stringify(b) }));
const del = async (k, path) => json(await fetch(base + path, { method: 'DELETE', headers: H(k) }));
async function agent(urlKey, name) {
  const client = new Client({ name: name || 'app', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${urlKey}${name ? `?agent=${name}` : ''}`)));
  return async (tool, args = {}) => (await client.callTool({ name: tool, arguments: args })).content[0].text;
}

const ana = await signup(), ben = await signup();

// Per-app keys: work for MCP, name the app, can't open the dashboard, and stop working once revoked.
const k = await post(ana, '/api/hub?op=keys', { label: 'Cursor' });
assert.ok(k.key.startsWith('tb_') && k.label === 'cursor');
const cur = await agent(k.key);
await cur('remember', { project: 'shop', items: [{ kind: 'decision', content: 'Checkout runs on Stripe hosted pages' }] });
const a1 = await get(ana, '/api/memories');
assert.equal(a1.memories[0].source, 'cursor', 'an app key labels its saves');
assert.ok(a1.agent_status.some((s) => s.agent === 'cursor'), 'agent status lists the app');
assert.equal((await fetch(`${base}/api/memories`, { headers: H(k.key) })).status, 401, 'an app key cannot open the dashboard');
await del(ana, `/api/hub?op=keys&id=${k.id}`);
assert.equal((await fetch(`${base}/v1/resume?project=shop`, { headers: H(k.key) })).status, 401, 'a revoked key stops working');

// Shared projects: one-time code, both people's agents read and write the same project,
// and the owner's personal memories never reach the teammate.
const claudeA = await agent(ana, 'claude');
await claudeA('remember', { project: 'shop', items: [{ kind: 'preference', content: 'Ana likes very short replies', global: true }, { kind: 'task', content: 'Finish the refund flow' }] });
const code = (await post(ana, '/api/hub?op=share', { project: 'shop' })).code;
assert.match(code, /^TBS-/);
assert.equal((await post(ben, '/api/hub?op=share', { code })).project, 'shop');
assert.ok((await post(ben, '/api/hub?op=share', { code })).error, 'a share code works once');
const claudeB = await agent(ben, 'claude');
const bBrief = await claudeB('resume', { project: 'shop' });
assert.ok(bBrief.includes('refund flow') && bBrief.includes('Stripe'), 'the teammate sees the shared project');
assert.ok(!bBrief.includes('short replies'), "the owner's about-me never reaches the teammate");
assert.ok(bBrief.includes('shared'), 'the brief says the project is shared');
await claudeB('remember', { project: 'shop', items: [{ kind: 'decision', content: 'Refunds go back to the original card' }, { kind: 'preference', content: 'Ben writes in British English', global: true }] });
const aBrief = await claudeA('resume', { project: 'shop' });
assert.ok(aBrief.includes('original card'), "the teammate's save reaches the owner");
assert.ok(!aBrief.includes('British'), "the teammate's about-me stays theirs");
assert.ok((await get(ben, '/api/memories')).projects.some((p) => p.project === 'shop' && p.shared));
const taskId = (await get(ana, '/api/memories?project=shop&kind=task')).memories[0].id;
assert.match(await claudeB('update_task', { id: taskId, status: 'done' }), /done/, 'a teammate can close a shared task');
const outsider = await signup();
assert.equal((await post(outsider, `/api/memories?id=${taskId}`, { status: 'active' }, 'PATCH')).ok, false, 'strangers cannot touch it');
await del(ben, '/api/hub?op=share&project=shop');
assert.ok(!(await agent(ben, 'claude').then((c) => c('resume', { project: 'shop' }))).includes('refund'), 'after leaving, the project is gone');

// Brief links: plain text any AI can read, and dead once revoked.
const link = await post(ana, '/api/hub?op=links', { project: 'shop', days: 3 });
const page = await (await fetch(`${base}/b/${link.token}`)).text();
assert.ok(page.includes('Project brief: shop') && page.includes('Stripe'));
assert.ok(!page.includes('short replies') || page.includes('about_user'), 'link shows the project brief');
await del(ana, `/api/hub?op=links&token=${link.token}`);
assert.equal((await fetch(`${base}/b/${link.token}`)).status, 404);

// Packs: published without anything risky, added by someone else through the screened path.
await claudeA('remember', { project: 'stack', items: [{ kind: 'preference', content: 'Use pnpm, never npm' }, { kind: 'architecture', content: 'Next.js app router with server actions' }] });
const db0 = await db();
await db0(`INSERT INTO memories(user_id, project, kind, content) SELECT user_id, 'stack', 'fact', 'Payouts go to 0x${'ab'.repeat(20)}' FROM memories WHERE source = 'claude' LIMIT 1`);
const pack = await post(ana, '/api/hub?op=packs', { project: 'stack', title: 'My Next.js stack' });
assert.equal(pack.count, 2, 'the wallet address is left out of the pack');
assert.equal(pack.left_out, 1);
const html = await (await fetch(`${base}/p/${pack.slug}`)).text();
assert.ok(html.includes('My Next.js stack') && html.includes('pnpm'));
const used = await post(outsider, '/api/hub?op=packs', { use: pack.slug, project: 'nextjs' });
assert.equal(used.saved.length, 2);
assert.equal((await json(await fetch(`${base}/p/${pack.slug}?format=json`))).imports, 1);

// Bulk edits, rename, history and expiry.
const ids = (await get(ana, '/api/memories?project=stack')).memories.map((m) => m.id);
assert.equal((await post(ana, '/api/memories?bulk', { ids, action: 'move', value: 'web' })).changed, ids.length);
assert.equal((await post(ana, '/api/memories?rename', { from: 'web', to: 'website' })).ok, true);
assert.equal((await get(ana, '/api/memories?project=website')).memories.length, ids.length);
await post(ana, `/api/memories?id=${ids[0]}`, { content: 'Use pnpm 9, never npm' }, 'PATCH');
const h = await get(ana, `/api/memories?history=${ids[0]}`);
assert.ok(h.versions.length === 1 && h.versions[0].content.length > 0, 'an edit keeps the old wording');
await post(ana, `/api/memories?id=${ids[0]}`, { expires_in_days: 2 }, 'PATCH');
assert.ok((await get(ana, '/api/memories?project=website')).memories.find((m) => m.id === ids[0]).expires_at);

// Health: an untouched old task shows up, and "still true" clears it.
await db0(`UPDATE memories SET updated_at = now() - interval '20 days' WHERE id = $1`, [ids[1]]);
await db0(`UPDATE memories SET kind = 'task' WHERE id = $1`, [ids[1]]);
assert.ok((await get(ana, '/api/memories?health')).stale_tasks.some((t) => t.id === ids[1]));
await post(ana, `/api/memories?id=${ids[1]}`, { touch: true }, 'PATCH');
assert.ok(!(await get(ana, '/api/memories?health')).stale_tasks.some((t) => t.id === ids[1]));

// Search by meaning from the palette.
assert.ok((await get(ana, '/api/memories?find=package%20manager%20pnpm')).results.length > 0);

// Plans: off until the treasury and token are set, and everyone has the Pro limits meanwhile.
const plan = await get(ana, '/api/hub?op=plan');
assert.equal(plan.live, false);
assert.equal(plan.limits.plan, 'early');
assert.equal(plan.pay_usdg, 8);
assert.equal(plan.pay_tbla_usd, 4, '$TBLA is half price');
assert.match(plan.sign.message, /Link this wallet/);
assert.ok((await post(ana, '/api/hub?op=plan', { tx: '0x' + 'a'.repeat(64) })).error);

console.log('Feature checks passed.');
server.close();
process.exit(0);
