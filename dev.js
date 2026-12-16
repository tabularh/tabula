// Local stand-in for Vercel: serves public/ and routes /api and /mcp the same way vercel.json does.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import mcp from './api/mcp.js';
import account from './api/account.js';
import memories from './api/memories.js';
import access from './api/access.js';
import v1 from './api/v1.js';
import hub from './api/hub.js';
import pub from './api/pub.js';

const routes = { '/api/mcp': mcp, '/api/account': account, '/api/memories': memories, '/api/access': access, '/api/hub': hub, '/api/pub': pub };
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.mjs': 'text/javascript', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

export const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path === '/mcp' || path.startsWith('/mcp/')) return mcp(req, res);
  if (path.startsWith('/v1/')) { req.url = `/api/v1?op=${path.slice(4)}&${req.url.split('?')[1] || ''}`; return v1(req, res); }
  if (path.startsWith('/b/')) { req.url = `/api/pub?b=${path.slice(3)}`; return pub(req, res); }
  if (path.startsWith('/p/')) { req.url = `/api/pub?p=${path.slice(3)}&${req.url.split('?')[1] || ''}`; return pub(req, res); }
  if (routes[path]) return routes[path](req, res);
  const clean = normalize(path).replace(/^(\.\.[/\\])+/, '');
  const file = join('public', clean === '/' ? 'index.html' : extname(clean) ? clean : clean + '.html');
  try {
    const data = await readFile(file);
    res.setHeader('content-type', types[extname(file)] || 'application/octet-stream');
    res.end(data);
  } catch {
    res.statusCode = 404;
    res.end('Not found');
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  process.env.PGLITE_DIR ??= '.pgdata';
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log(`Tabula running at http://localhost:${port}`));
}
