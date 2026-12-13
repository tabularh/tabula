// End-to-end check: one agent writes project state, others pick it up, plus limits, import and ranking.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { server } from '../dev.js';

await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
process.env.ADMIN_KEY = 'test-admin';
const admin = { authorization: 'Bearer test-admin', 'content-type': 'application/json' };
const json = (r) => r.json();
const mint = async () => (await json(await fetch(`${base}/api/access?mint=test`, { method: 'POST', headers: admin }))).code;
const create = (code) => fetch(`${base}/api/account`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
const signup = async () => (await json(await create(await mint()))).key;

// Early access: no code means no account, a code works once, and the list is admin-only.
assert.equal((await create('')).status, 403);
assert.equal((await create('TAB-NOPE-NOPE')).status, 403);
const joined = await json(await fetch(`${base}/api/access`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: '@Some_Builder', apps: 'Claude, Codex' }) }));
assert.deepEqual([joined.handle, joined.position], ['some_builder', 1]);
assert.equal((await fetch(`${base}/api/access`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: 'not a handle!' }) })).status, 400);
assert.equal((await fetch(`${base}/api/access`)).status, 401);
const approved = await json(await fetch(`${base}/api/access?approve=some_builder`, { method: 'POST', headers: admin }));
assert.match(approved.code, /^TAB-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
assert.equal((await json(await fetch(`${base}/api/access?approve=some_builder`, { method: 'POST', headers: admin }))).code, approved.code, 'approving twice gives the same code');
const invitedKey = (await json(await create(approved.code.toLowerCase()))).key;
assert.ok(invitedKey.startsWith('tb_'));
assert.equal((await create(approved.code)).status, 403, 'a code only works once');
const mine = await json(await fetch(`${base}/api/access?mine`, { headers: { authorization: `Bearer ${invitedKey}` } }));
assert.equal(mine.invites.length, 2, 'new users get two invites to pass on');
const list = await json(await fetch(`${base}/api/access`, { headers: admin }));
assert.equal(list.waitlist[0].status, 'invited');
const ids = (s) => (s.match(/saved ([\d,]+)/)?.[1] || '').split(',').map(Number);

async function agent(key, name) {
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${key}?agent=${name}`)));
  const call = async (tool, args = {}) => (await client.callTool({ name: tool, arguments: args })).content[0].text;
  const save = (kind, content, extra = {}, project = 'Tabula') => call('remember', { project, items: [{ kind, content, ...extra }] });
  return { client, call, save };
}

const key = await signup();

// Monday: Claude learns about the project and saves several things in one call.
const claude = await agent(key, 'claude');
assert.match(claude.client.getInstructions(), /call resume/);
const tools = (await claude.client.listTools()).tools;
assert.equal(tools.length, 6);
const first = ids(await claude.call('remember', { project: 'Tabula', items: [
  { kind: 'preference', content: 'Prefers TypeScript-free plain Node with no build step', global: true },
  { kind: 'architecture', content: 'Remote MCP server on Vercel functions, Postgres with full-text search' },
  { kind: 'decision', content: 'Auth is API key in URL for v1 because chat apps only accept a URL' },
  { kind: 'mistake', content: 'Do not use websearch_to_tsquery for recall, it ANDs every word and misses loose questions' },
  { kind: 'task', content: 'Add OAuth so the key is not in the URL' },
  { kind: 'task', content: 'Write setup guide per client' },
] }));
assert.equal(first.length, 6, 'batch save should store six');
const [, , decisionId, mistakeId, taskId] = first;
await claude.call('resume', { project: 'Tabula' });

// Tuesday: Codex continues with zero context of its own.
const codex = await agent(key, 'codex');
const brief = await codex.call('resume', { project: 'tabula' });
for (const s of ['architecture', 'decisions', 'mistakes', 'open_tasks', 'about_user', 'OAuth', 'plain Node']) assert.ok(brief.includes(s), `brief missing ${s}`);
// Nothing has moved since Codex looked, so a changes-only resume is nearly free.
assert.match(await codex.call('resume', { project: 'tabula', changes_only: true }), /No changes/);

// Same fact from a second agent is not stored twice. A changed decision replaces the old one.
assert.match(await codex.save('task', 'write setup guide per client'), /already had/);
await codex.save('decision', 'Auth is OAuth for chat apps, API key for CLIs', { replaces: decisionId });
await codex.call('update_task', { id: taskId, status: 'done' });

// Claude comes back and asks only for what changed.
const delta = await claude.call('resume', { project: 'tabula', changes_only: true });
assert.ok(delta.includes('OAuth for chat apps') && delta.includes('closed'), 'delta should show the new decision and closed items');
assert.ok(!delta.includes('websearch_to_tsquery'), 'delta should not repeat unchanged memories');

// Friday: a third agent sees the current state only.
const gemini = await agent(key, 'gemini');
const later = await gemini.call('resume', { project: 'tabula' });
assert.ok(later.includes('OAuth for chat apps'));
assert.ok(!later.includes('API key in URL'), 'superseded decision still in brief');
assert.ok(!later.includes('Add OAuth so'), 'finished task still open');
assert.ok((await gemini.call('recall', { query: 'how should I search memories loosely?' })).includes('websearch_to_tsquery'));
assert.match(await gemini.call('recall', { query: 'zebra migration' }), /No matching/);
assert.ok((await gemini.call('resume')).includes('projects'));
assert.match(await gemini.save('fact', 'key is sk-abcdefghijklmnopqrstuvwxyz123456'), /refused/);

// A tight budget keeps tasks and drops the rest, and says so.
const tiny = await gemini.call('resume', { project: 'tabula', budget: 100 });
assert.ok(tiny.includes('open_tasks') && tiny.includes('not shown'), 'budget should trim and report it');
assert.ok(tiny.length < later.length);

// Feedback changes ranking: a memory marked helpful moves ahead of a newer one.
await gemini.save('mistake', 'Newer but unrated mistake about deployment');
assert.equal(await gemini.call('feedback', { id: mistakeId, helped: true }), 'noted');
const ranked = await gemini.call('resume', { project: 'tabula' });
assert.ok(ranked.indexOf('websearch_to_tsquery') < ranked.indexOf('Newer but unrated'), 'helpful memory should rank first');

// Expired memories leave the brief and show as stale in search.
const { db } = await import('../lib/db.js');
const q = await db();
const temp = ids(await gemini.save('fact', 'Launch freeze is on until the conference', { expires_in_days: 3 }))[0];
assert.ok((await gemini.call('resume', { project: 'tabula' })).includes('Launch freeze'));
await q(`UPDATE memories SET expires_at = now() - interval '1 day' WHERE id = $1`, [temp]);
assert.ok(!(await gemini.call('resume', { project: 'tabula' })).includes('Launch freeze'));
assert.ok((await gemini.call('recall', { query: 'launch freeze conference' })).includes('stale'));

// Another user sees nothing of this, and a bad key is refused.
const otherKey = await signup();
const other = await agent(otherKey, 'stranger');
assert.ok(!(await other.call('resume', { project: 'tabula' })).includes('OAuth'));
assert.match(await other.call('forget', { id: taskId }), /no memory/);
const bad = await fetch(`${base}/mcp/tb_wrong`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
assert.equal(bad.status, 401);

// Dashboard API, export, import into another account, and account wipe.
const auth = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
const listed = await (await fetch(`${base}/api/memories`, { headers: auth })).json();
assert.equal(listed.projects[0].project, 'tabula');
assert.ok(listed.memories.some((m) => m.source === 'codex'));
const dump = await (await fetch(`${base}/api/account`, { headers: auth })).json();
const into = { authorization: `Bearer ${otherKey}`, 'content-type': 'application/json' };
const restored = await (await fetch(`${base}/api/account?restore=1`, { method: 'POST', headers: into, body: JSON.stringify(dump) })).json();
assert.equal(restored.saved, dump.memories.length);
assert.ok((await other.call('resume', { project: 'tabula' })).includes('OAuth for chat apps'), 'restored account should have the project');
assert.equal((await (await fetch(`${base}/api/account?restore=1`, { method: 'POST', headers: into, body: JSON.stringify(dump) })).json()).saved, 0, 'second import adds nothing');
assert.equal((await fetch(`${base}/api/account`, { method: 'DELETE', headers: auth })).status, 200);
assert.equal((await fetch(`${base}/api/memories`, { headers: auth })).status, 401);

// Size check on a fuller project: the brief in TOON vs JSON, and a changes-only resume vs a full one.
const { resume } = await import('../lib/store.js');
const k2 = await signup();
const a = await agent(k2, 'bench');
for (const kind of ['architecture', 'decision', 'mistake', 'task']) {
  await a.call('remember', { project: 'bench', items: Array.from({ length: 8 }, (_, i) => ({ kind, content: `Sample ${kind} number ${i} about the payment service retry and queue design` })) });
}
const full = await a.call('resume', { project: 'bench', budget: 4000 });
const uid = (await q('SELECT id FROM users ORDER BY created_at DESC LIMIT 1')).rows[0].id;
const asJson = JSON.stringify(await resume(uid, { project: 'bench', budget: 4000, agent: 'x' }));
await a.save('task', 'One new task since last look', {}, 'bench');
const change = await a.call('resume', { project: 'bench', changes_only: true });
const t = (s) => Math.ceil(s.length / 4);
const schema = t(JSON.stringify(tools)) + t(a.client.getInstructions());

// Signup attempts are limited per network. This run has made enough that the next one is refused, even with a good code.
let last = 0;
for (let i = 0; i < 25 && last !== 429; i++) last = (await create(await mint())).status;
assert.equal(last, 429);

console.log(`\n${ranked}\n`);
console.log('All checks passed.');
console.log(`Full brief, 32 memories: about ${t(full)} tokens in TOON vs ${t(asJson)} as JSON (${Math.round((1 - full.length / asJson.length) * 100)}% smaller).`);
console.log(`Changes-only resume after one edit: about ${t(change)} tokens (${Math.round((1 - change.length / full.length) * 100)}% smaller than the full brief).`);
console.log(`Fixed cost per conversation (tool list + instructions): about ${schema} tokens for ${tools.length} tools.`);
server.close();
process.exit(0);
