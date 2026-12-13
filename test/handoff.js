// End-to-end check: one agent writes project state, a second agent picks it up.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { server } from '../dev.js';

await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
const signup = async () => (await (await fetch(`${base}/api/account`, { method: 'POST' })).json()).key;

async function agent(key, name) {
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${key}?agent=${name}`)));
  const call = async (tool, args = {}) => (await client.callTool({ name: tool, arguments: args })).content[0].text;
  return { client, call };
}

const key = await signup();

// Monday: Claude learns about the project.
const claude = await agent(key, 'claude');
assert.match(claude.client.getInstructions(), /call resume/);
assert.equal((await claude.client.listTools()).tools.length, 5);
await claude.call('remember', { kind: 'preference', content: 'Prefers TypeScript-free plain Node with no build step' });
await claude.call('remember', { kind: 'architecture', project: 'Tabula', content: 'Remote MCP server on Vercel functions, Postgres with full-text search' });
const d1 = await claude.call('remember', { kind: 'decision', project: 'Tabula', content: 'Auth is API key in URL for v1 because chat apps only accept a URL' });
await claude.call('remember', { kind: 'mistake', project: 'Tabula', content: 'Do not use websearch_to_tsquery for recall, it ANDs every word and misses loose questions' });
const t1 = await claude.call('remember', { kind: 'task', project: 'Tabula', content: 'Add OAuth so the key is not in the URL' });
await claude.call('remember', { kind: 'task', project: 'tabula', content: 'Write setup guide per client' });
const taskId = Number(t1.match(/\d+/)[0]);
const decisionId = Number(d1.match(/\d+/)[0]);

// Tuesday: Codex continues with zero context of its own.
const codex = await agent(key, 'codex');
const brief = await codex.call('resume', { project: 'tabula' });
for (const s of ['architecture', 'decisions', 'mistakes', 'open_tasks', 'about_user', 'OAuth', 'plain Node']) assert.ok(brief.includes(s), `brief missing ${s}`);

// Same fact from a second agent is not stored twice.
assert.match(await codex.call('remember', { kind: 'task', project: 'Tabula', content: 'write setup guide per client' }), /Already stored/);
// A changed decision replaces the old one.
await codex.call('remember', { kind: 'decision', project: 'tabula', content: 'Auth is OAuth for chat apps, API key for CLIs', replaces: decisionId });
await codex.call('update_task', { id: taskId, status: 'done' });

// Friday: a third agent sees the current state only.
const gemini = await agent(key, 'gemini');
const later = await gemini.call('resume', { project: 'tabula' });
assert.ok(later.includes('OAuth for chat apps'));
assert.ok(!later.includes('API key in URL'), 'superseded decision still in brief');
assert.ok(!later.includes('Add OAuth so'), 'finished task still open');
assert.ok((await gemini.call('recall', { query: 'how should I search memories loosely?' })).includes('websearch_to_tsquery'));
assert.match(await gemini.call('recall', { query: 'zebra migration' }), /No matching/);
assert.ok((await gemini.call('resume')).includes('projects'));
assert.match(await gemini.call('remember', { kind: 'fact', content: 'key is sk-abcdefghijklmnopqrstuvwxyz123456' }), /secret/i);

// Another user sees nothing of this, and a bad key is refused.
const other = await agent(await signup(), 'stranger');
assert.ok(!(await other.call('resume', { project: 'tabula' })).includes('OAuth'));
assert.match(await other.call('forget', { id: taskId }), /No memory/);
const bad = await fetch(`${base}/mcp/tb_wrong`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
assert.equal(bad.status, 401);

// Dashboard API, export and account wipe.
const auth = { authorization: `Bearer ${key}` };
const listed = await (await fetch(`${base}/api/memories`, { headers: auth })).json();
assert.equal(listed.projects[0].project, 'tabula');
assert.ok(listed.memories.some((m) => m.source === 'codex'));
assert.equal((await fetch(`${base}/api/account`, { method: 'DELETE', headers: auth })).status, 200);
assert.equal((await fetch(`${base}/api/memories`, { headers: auth })).status, 401);

// How much smaller is the TOON brief than the same data as JSON?
const { resume } = await import('../lib/store.js');
const { db } = await import('../lib/db.js');
const k2 = await signup();
const a = await agent(k2, 'bench');
for (let i = 0; i < 8; i++) {
  for (const kind of ['architecture', 'decision', 'mistake', 'task']) {
    await a.call('remember', { kind, project: 'bench', content: `Sample ${kind} number ${i} about the payment service retry and queue design` });
  }
}
const toon = await a.call('resume', { project: 'bench' });
const q = await db();
const uid = (await q('SELECT id FROM users ORDER BY created_at DESC LIMIT 1')).rows[0].id;
const json = JSON.stringify(await resume(uid, { project: 'bench' }));
console.log(`\n${later}\n`);
console.log(`All checks passed. Brief size: TOON ${toon.length} chars vs JSON ${json.length} chars (${Math.round((1 - toon.length / json.length) * 100)}% smaller).`);
server.close();
process.exit(0);
