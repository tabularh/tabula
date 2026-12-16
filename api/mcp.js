import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { authUser, body, cors, send, url } from '../lib/http.js';
import { buildServer } from '../lib/mcp.js';
import { LIMITS, allow } from '../lib/limit.js';

const rpcError = (res, status, message) => send(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null });

// Stateless: each request builds a fresh server bound to the caller's memory,
// which is what serverless hosting needs.
export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return rpcError(res, 405, 'Use POST.');
  try {
    const user = await authUser(req, { appKeys: true });
    if (!user) return rpcError(res, 401, 'Missing or invalid Tabula key.');
    if (!(await allow(`req:${user.id}`, LIMITS.requestsPerMinute, 60))) return rpcError(res, 429, 'Too many requests. Slow down.');
    const agent = (url(req).searchParams.get('agent') || user.app || '').slice(0, 40);
    const server = buildServer(user.id, agent, { lite: url(req).searchParams.get('tools') === 'lite' });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, await body(req));
  } catch (err) {
    console.error(err);
    if (!res.headersSent) rpcError(res, 500, 'Internal error.');
  }
}
