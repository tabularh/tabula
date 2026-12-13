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
| `resume` | Current state of a project in one small brief. No project lists projects. |
| `remember` | Save one line as a preference, fact, decision, architecture, mistake or task. `replaces` supersedes an old one. |
| `recall` | Keyword search across memories. |
| `update_task` | Mark a task done or reopen it. |
| `forget` | Delete a memory. |

Read results come back in TOON, a compact table format, to keep token use down.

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
- Signup has no rate limit yet. Add one before sharing the link widely.
- Search is Postgres full-text. Vector search can be added later if recall quality needs it.
- Memories are not encrypted at the application level. They rely on the database's own encryption at rest.
