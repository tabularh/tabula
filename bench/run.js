// Measures what Tabula costs an agent on a realistic project, against the naive approach of handing over everything.
// Token counts use the common estimate of 4 characters per token. Run: npm run bench
import { writeFileSync } from 'node:fs';
import { encode } from '@toon-format/toon';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.env.ADMIN_KEY = 'bench';
process.env.TABULA_TEST_EMBED = '1';
const { server } = await import('../dev.js');
const { db } = await import('../lib/db.js');
const store = await import('../lib/store.js');
const { mintInvite, createUser } = await import('../lib/http.js');

await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
const q = await db();
const key = await createUser(await mintInvite());
const uid = (await q('SELECT id FROM users LIMIT 1')).rows[0].id;
const t = (v) => Math.ceil((typeof v === 'string' ? v : encode(v)).length / 4);

// A project with 72 memories across six areas, the size a few weeks of real work produces.
const areas = {
  auth: ['sign-in uses passkeys with email as backup', 'sessions last 30 days and refresh silently', 'OAuth callback must validate the state value', 'rate-limit login attempts per network'],
  payments: ['charge a flat monthly plan in stablecoins', 'webhooks are retried five times with backoff', 'never trust the amount sent by the browser', 'refunds go through the admin page only'],
  search: ['keyword search first, meaning search second', 'cap results at eight per query', 'index is rebuilt nightly, not on every write', 'do not AND every search word'],
  deploy: ['ship from main, preview every branch', 'database setup runs once per release', 'keep the function and database in one region', 'roll back by redeploying the last good build'],
  ui: ['headlines use the display font only', 'dashboard is light, landing hero is cobalt', 'no modal for destructive actions, use two clicks', 'forms keep their state on error'],
  data: ['memories are one line, 600 characters at most', 'old decisions are replaced, not edited', 'exports are plain JSON', 'deleted accounts are wiped the same day'],
};
const kinds = ['decision', 'architecture', 'mistake', 'task'];
for (const [area, lines] of Object.entries(areas)) {
  const items = lines.flatMap((line, i) => [
    { kind: kinds[i % 4], content: `${area}: ${line}` },
    { kind: kinds[(i + 1) % 4], content: `${area}: follow-up on "${line.split(' ').slice(0, 4).join(' ')}" still needs a test` },
    { kind: kinds[(i + 2) % 4], content: `${area}: earlier we got "${line.split(' ').slice(0, 3).join(' ')}" wrong once, see notes` },
  ]);
  for (let i = 0; i < items.length; i += 10) await store.remember(uid, { items: items.slice(i, i + 10), project: 'shop', source: 'bench' });
}
await store.remember(uid, { items: [{ kind: 'preference', content: 'Prefers short answers and plain Node', global: true }], project: 'shop', source: 'bench' });

const everything = (await store.list(uid)).map(({ id, project, kind, content, status, source, created_at, updated_at }) => ({ id, project, kind, content, status, source, created_at, updated_at }));
const naive = Math.ceil(JSON.stringify(everything).length / 4);

const full = await store.resume(uid, { project: 'shop', agent: 'a' });
let n = q.count; await store.resume(uid, { project: 'shop', agent: 'a' }); const warmTrips = q.count - n;
const focused = await store.resume(uid, { project: 'shop', agent: 'a', task: 'fix the OAuth login callback bug' });
await store.remember(uid, { items: [{ kind: 'task', content: 'auth: add a test for the state check' }], project: 'shop', source: 'b' });
const delta = await store.resume(uid, { project: 'shop', agent: 'a', changes_only: true });

const tools = async (extra = '') => {
  const c = new Client({ name: 'bench', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${key}?agent=bench${extra}`)));
  return Math.ceil(JSON.stringify((await c.listTools()).tools).length / 4) + Math.ceil(c.getInstructions().length / 4);
};
const fullTools = await tools(), liteTools = await tools('&tools=lite');

const pct = (a, b) => `${Math.round((1 - a / b) * 100)}% less`;
const rows = [
  ['Hand over every memory as JSON (naive baseline)', naive, ''],
  ['Tabula full brief (default 600-token budget)', t(full), pct(t(full), naive)],
  ['Tabula brief for a stated task', t(focused), pct(t(focused), naive)],
  ['Tabula changes-only brief after one edit', t(delta), pct(t(delta), naive)],
];
const md = `# Tabula benchmark

Project: ${everything.length} memories across six areas. Tokens are estimated at 4 characters each.
These are Tabula's own numbers against a naive baseline. They are not a comparison with other memory products.

## What an agent reads to get up to speed

| Approach | Tokens | vs baseline |
| --- | ---: | --- |
${rows.map((r) => `| ${r[0]} | ${r[1]} | ${r[2]} |`).join('\n')}

## Fixed cost in every conversation

| Mode | Tokens |
| --- | ---: |
| All six tools plus instructions | ${fullTools} |
| Lite mode (resume and remember) | ${liteTools} |
| Claude Code with hooks, brief loaded for you | 0 for reading |

## Database work per read

A repeat resume is served from the stored brief in ${warmTrips} round trip${warmTrips === 1 ? '' : 's'}.

Generated ${new Date().toISOString().slice(0, 10)} by \`npm run bench\`.
`;
writeFileSync(new URL('../BENCHMARK.md', import.meta.url), md);
console.log(md);
server.close();
process.exit(0);
