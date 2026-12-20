import express from 'express';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { SocketAddress, isIP } from 'node:net';

/** @import { Express, NextFunction, Request, Response } from 'express' */

export const LOOPBACK = '127.0.0.1';
const MAX_BODY = 65536;
const WINDOW = 60000;

/**
 * Connections accepted by a listener whose only peer is a front door that
 * replaces X-Forwarded-For (Funnel, Serve on the private socket, or the
 * documented proxy profile). Any other local process can reach a loopback
 * port and write the header itself, so other listeners ignore it.
 *
 * @type {WeakSet<import('node:net').Socket>}
 */
const fronted = new WeakSet();

/**
 * The client a request counts against: the forwarded source on a fronted
 * listener, else the socket peer.
 *
 * @param {Request} request
 */
export function clientAddress(request) {
  const peer = request.socket.remoteAddress ?? 'unknown';
  const forwarded = request.headersDistinct['x-forwarded-for'];
  if (fronted.has(request.socket) && forwarded?.length === 1) {
    const address = forwarded[0];
    const family = isIP(address);
    if (family === 4) {
      return address;
    }
    if (family === 6 && !address.includes('%')) {
      const canonical = new SocketAddress({ address, family: 'ipv6' }).address;
      if (canonical.startsWith('::ffff:') && isIP(canonical.slice(7)) === 4)
        return canonical.slice(7);
      const [head, tail] = canonical.split('::');
      const left = head ? head.split(':') : [];
      const right = tail ? tail.split(':') : [];
      return (
        [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
          .slice(0, 4)
          .join(':') + '::/64'
      );
    }
  }
  return peer;
}

/**
 * @param {Request} request
 * @param {Response} response
 * @param {NextFunction} next
 * @param {number} body_timeout
 */
function bufferBody(request, response, next, body_timeout) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  const timer = setTimeout(() => {
    cleanup();
    response
      .set('Connection', 'close')
      .status(408)
      .json({ error: 'request body timeout' });
  }, body_timeout);

  /** @param {Buffer} chunk */
  function receive(chunk) {
    size += chunk.length;
    if (size > MAX_BODY) {
      cleanup();
      response
        .set('Connection', 'close')
        .status(413)
        .json({ error: 'request too large' });
      return;
    }
    chunks.push(chunk);
  }

  function complete() {
    cleanup();
    response.locals.raw_body = Buffer.concat(chunks, size);
    next();
  }

  function cleanup() {
    clearTimeout(timer);
    request.pause();
    request.off('data', receive);
    request.off('end', complete);
    request.off('close', cleanup);
  }

  request.on('close', cleanup).on('end', complete).on('data', receive);
}

/**
 * @param {{client_rate?: number, listener_rate?: number, body_timeout?: number}} [limits]
 */
export function createGatewayApp({
  client_rate = 240,
  listener_rate = 2400,
  body_timeout = 3000
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.enable('case sensitive routing');
  app.enable('strict routing');
  /** @type {{address: string, at: number}[]} */
  const requests = [];
  /** @type {{address:string, at:number}[]} */
  const enrollments = [];
  /** @type {Map<string, number>} */
  const counts = new Map();
  app.use((request, response, next) => {
    // On a listener without a front door every client shares the loopback
    // peer, so a bearer token tells machines apart for the client budget.
    const token = fronted.has(request.socket)
      ? undefined
      : bearerToken(request);
    const address = token
      ? 'token:' + createHash('sha256').update(token).digest('hex').slice(0, 16)
      : clientAddress(request);
    const now = performance.now();
    while (requests.length && requests[0].at <= now - WINDOW) {
      const expired = requests.shift();
      if (expired) {
        const remaining = (counts.get(expired.address) ?? 1) - 1;
        if (remaining) {
          counts.set(expired.address, remaining);
        } else {
          counts.delete(expired.address);
        }
      }
    }
    const enrolling =
      request.path === '/enroll' ||
      (request.method === 'POST' && request.path === '/oauth/sign-in');
    while (enrollments.length && enrollments[0].at <= now - WINDOW)
      enrollments.shift();
    const count = counts.get(address) ?? 0;
    if (
      count >= client_rate ||
      requests.length >= listener_rate ||
      (enrolling &&
        (enrollments.length >= 300 ||
          enrollments.filter((e) => e.address === address).length >= 10))
    ) {
      response
        .set({ 'Retry-After': '60', Connection: 'close' })
        .status(429)
        .json({ error: 'rate limit' });
      return;
    }
    if (enrolling) enrollments.push({ address, at: now });
    requests.push({ address, at: now });
    counts.set(address, count + 1);
    response.on('finish', () => {
      // The path (never the query, which can carry codes) and, for a refusal,
      // why, so a client that saw tools vanish can be traced (hub-d3xqb).
      // Every 401 says whether a bearer came, even where no handler names why.
      const reason =
        response.locals.reason ??
        (response.statusCode === 401
          ? bearerToken(request)
            ? 'bearer_rejected'
            : 'no_bearer'
          : undefined);
      // Separate time before MCP dispatch (body, authentication and grants)
      // from handling the RPC. Never log client metadata or tool arguments.
      const end = performance.now();
      const timing = response.locals.mcp
        ? ` mcp=${response.locals.mcp} pre_ms=${(response.locals.mcpStart - now).toFixed(2)} rpc_ms=${(end - response.locals.mcpStart).toFixed(2)}`
        : '';
      console.info(
        'request method=%s path=%s status=%s%s%s',
        request.method,
        logSafe(request.path),
        response.statusCode,
        timing,
        reason ? ' reason=' + logSafe(reason) : ''
      );
    });
    bufferBody(request, response, next, body_timeout);
  });
  return app;
}

/**
 * One log token: printable, no spaces, bounded, so a caller cannot forge lines.
 *
 * @param {unknown} value
 */
export function logSafe(value) {
  return String(value)
    .replace(/[^\w/.:@-]+/g, '_')
    .slice(0, 160);
}

/**
 * @param {unknown} error
 * @param {Request} _request
 * @param {Response} response
 * @param {NextFunction} next
 */
function handleGatewayError(error, _request, response, next) {
  console.error('gateway_request_failed');
  if (response.headersSent) {
    next(new Error('Gateway request failed'));
    return;
  }
  const status = error instanceof URIError ? 400 : 500;
  response.status(status).json({ error: 'gateway request failed' });
}

/**
 * @param {Express} app
 * @param {number} [headers_timeout]
 * @param {{fronted?: boolean}} [options] - `fronted` marks a listener whose
 * front door replaces X-Forwarded-For, so its client limits use that header.
 */
export function createGatewayServer(
  app,
  headers_timeout = 10000,
  { fronted: trusted = false } = {}
) {
  app.use(handleGatewayError);
  const server = createServer(
    {
      headersTimeout: headers_timeout,
      requestTimeout: 20000,
      keepAliveTimeout: 5000,
      maxHeaderSize: 16384,
      connectionsCheckingInterval: Math.min(headers_timeout, 500)
    },
    app
  );
  server.maxConnections = 128;
  if (trusted) server.on('connection', (socket) => fronted.add(socket));
  drainOnStop(server);
  return server;
}

/** @type {Set<import('node:http').Server>} */
const draining = new Set();

/**
 * On SIGTERM (systemd stop, so every deploy) stop accepting, let requests in
 * flight finish, then exit. Node's default kills them mid-write, so a client
 * sees a failure for a write that may have landed and retries it (hub-ioq4p).
 * The stop waits at most DRAIN_MS, inside systemd's stop timeout.
 *
 * @param {import('node:http').Server} server
 */
function drainOnStop(server) {
  draining.add(server);
  if (draining.size > 1) return;
  process.once('SIGTERM', () => {
    const open = [...draining].map(
      (each) =>
        new Promise((resolve) => {
          each.close(() => resolve(undefined));
          each.closeIdleConnections();
        })
    );
    setTimeout(() => process.exit(0), DRAIN_MS).unref();
    Promise.all(open).then(() => process.exit(0));
  });
}
const DRAIN_MS = 10000;

/**
 * @param {Request} request
 * @returns {string | undefined}
 */
export function bearerToken(request) {
  const auth = request.headersDistinct.authorization;
  if (auth?.length === 1) {
    return /^Bearer ([^\s,]+)$/i.exec(auth[0])?.[1];
  }
}
