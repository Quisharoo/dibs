import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest
} from '@modelcontextprotocol/node';
import {
  McpServer,
  createMcpHandler,
  isLegacyRequest
} from '@modelcontextprotocol/server';

const MAX_POOLED_KEYS = 64;
const MAX_IDLE_PER_KEY = 4;

/** @type {WeakMap<Object, Map<string, McpServer[]>>} */
const pools = new WeakMap();

/**
 * Check out an idle pre-registered McpServer for `(owner, key)` or create one.
 * Concurrent calls for the same key each get their own instance so transports
 * never collide.
 *
 * @param {Object | undefined} owner
 * @param {string | undefined} key
 * @param {(server: McpServer) => void | Promise<void>} register
 * @param {string} [instructions]
 */
async function acquireServer(owner, key, register, instructions) {
  if (owner && key) {
    const bucket = pools.get(owner)?.get(key);
    const reused = bucket?.pop();
    if (reused) return reused;
  }
  const server = new McpServer(
    { name: 'Dibs', version: '1.0.0' },
    instructions ? { instructions } : undefined
  );
  await register(server);
  return server;
}

/**
 * Return a closed McpServer to the idle pool for `(owner, key)`.
 *
 * @param {Object | undefined} owner
 * @param {string | undefined} key
 * @param {McpServer} server
 */
function releaseServer(owner, key, server) {
  if (!owner || !key) return;
  let ownerPool = pools.get(owner);
  if (!ownerPool) {
    ownerPool = new Map();
    pools.set(owner, ownerPool);
  }
  let bucket = ownerPool.get(key);
  if (!bucket) {
    while (ownerPool.size >= MAX_POOLED_KEYS) {
      const oldest = ownerPool.keys().next().value;
      if (oldest === undefined) break;
      ownerPool.delete(oldest);
    }
    bucket = [];
    ownerPool.set(key, bucket);
  }
  if (bucket.length < MAX_IDLE_PER_KEY) {
    bucket.push(server);
  }
}

/**
 * @param {import('express').Request} request
 * @param {import('express').Response} response
 * @param {(server: McpServer) => void | Promise<void>} register
 * @param {{owner?: Object, key?: string}} [pool]
 * @param {string} [instructions] - Sent in the MCP initialize result. Fixed
 * for a pool key, since an idle server keeps what it was created with.
 */
export async function serveMcp(
  request,
  response,
  register,
  pool,
  instructions
) {
  response.locals.mcpStart = performance.now();
  if (request.method !== 'POST') {
    response.set('Allow', 'POST').status(405).end();
    return;
  }

  let body;
  try {
    body = JSON.parse(response.locals.raw_body.toString('utf8'));
  } catch {
    response.locals.reason = 'parse_error';
    response.status(400).json({
      jsonrpc: '2.0',
      error: { code: -32700, message: 'Parse error' },
      id: null
    });
    return;
  }
  // Use SDK classification for single-request clients. Keep
  // the JSON response transport for legacy clients.
  if (!(await isLegacyRequest(await toWebRequest(request, body), body))) {
    response.locals.mcp = 'modern';
    const handler = createMcpHandler(
      () => acquireServer(undefined, undefined, register, instructions),
      {
        legacy: 'reject',
        responseMode: 'json',
        onerror: () => {
          response.locals.reason = 'mcp_request_error';
        }
      }
    );
    return toNodeHandler(handler)(request, response, body);
  }
  response.locals.mcp = 'legacy';
  const server = await acquireServer(
    pool?.owner,
    pool?.key,
    register,
    instructions
  );
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  // The SDK answers a bad request itself; keep its reason for the request log
  // (unsupported protocol version, missing session and so on).
  transport.onerror = (error) => {
    response.locals.reason = error.message;
  };
  let reusable = false;
  try {
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
    reusable = true;
  } finally {
    await server.close();
    if (reusable) releaseServer(pool?.owner, pool?.key, server);
  }
}
