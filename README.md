# Tabula

One persistent memory for all your AI agents. Tell one about your project and the rest already know. Any app that supports MCP connects by URL, and anything else can use the CLI or the plain HTTP API.

Live at [tabula.run](https://tabula.run). Docs at [tabula.run/docs](https://tabula.run/docs).

## Status

- **Early access.** Accounts need an invite code. Join the list at tabula.run with your X handle and codes are sent by DM. Each new account gets two codes to pass on.
- **Working today:** shared memory over MCP, the CLI and HTTP, automatic loading in Claude Code, the poisoned-memory guard, search by keyword and by meaning, the dashboard, export (JSON or Markdown), import and account deletion.
- **Dashboard extras:** pin rules that go to every agent on every resume, flags for memories that may disagree (agents are told to check with you until you pick), a preview of exactly what an agent sees, paste-to-import from a CLAUDE.md, rules file or another assistant's memory (screened like any other save), and an activity feed of which app saved what.
- **Not built yet:** sign-in with accounts (access is by secret key for now), OAuth for connectors, paid plans.
- **Tabula has no token yet.** If one launches, it will be announced on the project's X account first. Anything trading under the Tabula name before that is not ours.


### New on December 16

- **Brief links.** A private, read-only link to a project's brief that any AI can open, including ones that can't connect over MCP. Links expire (1 to 30 days) and can be revoked. Served at `/b/<token>` as plain text.
- **Shared projects.** The owner makes a one-time `TBS-` code, a teammate joins with it, and both people's agents read and write the same project. It stays in the owner's memory. Each person's about-me and rules never cross over.
- **Memory packs.** Publish a project's memory as a page at `/p/<slug>` that others add to their Tabula in one click. Tasks and anything the screen flags (wallet addresses, instructions to agents) are left out, and adding a pack goes through the same screen.
- **Memory health.** Near-duplicates by meaning, open tasks untouched for 14 days and facts untouched for 60, each with a one-tap fix. Clash flags now also use meaning when embeddings are on.
- **Per-app keys.** A separate key per app, with last-used times, that can be revoked alone. App keys reach the memory but never the dashboard.
- **Dashboard:** one-click install for Cursor and VS Code, when each app was last seen, undo on deletes and other changes, a command palette (Cmd or Ctrl K) that searches by meaning, rename and move, bulk actions, edit history, expiry, and install as an app.
- **Plans.** Pro is priced in dollars and paid in USDG, or in $TBLA at half price, with an extra discount for holding $TBLA. Payment is a plain transfer from a linked wallet, checked on Robinhood Chain by the server. It stays off, with everything unlocked, until `TREASURY_ADDRESS` and `TBLA_ADDRESS` are set. Optional: `PRO_USD` (default 8), `HOLD_TIERS` (default `25:10,100:25,500:50`, dollars held : percent off), `TBLA_USD` to fix the price, `ROBINHOOD_RPC`.

## What's in here

```
api/mcp.js         MCP endpoint (Streamable HTTP, stateless)
api/v1.js          plain HTTP API: /v1/resume, /v1/remember, /v1/recall
api/account.js     create an account with an invite code, export, import, delete
api/access.js      early-access list, invite codes, admin approval
api/memories.js    dashboard API
lib/mcp.js         the six tools and the instructions agents receive
lib/store.js       memory logic: dedupe, supersede, brief, search, screening
lib/embed.js       embeddings for search by meaning (optional)
lib/limit.js       rate limits and account caps
lib/db.js          Postgres in production, embedded PGlite locally
lib/http.js        auth, invite codes, request helpers
public/index.html  landing page with the early-access form
public/app.html    dashboard: first-run guide, memories, pins, clashes, agent preview, import, activity, invites, your data
public/admin.html  early-access admin: approve handles, copy the DM
public/docs.html   setup for each agent
public/tabula.mjs  one-file CLI and installer
test/handoff.js    end-to-end test across agents
bench/run.js       token and round-trip benchmark, writes BENCHMARK.md
```

## Tools agents get

| Tool | What it does |
| --- | --- |
| `resume` | Current state of a project in one small brief. `budget` caps its size in tokens. `changes_only` returns just what moved since that agent last looked. No project lists projects. |
| `remember` | Save up to 10 memories in one call as preference, fact, decision, architecture, mistake or task. `replaces` supersedes an old one, `expires_in_days` lets it go stale. |
| `recall` | Search memories by keywords, and by meaning when embeddings are on. |
| `update_task` | Mark a task done or reopen it. |
| `feedback` | Say whether a memory helped. Helpful ones are returned first. |
| `forget` | Delete a memory. |

Read results come back in TOON, a compact table format, to keep token use down.

## Efficiency

- A repeat `resume` is one database round trip, served from a stored brief that is rebuilt only after a write.
- `task` on `resume` returns only memories related to the job in hand. `changes_only` returns only what moved.
- `?tools=lite` on the connect URL loads two tools in place of six.
- Database setup runs once per release (see `VERSION` in `lib/db.js`), not on every cold start.
- Search-by-meaning data is stored at half precision.
- `npm run bench` writes `BENCHMARK.md` with current numbers. On the last run, 73 memories cost 4,225 tokens as plain JSON, 491 as a full brief, 207 as a task brief and 29 as changes only.

## Any agent, not just MCP clients

- `public/tabula.mjs` is a one-file CLI served at `/tabula.mjs`. It reads and writes memory from the shell (`resume`, `save`, `recall`) and installs Tabula into Claude Code, Hermes, Codex, Cursor and Gemini CLI.
- For Claude Code it also adds two hooks: one loads the brief at every session start, and one asks the model to save every few turns if nothing was saved.
- `api/v1.js` is a plain HTTP API (`/v1/resume`, `/v1/remember`, `/v1/recall`) for anything that can make a web request.
- `/docs` has the commands for each agent.

## Poisoned-memory guard

Saves that contain a wallet address, an order about moving money, an instruction to ignore rules or hide things from the user, a command to run, or that an agent marks as coming from outside content, are stored as `held`. Held memories are hidden from every brief and search until the user approves them in the dashboard. Secrets such as private keys, API tokens and seed phrases are refused outright and never stored. The patterns are in `lib/store.js`.

## Early access

- Creating an account needs a valid invite code. Each code works once.
- The landing page collects an X handle and the apps someone uses, and puts them on the list.
- `/admin` lists who is waiting. Approving a handle mints a code and gives you a DM to copy. It needs the `ADMIN_KEY` environment variable.
- Every new account gets two invite codes of its own, shown in the dashboard.

## Limits

20 signup attempts per network per day, 120 requests a minute and 500 saves a day per account, 5,000 memories per account. Change them in `lib/limit.js`.

## Search by meaning (optional)

Set `GEMINI_API_KEY` in the project's environment variables and redeploy. New memories are then embedded on save and `recall` blends keyword and meaning matches. Without the key, search is keyword-only and nothing else changes. Needs pgvector, which Neon has. Memories saved before the key was added are embedded a few at a time as new ones are saved.

When this is on, the text of each memory is sent to Google to be embedded. Say so to your users.

## Run locally

```
npm install
npm run dev      # http://localhost:3000, data in .pgdata
npm test         # runs the handoff test against an in-memory database
```

No database setup is needed locally.

## Deploy to Vercel

1. Push this folder to a GitHub repo and import it in Vercel. Framework preset: Other. No build command.
2. Add a Postgres database (Neon from the Vercel Marketplace works) and make sure `DATABASE_URL` is set for the project. Use the pooled connection string.
3. Set `ADMIN_KEY` to a long random string. Optionally set `GEMINI_API_KEY` for search by meaning.
4. Deploy. Tables are created automatically on first request.
5. Open `/admin`, sign in with the admin key and mint yourself an invite code.
6. Open `/app`, create your account with the code, and copy the connect snippet for each app.

## Connecting apps

The dashboard generates the exact snippet per app. The MCP URL looks like:

```
https://YOUR-DOMAIN/mcp/tb_yourkey?agent=claude
```

`agent` is optional and only labels which app saved a memory. CLI agents can send the key as an `Authorization: Bearer` header to `/mcp` instead. Config syntax in each app changes from time to time, so check the app's own MCP docs if a snippet is rejected.

## Known limits

- Auth is a secret key in the URL. Treat the URL like a password. OAuth is the next step.
- Memories are not encrypted at the application level. They rely on the database's own encryption at rest.
- The Claude Code hooks and the Hermes installer pass the automated tests but have had little use on real machines yet.
- Whether ChatGPT can save memories depends on the plan and how it handles custom connectors. Reading works wherever the connector loads.
