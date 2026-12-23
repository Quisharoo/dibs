import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { get, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { createAutomationApp } from './automation.js';
import { registerSpaces } from './connector.js';
import { assertInlineAllowed } from './csp-fixture.js';
import { conventionsRoute, enrollment, listenPrivate } from './enroll.js';
import { LOOPBACK, createGatewayApp, createGatewayServer } from './http.js';
import { itemTools } from './item-tools.js';
import { serveMcp } from './mcp.js';
import { styleHash } from './page.js';
import { createPublicApp } from './public.js';
import { createGateway, workTools } from './tools.js';

/**
 * @import { TestContext } from 'node:test'
 * @import { Express } from 'express'
 * @import { Gateway } from './tools.js'
 */

const HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream'
};
const ORIGIN = 'https://hub.example.test';
const CALLBACK = 'https://client.example.test/callback';
const HOME = ORIGIN + '/household/mcp';
const RESOURCE = ORIGIN + '/mcp';

/** @type {Gateway} */
const gateway = async (operation, actor, request) => ({
  operation,
  actor,
  ...request
});

/**
 * @param {TestContext} t
 * @param {Express} app
 * @param {number} [header_timeout]
 * @param {boolean} [fronted]
 */
async function listen(t, app, header_timeout, fronted = false) {
  const server = createGatewayServer(app, header_timeout, { fronted }).listen(
    0,
    LOOPBACK
  );
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve(undefined));
        server.closeAllConnections();
      })
  );
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return { port: address.port, base: `http://${LOOPBACK}:${address.port}` };
}

/**
 * @param {TestContext} t
 * @param {Parameters<typeof createAutomationApp>[2]} [options]
 * @param {number} [header_timeout]
 * @param {boolean} [fronted] - Serve the app as a listener behind a front
 * door that replaces X-Forwarded-For.
 */
async function automation(t, options, header_timeout, fronted) {
  const directory = await mkdtemp(join(tmpdir(), 'beads-hub-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = join(directory, 'automation.json');
  const bearer = randomBytes(32).toString('hex');
  await writeFile(
    registry,
    JSON.stringify({
      ci: {
        sha256: createHash('sha256').update(bearer).digest('hex'),
        tools: ['ready', 'claim', 'comment', 'create', 'list']
      }
    })
  );
  const app = createAutomationApp(gateway, registry, options);
  conventionsRoute(app, directory, registry);
  const { port, base } = await listen(t, app, header_timeout, fronted);
  return {
    port,
    base,
    registry,
    headers: { ...HEADERS, Authorization: `Bearer ${bearer}` }
  };
}

test('automation discovers its grants and files a labelled child in one create', async (t) => {
  const { base, headers, registry } = await automation(t);
  await writeFile(join(registry, '..', 'conventions.md'), 'Use repo:example');
  for (const path of ['/tools', '/conventions'])
    assert.equal((await fetch(base + path)).status, 401);
  const index = await fetch(base + '/tools', { headers });
  assert.equal(index.headers.get('cache-control'), 'no-store');
  const { tools, scopes } = await index.json();
  assert.deepEqual(scopes, ['list', 'ready', 'create', 'claim', 'comment']);
  assert.deepEqual(
    tools.map(/** @param {{name:string}} tool */ (tool) => tool.name),
    scopes
  );
  const schema = tools[2].inputSchema;
  assert.equal(schema.properties.parent.type, 'string');
  assert.equal(schema.properties.labels.type, 'array');
  assert.deepEqual(schema.required, ['title']);
  assert.equal(
    await (await fetch(base + '/conventions', { headers })).text(),
    'Use repo:example'
  );
  const result = await fetch(base + '/tools/create', {
    headers,
    method: 'POST',
    body: JSON.stringify({
      title: 'Child',
      parent: 'hub-1',
      labels: ['repo:example']
    })
  });
  const { body, path, method } = await result.json();
  assert.equal(path, '/issues');
  assert.equal(method, 'POST');
  assert.deepEqual(body.dependencies, [
    { target_id: 'hub-1', type: 'parent-child' }
  ]);
  assert.deepEqual(body.labels, ['repo:example']);
  assert.equal(body.actor, 'ci');
  assert.equal(body.owner, 'ci');
  await writeFile(registry, '{}');
  for (const route of ['/tools', '/conventions'])
    assert.equal((await fetch(base + route, { headers })).status, 401);
});

test('automation reports field constraints and accepts opaque list cursors', async (t) => {
  const { base, headers } = await automation(t);
  /**
   * @param {string} name
   * @param {object} input
   */
  const post = (name, input) =>
    fetch(base + '/tools/' + name, {
      headers,
      method: 'POST',
      body: JSON.stringify(input)
    });
  const invalid = await post('list', { status: 'unknown' });
  assert.equal(invalid.status, 400);
  const { issues } = await invalid.json();
  assert.equal(issues[0].field, 'status');
  assert.ok(issues[0].allowed.includes('blocked'));
  const child = await post('create', { title: '', parent: '../invalid' });
  assert.equal(child.status, 400);
  const { error } = await child.json();
  assert.match(error, /title/);
  assert.match(error, /parent/);
  const cursor = 'a+/=';
  assert.deepEqual((await (await post('list', { cursor })).json()).params, {
    limit: 25,
    cursor
  });
});

test('rejects requests without a bearer', async (t) => {
  const { base } = await automation(t);

  const result = await fetch(base + '/tools/ready', {
    method: 'POST',
    body: '{}'
  });

  assert.equal(result.status, 401);
  assert.equal(result.headers.get('WWW-Authenticate'), 'Bearer');
});

test('denies a valid automation identity access to an ungranted tool', async (t) => {
  const { base, headers } = await automation(t);

  const result = await fetch(base + '/tools/close', {
    method: 'POST',
    body: '{}',
    headers
  });

  assert.equal(result.status, 403);
});

test('rejects operations outside the tool allowlist', async (t) => {
  const { base, headers } = await automation(t);

  const result = await fetch(base + '/tools/delete', {
    method: 'POST',
    body: '{}',
    headers
  });

  assert.equal(result.status, 403);
});

test('rejects issue IDs that can change the core path', async (t) => {
  const { base, headers } = await automation(t);

  const results = await Promise.all(
    ['../issues:sweep', 'hub-1:close'].map((id) =>
      fetch(base + '/tools/claim', {
        method: 'POST',
        body: JSON.stringify({ id }),
        headers
      })
    )
  );

  assert.deepEqual(
    results.map((result) => result.status),
    [400, 400]
  );
});

test('rejects caller-supplied actors', async (t) => {
  const { base, headers } = await automation(t);

  const result = await fetch(base + '/tools/claim', {
    method: 'POST',
    body: JSON.stringify({ id: 'hub-1', actor: 'spoof' }),
    headers
  });

  assert.equal(result.status, 400);
});

test('attributes a claim to the registry identity', async (t) => {
  const { base, headers } = await automation(t);

  const result = await fetch(base + '/tools/claim', {
    method: 'POST',
    body: '{"id":"hub-1"}',
    headers
  });

  assert.deepEqual(await result.json(), {
    operation: 'claim',
    actor: 'ci',
    method: 'POST',
    path: '/issues/hub-1:claim',
    body: { actor: 'ci' }
  });
});

test('records the registry identity as the creator', async (t) => {
  const { base, headers } = await automation(t);

  const result = await fetch(base + '/tools/create', {
    method: 'POST',
    body: '{"title":"Review"}',
    headers
  });

  assert.deepEqual(Reflect.get(await result.json(), 'body'), {
    title: 'Review',
    description: '',
    issue_type: 'task',
    priority: 2,
    actor: 'ci',
    owner: 'ci'
  });
});

test('attributes a comment to the registry identity', async (t) => {
  const { base, headers } = await automation(t);

  const result = await fetch(base + '/tools/comment', {
    method: 'POST',
    body: '{"id":"hub-1","text":"done"}',
    headers
  });

  assert.deepEqual(await result.json(), {
    operation: 'comment',
    actor: 'ci',
    method: 'POST',
    path: '/issues/hub-1/comments',
    body: { author: 'ci', text: 'done' }
  });
});

test('reloads the registry after a token is revoked', async (t) => {
  const { base, headers, registry } = await automation(t);
  const submit = () =>
    fetch(base + '/tools/ready', { method: 'POST', body: '{}', headers });
  assert.equal((await submit()).status, 200);
  await writeFile(registry, '{}');

  const revoked = await submit();

  assert.equal(revoked.status, 401);
});

test('rejects oversized bodies', async (t) => {
  const { base, headers } = await automation(t);

  const response = await fetch(base + '/tools/ready', {
    method: 'POST',
    body: ' '.repeat(65537),
    headers
  });

  assert.equal(response.status, 413);
});

test('limits each proxy client independently', async (t) => {
  const { base, headers } = await automation(
    t,
    { client_rate: 1 },
    undefined,
    true
  );
  /** @param {string} ip */
  const submit = (ip) =>
    fetch(base + '/tools/ready', {
      method: 'POST',
      body: '{}',
      headers: { ...headers, 'X-Forwarded-For': ip }
    });

  const first = await submit('::1');
  const repeated = await submit('0:0:0:0:0:0:0:1');
  assert.equal((await submit('::2')).status, 429);
  const other = await submit('2001:db8::2');

  assert.deepEqual(
    [first.status, repeated.status, other.status],
    [200, 429, 200]
  );
});

test('a listener without a front door ignores X-Forwarded-For', async (t) => {
  const { base, headers } = await automation(t, { client_rate: 1 });
  const anonymous = HEADERS;
  /**
   * @param {string} ip
   * @param {Record<string,string>} [extra]
   */
  const submit = (ip, extra = headers) =>
    fetch(base + '/tools/ready', {
      method: 'POST',
      body: '{}',
      headers: { ...extra, 'X-Forwarded-For': ip }
    });

  assert.equal((await submit('2001:db8::1')).status, 200);
  assert.equal(
    (await submit('2001:db8:1::1')).status,
    429,
    'Any local process can reach a loopback listener and forge X-Forwarded-For: only a listener made with createGatewayServer(app, t, {fronted: true}) may read it (hub-7ejop)'
  );
  // Without the header, machines on the tailnet listener share the loopback
  // peer, so each bearer token gets its own budget.
  assert.equal(
    (
      await submit('2001:db8::1', {
        ...anonymous,
        Authorization: 'Bearer other'
      })
    ).status,
    401
  );
  assert.equal((await submit('2001:db8::2', anonymous)).status, 401);
  assert.equal((await submit('2001:db8::3', anonymous)).status, 429);
});

/**
 * @param {number} port
 * @param {string} request
 */
async function socketResponse(port, request) {
  const socket = connect({ host: LOOPBACK, port });
  /** @type {Buffer[]} */
  const chunks = [];
  socket.setTimeout(3000, () =>
    socket.destroy(new Error('Test connection timed out'))
  );
  socket.on('data', (chunk) => chunks.push(chunk));
  socket.write(request);
  await once(socket, 'close');
  return Buffer.concat(chunks).toString('utf8');
}

test('returns 408 when complete headers precede a stalled body', async (t) => {
  const { port } = await automation(t, { body_timeout: 50 });

  const result = await socketResponse(
    port,
    'POST /tools/ready HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10\r\n\r\n{'
  );

  assert.match(result, /^HTTP\/1\.1 408/);
});

test('closes a connection whose headers stay incomplete', async (t) => {
  const { port } = await automation(t, {}, 150);

  const result = await socketResponse(
    port,
    'POST /tools/ready HTTP/1.1\r\nHost: local'
  );

  assert.match(result, /^HTTP\/1\.1 408/);
});

/** @type {Awaited<ReturnType<typeof createPublicApp>>} */
let public_listener;
/** @type {string} */
let public_base;
/** @type {ReturnType<typeof createGatewayServer>} */
let public_server;
/** @type {typeof fetch} */
const systemFetch = globalThis.fetch;
let github_user = 17;

/** @type {typeof fetch} */
const githubFetch = async () =>
  github_user === 0
    ? new Response(null, { status: 401 })
    : Response.json({ id: github_user });

before(async () => {
  public_listener = await createPublicApp(gateway, {
    origin: ORIGIN,
    secret: randomBytes(32).toString('hex'),
    github_client_id: 'fixture-client',
    github_client_secret: 'fixture-secret',
    owner_id: 17,
    redirect_uris: [CALLBACK],
    labels: {},
    database_path: ':memory:',
    github_fetch: githubFetch
  });
  public_server = createGatewayServer(public_listener.app).listen(0, LOOPBACK);
  await once(public_server, 'listening');
  const address = public_server.address();
  assert(address && typeof address === 'object');
  public_base = `http://${LOOPBACK}:${address.port}`;
});

after(async () => {
  await new Promise((resolve) => {
    public_server.close(() => resolve(undefined));
    public_server.closeAllConnections();
  });
  public_listener.close();
});

test('challenges unauthenticated MCP clients with discovery metadata', async () => {
  const response = await fetch(public_base + '/mcp', {
    method: 'POST',
    body: '{}'
  });

  assert.equal(response.status, 401);
  assert.equal(
    response.headers.get('WWW-Authenticate'),
    `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`
  );
});

test('publishes the configured OAuth issuer and resource', async () => {
  const protected_resource = await (
    await fetch(public_base + '/.well-known/oauth-protected-resource/mcp')
  ).json();
  const issuer = protected_resource.authorization_servers[0];
  const metadata = await fetch(
    public_base +
      '/.well-known/oauth-authorization-server' +
      new URL(issuer).pathname
  );

  assert.equal(protected_resource.resource, RESOURCE);
  assert.equal(metadata.status, 200);
  assert.equal(
    (await metadata.json()).registration_endpoint,
    ORIGIN + '/auth/oauth2/register'
  );
});

test('refuses registration for a redirect outside the operator allowlist', async () => {
  const response = await fetch(public_base + '/auth/oauth2/register', {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ redirect_uris: [ORIGIN + '/unapproved'] })
  });

  assert.equal(response.status, 400);
});

/**
 * @param {boolean} [with_resource]
 * @param {string} [resource]
 * @param {(url:string,code:string)=>Promise<void>} [approve]
 * @param {string} [cookie]
 */
async function authorize(
  with_resource = true,
  resource = RESOURCE,
  approve,
  cookie = ''
) {
  const proof = randomBytes(32).toString('base64url');
  const response = await fetch(public_base + '/auth/oauth2/register', {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      client_name: 'Test connector',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token']
    })
  });
  assert.equal(response.status, 201, await response.clone().text());
  const { client_id } = await response.json();
  const query = new URLSearchParams({
    client_id,
    redirect_uri: CALLBACK,
    response_type: 'code',
    code_challenge: createHash('sha256').update(proof).digest('base64url'),
    code_challenge_method: 'S256',
    state: 'client-state',
    scope: 'beads offline_access'
  });
  if (with_resource) {
    query.set('resource', resource);
  }
  const first = await fetch(public_base + '/auth/oauth2/authorize?' + query, {
    redirect: 'manual',
    headers: { Accept: 'text/html', Cookie: cookie }
  });
  assert([302, 303].includes(first.status), await first.clone().text());
  let redirect = new URL(first.headers.get('location') ?? '', ORIGIN);
  assert.equal(redirect.pathname, '/oauth/sign-in');
  const form = await fetch(public_base + redirect.pathname + redirect.search);
  assert.equal(form.status, 200, await form.clone().text());
  const login = await fetch(public_base + redirect.pathname, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: ORIGIN, Accept: 'text/html', Cookie: cookie },
    body: new URLSearchParams({ oauth_query: redirect.search.slice(1) })
  });
  let session;
  if (approve) {
    const html = await login.text();
    const proof = /name="proof" value="([a-f0-9]+)"/.exec(html)?.[1];
    const url = /href="([^"]+)"/.exec(html)?.[1];
    const code = /<strong>([a-f0-9]+)<\/strong>/.exec(html)?.[1];
    assert(proof && url && code, html);
    const endpoint = public_base + redirect.pathname;
    const oauth_query = redirect.search.slice(1);
    const finish = (key = proof) =>
      fetch(endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: { Origin: ORIGIN, Accept: 'text/html', Cookie: cookie },
        body: new URLSearchParams({ oauth_query, proof: key })
      });
    assert.equal((await finish('wrong')).status, 410);
    const early = await finish();
    assert.equal(early.status, 202);
    const waiting = await early.text();
    // The wait page adds only the shared stylesheet's hash to its policy.
    const [poll] = assertInlineAllowed(
      waiting,
      String(early.headers.get('content-security-policy'))
    );
    assert.equal(
      early.headers.get('content-security-policy'),
      `default-src 'none'; style-src 'sha256-${styleHash}'; script-src 'sha256-${poll}'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'`
    );
    assert(
      waiting.includes(code) &&
        waiting.includes(url) &&
        waiting.includes('checks automatically')
    );
    const digest = /data-digest="([a-f0-9]+)"/.exec(waiting)?.[1];
    assert(digest);
    const status = () =>
      fetch(public_base + '/enroll/status', { method: 'POST', body: digest });
    assert.equal((await status()).status, 202);
    await approve(url, code);
    assert.equal((await status()).status, 200);
    const result = await finish();
    assert([302, 303].includes(result.status), await result.clone().text());
    assert.equal((await finish()).status, 410);
    assert.equal((await status()).status, 410);
    redirect = new URL(result.headers.get('location') ?? '', ORIGIN);
    session = result.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
  } else {
    assert([302, 303].includes(login.status), await login.clone().text());
    const github_url = new URL(login.headers.get('location') ?? '');
    assert.equal(github_url.origin, 'https://github.com');
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const state = github_url.searchParams.get('state');
    assert(state);

    /** @type {import('node:http').IncomingMessage} */
    const callback = await new Promise((resolve, reject) => {
      get(
        public_base +
          '/auth/callback/github?' +
          new URLSearchParams({ code: 'fixture-code', state }),
        {
          headers: {
            Cookie: cookie,
            Accept: 'text/html',
            'Sec-Fetch-Mode': 'navigate'
          }
        },
        (response) => {
          response.resume();
          resolve(response);
        }
      ).on('error', reject);
    });
    assert(callback.statusCode && [302, 303].includes(callback.statusCode));
    redirect = new URL(callback.headers.location ?? '', ORIGIN);
    session = (callback.headers['set-cookie'] ?? [])
      .map((value) => value.split(';')[0])
      .join('; ');
  }
  if (redirect.pathname !== '/oauth/consent') {
    return { redirect, client_id, proof };
  }
  const page = await fetch(public_base + redirect.pathname + redirect.search);
  const consentPage = await page.text();
  assert.match(
    consentPage,
    resource.endsWith('/garden/mcp')
      ? /garden space/
      : approve
        ? /Dibs spaces and tools/
        : /work space/
  );
  // Consent adds only the stylesheet hash; form targets are unchanged.
  const consentPolicy = String(page.headers.get('content-security-policy'));
  assert.equal(
    consentPolicy,
    `default-src 'none'; style-src 'sha256-${styleHash}'; frame-ancestors 'none'; form-action 'self' https://github.com ${new URL(CALLBACK).origin}`
  );
  assert.equal(assertInlineAllowed(consentPage, consentPolicy).length, 0);
  assert.match(consentPage, /name="accept" value="true">Allow</);
  assert.match(consentPage, /name="accept" value="false">Deny</);
  const accept = (browserSession = session) =>
    fetch(public_base + redirect.pathname, {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: ORIGIN, Cookie: browserSession, Accept: 'text/html' },
      body: new URLSearchParams({
        oauth_query: redirect.search.slice(1),
        accept: 'true'
      })
    });
  if (cookie) {
    // Another tab can leave the first client's session active at consent.
    const stale = await accept(cookie);
    assert.equal(stale.status, 403);
    assert.equal(stale.headers.has('location'), false);
  }
  const consent = await accept();
  assert([302, 303].includes(consent.status), await consent.clone().text());
  return {
    redirect: new URL(consent.headers.get('location') ?? ''),
    client_id,
    session,
    proof
  };
}

test('requires GitHub owner identity before authorizing a connector', async (t) => {
  github_user = 19;
  t.after(() => {
    github_user = 17;
  });
  mockGithubExchange(t);

  const { redirect } = await authorize();

  assert.notEqual(redirect.origin, new URL(CALLBACK).origin);
  assert.match(redirect.search, /error=/);
});

/**
 * @param {Awaited<ReturnType<typeof authorize>>} flow
 * @param {{proof?: string, with_resource?: boolean, resource?: string}} [options]
 */
async function exchange(
  flow,
  { proof = flow.proof, with_resource = true, resource = RESOURCE } = {}
) {
  const { redirect, client_id } = flow;
  assert.equal(redirect.origin + redirect.pathname, CALLBACK, redirect.href);
  assert.equal(redirect.searchParams.get('state'), 'client-state');
  const code = redirect.searchParams.get('code');
  assert(code);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id,
    redirect_uri: CALLBACK,
    code_verifier: proof
  });
  if (with_resource) {
    body.set('resource', resource);
  }
  return fetch(public_base + '/auth/oauth2/token', { method: 'POST', body });
}

/**
 * @param {string} token
 * @param {object} message
 * @param {string} [path]
 */
function callMcp(token, message, path = '/mcp') {
  return fetch(public_base + path, {
    method: 'POST',
    headers: { ...HEADERS, Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message })
  });
}

test('retired item URLs have no discovery or bearer endpoint', async (t) => {
  mockGithubExchange(t);
  const work = await (await exchange(await authorize())).json();
  const path = '/household/mcp';
  assert.equal(
    (await callMcp(work.access_token, { method: 'tools/list' }, path)).status,
    404
  );
  assert.equal(
    (await fetch(public_base + '/.well-known/oauth-protected-resource' + path))
      .status,
    404
  );
  const mixed = await fetch(
    public_base +
      '/auth/oauth2/authorize?resource=' +
      HOME +
      '&resource=' +
      RESOURCE
  );
  assert.equal(mixed.status, 400);
});

test('attributes authenticated MCP calls to the OAuth client', async (t) => {
  mockGithubExchange(t);
  const flow = await authorize();
  const response = await exchange(flow);
  assert.equal(response.status, 200, await response.clone().text());
  const { access_token } = await response.json();

  const result = await callMcp(access_token, {
    method: 'tools/call',
    params: { name: 'claim', arguments: { id: 'hub-1' } }
  });

  assert.equal(result.status, 200, await result.clone().text());
  const message = await result.json();
  assert.deepEqual(JSON.parse(message.result.content[0].text).body, {
    actor: `oauth-${flow.client_id}`
  });
});

test('rejects an authorization code exchange with the wrong PKCE verifier', async (t) => {
  mockGithubExchange(t);
  const flow = await authorize();

  const response = await exchange(flow, {
    proof: randomBytes(32).toString('base64url')
  });

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'invalid_grant');
});

test('refreshes an MCP access token after offline consent', async (t) => {
  mockGithubExchange(t);
  const flow = await authorize();
  const token = await exchange(flow);
  assert.equal(token.status, 200, await token.clone().text());
  const { refresh_token } = await token.json();
  assert(refresh_token);

  const refreshed = await fetch(public_base + '/auth/oauth2/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: flow.client_id,
      refresh_token,
      resource: RESOURCE
    })
  });

  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  assert((await refreshed.json()).access_token);
});

test('binds tokens from connectors that omit resource to the MCP audience', async (t) => {
  mockGithubExchange(t);
  const flow = await authorize(false);
  const token = await exchange(flow, { with_resource: false });
  assert.equal(token.status, 200, await token.clone().text());
  const { access_token } = await token.json();

  const response = await callMcp(access_token, { method: 'tools/list' });

  assert.equal(response.status, 200, await response.clone().text());
  const message = await response.json();
  assert.deepEqual(
    message.result.tools
      .map(/** @param {{name: string}} tool */ (tool) => tool.name)
      .sort(),
    [
      'activity',
      'claim',
      'close',
      'comment',
      'create',
      'create_batch',
      'dep_add',
      'dep_remove',
      'gate',
      'label',
      'list',
      'ready',
      'show',
      'update'
    ]
  );
});

test('rejects an issued MCP token after the GitHub grant is revoked', async (t) => {
  mockGithubExchange(t);
  const flow = await authorize();
  const token = await exchange(flow);
  assert.equal(token.status, 200, await token.clone().text());
  const { access_token } = await token.json();
  github_user = 0;
  t.after(() => {
    github_user = 17;
  });

  const response = await callMcp(access_token, { method: 'tools/list' });

  assert.equal(response.status, 401);
});

/** @param {TestContext} t */
function mockGithubExchange(t) {
  globalThis.fetch = async (...args) => {
    const input = args[0];
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://github.com/login/oauth/access_token') {
      return Response.json({
        access_token: 'provider-test-token',
        token_type: 'bearer',
        scope: ''
      });
    }
    return systemFetch(...args);
  };
  t.after(() => {
    globalThis.fetch = systemFetch;
  });
}

for (const mode of ['project', 'read', 'parallel', 'reconnect']) {
  const unified = mode !== 'project';
  const parallel = mode === 'parallel';
  test(
    mode === 'reconnect'
      ? 'a new OAuth client cannot consent with the previous login session and can discover tools with fresh approval'
      : parallel
        ? 'twenty agents share an approved connector with distinct work holders until revocation'
        : unified
          ? 'one Dibs approval scopes and revokes tools across spaces'
          : 'private approval binds a single-use browser proof to the selected project tools',
    async (t) => {
      const resource = unified ? RESOURCE : ORIGIN + '/garden/mcp';
      const path = new URL(resource).pathname;
      const directory = await mkdtemp(join(tmpdir(), 'join-'));
      const admin = createGatewayApp();
      const host = new URL(ORIGIN).hostname;
      const app = enrollment(
        admin,
        directory,
        'workspace',
        { host, owner: 'owner' },
        Date.now,
        {
          work: ['show', 'claim', 'heartbeat', 'comment', 'create'],
          garden: ['show'],
          household: ['list_items', 'add_items']
        }
      );
      const oauth = await createPublicApp(gateway, {
        app,
        approval: app.approval,
        custom: [
          {
            name: 'household',
            tools: itemTools,
            gateway
          },
          { name: 'garden', tools: ['show'], gateway }
        ],
        origin: ORIGIN,
        secret: randomBytes(32).toString('hex'),
        redirect_uris: [CALLBACK],
        labels: {},
        database_path: ':memory:'
      });
      const socket = await listenPrivate(admin, directory);
      await once(socket, 'listening');
      const prior = public_base;
      t.after(async () => {
        public_base = prior;
        socket.close();
        oauth.close();
        await rm(directory, { recursive: true, force: true });
      });
      public_base = (await listen(t, app)).base;
      /**
       * @param {string} url
       * @param {string} code
       */
      const approve = async (url, code) => {
        const send = (method = 'GET') =>
          new Promise((resolve, reject) => {
            request(
              {
                socketPath: join(directory, 'serve.sock'),
                path: new URL(url).pathname,
                method,
                headers: {
                  'X-Forwarded-Host': host + ':10000',
                  'Tailscale-User-Login': 'owner',
                  Origin: ORIGIN + ':10000'
                }
              },
              (res) => {
                let body = '';
                res.on('data', (chunk) => {
                  body += chunk;
                });
                res.on('end', () => resolve({ status: res.statusCode, body }));
              }
            )
              .on('error', reject)
              .end(
                method === 'POST'
                  ? (unified
                      ? 'household=list_items&work=show'
                      : 'garden=show') +
                      (mode === 'reconnect' ? '&work=create&work=claim' : '') +
                      (parallel
                        ? '&work=claim&work=heartbeat&work=comment'
                        : '')
                  : undefined
              );
          });
        const page = await send();
        assert(page.body.includes(code));
        assert.equal(page.body.includes('name="work"'), unified);
        if (unified)
          assert.doesNotMatch(page.body, /type="checkbox"[^>]* checked/);
        const approved = await send('POST');
        assert.equal(approved.status, 200);
        assert.match(approved.body, /<h1>Access approved<\/h1>/);
        assert.match(approved.body, /Go back to the app that asked/);
        assert.equal((await send('POST')).status, 410);
      };
      const flow = await authorize(true, resource, approve);
      if (mode === 'reconnect') {
        assert(flow.session);
        const second = await authorize(true, resource, approve, flow.session);
        assert.notEqual(second.client_id, flow.client_id);
        const issued = await exchange(second, { resource });
        assert.equal(issued.status, 200);
        const { access_token } = await issued.json();
        const init = await callMcp(
          access_token,
          {
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'test', version: '1' }
            }
          },
          path
        );
        assert.equal((await init.json()).result.serverInfo.name, 'Dibs');
        const discovery = await callMcp(
          access_token,
          { method: 'tools/list' },
          path
        );
        assert.equal(discovery.status, 200);
        assert(
          (await discovery.json()).result.tools.some(
            /** @param {{name:string}} tool */ (tool) =>
              tool.name === 'list_spaces'
          )
        );
        const spaces = await callMcp(
          access_token,
          {
            method: 'tools/call',
            params: { name: 'list_spaces', arguments: {} }
          },
          path
        );
        const discoveryInfo = JSON.parse(
          (await spaces.json()).result.content[0].text
        );
        assert(discoveryInfo.spaces.includes('work'));
        const release = dirname(import.meta.dirname);
        const sha = basename(release);
        assert.equal(
          discoveryInfo.commit,
          basename(dirname(release)) === 'releases' &&
            /^[a-f0-9]{40}$/.test(sha)
            ? sha
            : null
        );
      }
      const token = await exchange(flow, { resource });
      assert.equal(token.status, 200, await token.clone().text());
      const { access_token, refresh_token } = await token.json();
      const list = { method: 'tools/list' };
      assert.equal(
        (await callMcp(access_token, list, '/household/mcp')).status,
        404
      );
      if (!unified) {
        const discovery = '/.well-known/oauth-protected-resource' + path;
        const challenge = await callMcp('invalid', list, path);
        assert.equal(challenge.status, 401);
        assert.equal(
          challenge.headers.get('www-authenticate'),
          `Bearer resource_metadata="${ORIGIN}${discovery}"`
        );
        assert.equal(
          (await (await fetch(public_base + discovery)).json()).resource,
          resource
        );
        const refresh = await fetch(public_base + '/auth/oauth2/token', {
          method: 'POST',
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: flow.client_id,
            refresh_token,
            resource: RESOURCE
          })
        });
        assert.equal(refresh.status, 400);
      }
      assert.equal(
        (await callMcp(access_token, list, unified ? '/garden/mcp' : '/mcp'))
          .status,
        401
      );
      const result = await (await callMcp(access_token, list, path)).json();
      assert.deepEqual(
        result.result.tools.map(
          /** @param {{name:string}} tool */ (tool) => tool.name
        ),
        unified
          ? [
              ...(parallel || mode === 'reconnect'
                ? ['work__start_session']
                : []),
              'work__show',
              ...(mode === 'reconnect' ? ['work__create', 'work__claim'] : []),
              ...(parallel
                ? ['work__claim', 'work__heartbeat', 'work__comment']
                : []),
              'household__list_items',
              'list_spaces'
            ]
          : ['show']
      );
      if (unified && (parallel || mode === 'reconnect')) {
        const claim = result.result.tools.find(
          /** @param {{name:string}} tool */ (tool) =>
            tool.name === 'work__claim'
        );
        assert.match(claim.description, /Repeating claim does not renew/);
        assert.match(claim.description, /lease_expires_at with work__show/);
        assert.match(
          claim.description,
          parallel ? /Use work__heartbeat/ : /No renewal granted/
        );
      }
      const [grant] = oauth.grants.list();
      assert.deepEqual(grant.grants, {
        ...(unified
          ? {
              work: parallel
                ? ['show', 'claim', 'heartbeat', 'comment']
                : mode === 'reconnect'
                  ? ['show', 'claim', 'create']
                  : ['show']
            }
          : {}),
        ...(unified ? { household: ['list_items'] } : { garden: ['show'] })
      });
      const call = async (/** @type {string} */ name, args = {}) => {
        const reply = await callMcp(
          access_token,
          { method: 'tools/call', params: { name, arguments: args } },
          path
        );
        assert.equal(reply.status, 200);
        return (await reply.json()).result;
      };
      if (mode === 'reconnect') {
        // Create without a preceding initialize exchange on this token.
        const version = '2026-07-28';
        const response = await fetch(public_base + path, {
          method: 'POST',
          headers: {
            ...HEADERS,
            Authorization: 'Bearer ' + access_token,
            'MCP-Protocol-Version': version,
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'work__create'
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'work__create',
              arguments: { title: 'Example', session_id: 'new' },
              _meta: {
                'io.modelcontextprotocol/protocolVersion': version,
                'io.modelcontextprotocol/clientInfo': {
                  name: 'test',
                  version: '1'
                },
                'io.modelcontextprotocol/clientCapabilities': {}
              }
            }
          })
        });
        const envelope = await response.json();
        assert.equal(response.status, 200, JSON.stringify(envelope));
        assert.equal(envelope.error, undefined);
        const created = envelope.result;
        const { session_id, actor, body } = JSON.parse(created.content[0].text);
        assert.match(session_id, /^[a-f0-9]{32}$/);
        assert.equal(actor, grant.actor);
        assert.equal(
          body.actor,
          grant.actor + '/mcp/' + session_id.slice(0, 12)
        );
        assert.equal(body.owner, body.actor);
        assert(!('session_id' in body));
        const legacy = await call('work__create', {
          title: 'Another',
          session_id: 'new'
        });
        const other = JSON.parse(legacy.content[0].text);
        assert.notEqual(other.session_id, session_id);
        assert.equal(
          other.body.actor,
          grant.actor + '/mcp/' + other.session_id.slice(0, 12)
        );
        const claim = await call('work__claim', { id: 'hub-1', session_id });
        assert.equal(JSON.parse(claim.content[0].text).body.actor, body.actor);
        assert(
          (await call('work__claim', { id: 'hub-2', session_id: 'new' }))
            .isError
        );
      }
      let first;
      if (parallel) {
        const sessions = await Promise.all(
          Array.from({ length: 20 }, async () => {
            const start = await call('work__start_session');
            return JSON.parse(start.content[0].text).session_id;
          })
        );
        first = sessions[0];
        const holders = await Promise.all(
          sessions.map(async (session_id, i) => {
            const id = 'hub-' + i;
            const result = await call('work__claim', { id, session_id });
            const { actor, body } = JSON.parse(result.content[0].text);
            assert.equal(actor, grant.actor, 'policy uses the approved actor');
            assert.equal(body.actor, actor + '/mcp/' + session_id.slice(0, 12));
            const renewal = await call('work__heartbeat', { id, session_id });
            assert.equal(
              JSON.parse(renewal.content[0].text).body.actor,
              body.actor
            );
            const comment = await call('work__comment', {
              id,
              session_id,
              text: 'Working'
            });
            assert.equal(
              JSON.parse(comment.content[0].text).body.author,
              body.actor
            );
            return body.actor;
          })
        );
        assert.equal(new Set(holders).size, 20);
        const legacy = await call('work__claim', { id: 'hub-22' });
        assert.equal(
          JSON.parse(legacy.content[0].text).body.actor,
          grant.actor
        );
        assert.equal(
          (
            await call('work__claim', {
              id: 'hub-23',
              session_id: '0'.repeat(32)
            })
          ).isError,
          true
        );
        const denied = await (
          await callMcp(
            access_token,
            {
              method: 'tools/call',
              params: {
                name: 'work__create',
                arguments: { title: 'No permission', session_id: first }
              }
            },
            path
          )
        ).json();
        assert.equal(denied.result, undefined);
        assert.equal(denied.error.code, -32602);
        assert.match(denied.error.message, /work__create not found/);
      }
      assert(oauth.grants.revoke(grant.actor));
      assert.equal((await callMcp(access_token, list, path)).status, 401);
      if (parallel)
        assert.equal(
          (
            await callMcp(
              access_token,
              {
                method: 'tools/call',
                params: {
                  name: 'work__claim',
                  arguments: { id: 'hub-25', session_id: first }
                }
              },
              path
            )
          ).status,
          401
        );
    }
  );
}

/**
 * @param {TestContext} t
 * @param {Express} core
 * @param {string[]} tools
 */
async function workRpc(t, core, tools) {
  const { port } = await listen(t, core);
  const dir = await mkdtemp(join(tmpdir(), 'work-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = join(dir, 'token');
  await writeFile(token, 'internal');
  const work = {
    name: 'work',
    tools,
    gateway: createGateway(token, 'workspace', port)
  };
  const app = createGatewayApp();
  app.post('/mcp', (req, res) =>
    serveMcp(req, res, (server) =>
      registerSpaces(server, [work], 'reader', { work: work.tools })
    )
  );
  const { base } = await listen(t, app);
  const rpc = async (/** @type {string} */ method, params = {}) => {
    const reply = await fetch(base + '/mcp', {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    });
    return (await reply.json()).result;
  };
  return rpc;
}

test('work__activity filters each core page before counting and truncating', async (t) => {
  const core = createGatewayApp();
  let readyReads = 0;
  core.get(['/v0/beads/issues', '/v0/beads/ready'], (req, res) => {
    const query = new URL(req.url, ORIGIN).searchParams;
    const ready = req.path.endsWith('/ready');
    if (ready) readyReads++;
    const gate = query.get('type') === 'gate';
    const all = query.getAll('label');
    const any = query.getAll('label_any');
    const limit = Number(query.get('limit'));
    // A full page of unrelated work precedes both names of the project.
    const rows = Array.from({ length: ready ? 201 : 102 }, (_, i) => ({
      id: 'row-' + i,
      labels: [
        'team',
        i < 100 ? 'repo:other' : i === 100 ? 'repo:old' : 'repo:new'
      ],
      status: ready || gate ? 'open' : i === 100 ? 'in_progress' : 'blocked',
      ...(gate ? { await_type: 'human', title: 'Question' } : {}),
      assignee: 'agent',
      lease_expires_at: '2099-01-01T00:00:00Z'
    })).filter(
      ({ labels }) =>
        all.every((x) => labels.includes(x)) &&
        (!any.length || any.some((x) => labels.includes(x)))
    );
    res.json({ items: rows.slice(0, limit), has_more: rows.length > limit });
  });
  const grants = ['list', 'ready'];
  const rpc = await workRpc(t, core, grants);
  const call = async (args = {}) => {
    const result = await rpc('tools/call', {
      name: 'work__activity',
      arguments: args
    });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const whole = await call();
  assert.equal(whole.work.counts.blocked, 100);
  assert.equal(whole.inbox.count, 100);
  assert.equal(whole.ready.items[0].id, 'row-0');
  assert.ok(
    whole.work.truncated && whole.inbox.truncated && whole.ready.truncated
  );
  const filters = { label: ['team'], label_any: ['repo:new', 'repo:old'] };
  const { work, inbox, ready } = await call(filters);
  assert.deepEqual(work.counts, {
    current: 1,
    holders: 1,
    blocked: 1,
    expired: 0,
    unleased: 0
  });
  assert.deepEqual(work.holders, { agent: ['row-100'] });
  assert.equal(work.blocked[0].id, 'row-101');
  assert.equal(work.truncated, false);
  assert.equal(inbox.count, 2);
  assert.equal(inbox.items[0].id, 'row-100');
  assert.equal(inbox.truncated, false);
  assert.equal(ready.count, 100);
  assert.equal(ready.items[0].id, 'row-100');
  assert.equal(ready.truncated, true);
  const empty = await call({ ...filters, label: ['team', 'absent'] });
  assert.equal(empty.work.counts.current, 0);
  assert.equal(empty.inbox.count, 0);
  assert.equal(empty.ready.count, 0);
  grants.pop();
  assert.deepEqual((await call(filters)).ready, { unavailable: 'not_granted' });
  assert.equal(readyReads, 3);
});

test('work__list exposes deferred and sends status filters on every page', async (t) => {
  const statuses = ['open', 'in_progress', 'blocked', 'closed', 'deferred'];
  const rows = [...statuses, 'deferred'].map((status, i) => ({
    id: 'hub-' + i,
    status
  }));
  const core = createGatewayApp();
  core.get('/v0/beads/issues', (req, res) => {
    const query = new URL(req.url, ORIGIN).searchParams;
    const selected = query.getAll('status');
    const matches = rows.filter((row) => selected.includes(row.status));
    const start = Number(query.get('cursor'));
    const end = start + Number(query.get('limit') ?? 100);
    res.json({
      items: matches.slice(start, end),
      next_cursor: end < matches.length ? String(end) : undefined
    });
  });
  const rpc = await workRpc(t, core, ['list']);
  const name = 'work__list';
  const tool = (await rpc('tools/list')).tools.find(
    (/** @type {{name:string}} */ entry) => entry.name === name
  );
  const [single, multiple] = tool.inputSchema.properties.status.anyOf;
  assert.deepEqual(single.enum, statuses);
  assert.deepEqual(multiple.items.enum, statuses);
  assert.equal(multiple.maxItems, statuses.length);
  const list = async (/** @type {object} */ args) => {
    const result = await rpc('tools/call', { name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const filter = { status: 'deferred', limit: 1 };
  const first = await list(filter);
  assert.deepEqual(first.items, [rows[4]]);
  assert.ok(first.next_cursor);
  assert.deepEqual(await list({ ...filter, cursor: first.next_cursor }), {
    items: [rows[5]]
  });
  assert.deepEqual((await list({ status: ['blocked', 'deferred'] })).items, [
    rows[2],
    rows[4],
    rows[5]
  ]);
  assert.deepEqual((await list({ status: statuses })).items, rows);
});

test('list_spaces distinguishes cached definitions from missing grants', async (t) => {
  let require_acceptance = false;
  const local = Object.assign(
    async () => assert.fail('discovery read task data'),
    {
      createPolicy: async () => ({ require_acceptance })
    }
  );
  const spaces = [
    { name: 'work', tools: workTools, gateway: local },
    { name: 'home', tools: itemTools, gateway: local },
    { name: 'private', tools: workTools, gateway: local }
  ];
  const grants = {
    work: ['ready', 'list', 'claim', 'create', 'show', 'dep_add'],
    home: ['list_items']
  };
  const app = createGatewayApp();
  app.post('/mcp', (req, res) =>
    serveMcp(req, res, (server) =>
      registerSpaces(server, spaces, 'reader', grants, {
        start: () => assert.fail(),
        holder: () => assert.fail()
      })
    )
  );
  const { base } = await listen(t, app);
  const rpc = async (/** @type {string} */ method, params = {}) => {
    const reply = await fetch(base + '/mcp', {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    });
    return (await reply.json()).result;
  };
  const discover = async () => {
    const result = await rpc('tools/call', {
      name: 'list_spaces',
      arguments: {}
    });
    const text = result.content[0].text;
    assert.ok(Buffer.byteLength(text) < 2048);
    const info = JSON.parse(text);
    assert.deepEqual(info.spaces, ['work', 'home']);
    assert.ok('commit' in info && Number.isFinite(Date.parse(info.now)));
    assert.doesNotMatch(text, /private|home__add_items/);
    return info.contract;
  };
  // Cached client predates brief and deferred, and lacks a heartbeat grant.
  const current = await discover();
  const cachedReady = ['label', 'label_any', 'limit'];
  const cachedStatuses = ['open', 'in_progress', 'blocked', 'closed'];
  assert.deepEqual(
    current.tools.work__ready.filter(
      (/** @type {string} */ key) => !cachedReady.includes(key)
    ),
    ['brief']
  );
  assert.deepEqual(
    current.choices['work__list.status'].filter(
      (/** @type {string} */ status) => !cachedStatuses.includes(status)
    ),
    ['deferred']
  );
  assert.match(current.guidance, /refresh tools/);
  assert.ok(!('work__heartbeat' in current.tools));
  assert.match(current.guidance, /absent here.*Saved access/);
  assert.ok(current.tools.work__claim.includes('session_id'));
  assert.ok(current.tools.work__activity);
  assert.deepEqual(current.tools.work__start_session, []);
  assert.ok(current.tools.work__create_batch);
  const { tools } = await rpc('tools/list');
  assert.deepEqual(
    Object.keys(current.tools),
    tools.map((/** @type {{name:string}} */ tool) => tool.name).sort()
  );
  for (const tool of tools)
    assert.deepEqual(
      current.tools[tool.name],
      Object.keys(tool.inputSchema.properties)
    );
  assert.deepEqual(await discover(), current);
  // A required field changes the schema even when the parameter names agree.
  require_acceptance = true;
  const stricter = await discover();
  assert.deepEqual(stricter.tools, current.tools);
  assert.notEqual(stricter.revision, current.revision);
  const scoped = ['heartbeat', 'defer', 'undefer', 'unclaim'];
  for (const name of scoped) assert.ok(!('work__' + name in current.tools));
  grants.work.push(...scoped);
  const expanded = await discover();
  for (const name of scoped)
    assert.ok(expanded.tools['work__' + name].includes('session_id'));
  assert.notEqual(expanded.revision, stricter.revision);
});
