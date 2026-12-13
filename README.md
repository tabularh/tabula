# Tabula

One persistent memory shared by all your AI apps and agents. Any app that supports MCP connects to it by URL, so what you tell one agent is there for the next.

## What's in here

```
api/mcp.js        MCP endpoint (Streamable HTTP, stateless)
api/account.js    create a memory space, export it, delete it
api/memories.js   dashboard API
lib/mcp.js        the five tools and the instructions agents receive
lib/store.js      memory logic: dedupe, supersede, resume brief, search
lib/db.js         Postgres in production, embedded PGlite locally
public/index.html landing page
public/app.html   dashboard
test/handoff.js   end-to-end test: three agents, one project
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
- `npm run bench` writes `BENCHMARK.md` with current numbers.

## Any agent, not just MCP clients

- `public/tabula.mjs` is a one-file CLI served at `/tabula.mjs`. It reads and writes memory from the shell (`resume`, `save`, `recall`) and installs Tabula into Claude Code, Hermes, Codex, Cursor and Gemini CLI.
- For Claude Code it also adds two hooks: one loads the brief at every session start, and one asks the model to save every few turns if nothing was saved.
- `api/v1.js` is a plain HTTP API (`/v1/resume`, `/v1/remember`, `/v1/recall`) for anything that can make a web request.
- `/docs` has the commands for each agent.

## Poisoned-memory guard

Saves that contain a wallet address, an order about moving money, an instruction to ignore rules or hide things from the user, a command to run, or that an agent marks as coming from outside content, are stored as `held`. Held memories are hidden from every brief and search until the user approves them in the dashboard. The patterns are in `lib/store.js`.

## Limits

20 signup attempts per network per day, 120 requests a minute and 500 saves a day per account, 5,000 memories per account. Change them in `lib/limit.js`.

## Search by meaning (optional)

Set `GEMINI_API_KEY` in the project's environment variables and redeploy. New memories are then embedded on save and `recall` blends keyword and meaning matches. Without the key, search is keyword-only and nothing else changes. Needs pgvector, which Neon has.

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
3. Deploy. Tables are created automatically on first request.
4. Open `/app`, create a memory, and copy the connect snippet for each app.

## Connecting apps

The dashboard generates the exact snippet per app. The MCP URL looks like:

```
https://YOUR-DOMAIN/mcp/tb_yourkey?agent=claude
```

`agent` is optional and only labels which app saved a memory. CLI agents can send the key as an `Authorization: Bearer` header to `/mcp` instead. Config syntax in each app changes from time to time, so check the app's own MCP docs if a snippet is rejected.

## Known limits in v1

- Auth is a secret key in the URL. Treat the URL like a password. OAuth is the next step.
- Search by meaning is written but has not been run against a live key yet.
- Memories are not encrypted at the application level. They rely on the database's own encryption at rest.
