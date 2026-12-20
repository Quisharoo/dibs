import {
  getOAuthProviderApi,
  oauthProvider,
  oauthProviderAuthServerMetadata,
  verifyOAuthQueryParams
} from '@better-auth/oauth-provider';
import { betterAuth } from 'better-auth';
import { createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { getMigrations } from 'better-auth/db/migration';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { decodeGrant, personal, registerSpaces } from './connector.js';
import { householdTools, registerHousehold } from './household.js';
import { bearerToken, clientAddress, createGatewayApp } from './http.js';
import { serveMcp } from './mcp.js';
import { html, layout, matchCode, styleHash } from './page.js';
import { ACTOR, TASK_INSTRUCTIONS, registerTools, workTools } from './tools.js';
import { prepareSessions, workspaceSessions } from './workspace.js';

/**
 * @import { Request as ExpressRequest, Response as ExpressResponse } from 'express'
 * @import { OAuthOptions, Scope } from '@better-auth/oauth-provider'
 * @import { github } from 'better-auth/social-providers'
 * @import { Gateway } from './tools.js'
 */

/** @typedef {{ownerKey:boolean,start:(source:string,digest:string,space:string)=>string|undefined,consume:(digest:string)=>{actor:string,tools:string[]}|{url:string}|undefined}} Approval */
/**
 * Where the owner approves, in the words of the hub's approval mode. Only a
 * Tailscale hub sends the owner to Tailscale (decision 0007).
 *
 * @param {boolean} ownerKey
 */
export function approvalSteps(ownerKey) {
  return ownerKey
    ? {
        open: 'Keep this tab open. On the owner’s phone, open the Dibs alert or the admin bookmark and sign in with a passkey or the owner key.',
        here: 'If this is the owner’s device'
      }
    : {
        open: 'Keep this tab open. On the owner’s phone, turn on Tailscale and open the Dibs alert or the private admin bookmark.',
        here: 'If this is the owner’s Tailscale device'
      };
}
// Poll without consuming the one-use proof or creating more requests.
const poll = `const form=document.querySelector('form');
const statusLine=document.getElementById('status');
let submitting=false;
form.addEventListener('submit',()=>{submitting=true;});
async function check(){
  try{
    const reply=await fetch('/enroll/status',{method:'POST',body:form.dataset.digest,redirect:'error'});
    if(submitting)return;
    if(reply.status===200){form.requestSubmit();return;}
    if(reply.status===410){
      statusLine.textContent='This request ended. Start a new connection from your app.';
      form.hidden=true;
      return;
    }
    statusLine.textContent=reply.status===202?'Waiting for approval. This page checks automatically.':'Connection interrupted. Retrying…';
  }catch{statusLine.textContent='Connection interrupted. Retrying…';}
  if(!submitting)setTimeout(check,4000);
}
setTimeout(check,4000);`;
const scriptHash = createHash('sha256').update(poll).digest('base64');
const SCOPE = 'beads';
const OAUTH_BASE = '/auth';
const LOGIN = '/oauth/sign-in';
const CONSENT = '/oauth/consent';
const REGISTER = OAUTH_BASE + '/oauth2/register';
const REDIRECTS = z.object({
  redirect_uris: z.array(z.string()).min(1).max(8)
});
const GITHUB_ACCOUNT = z.looseObject({ id: z.number().int().positive() });
/** @typedef {NonNullable<Awaited<ReturnType<ReturnType<typeof github>['getUserInfo']>>>['data']} GithubProfile */

/**
 * @typedef {{
 *  origin: string, secret: string, github_client_id?: string, github_client_secret?: string,
 *  approval?:Approval,app?:import("express").Express,
 *  owner_id?: number, redirect_uris: string[], labels: Record<string, string>, database_path: string,
 *  custom?:import("./spaces.js").Space[],household?: Gateway, github_fetch?: typeof fetch
 * }} PublicConfig
 */

/**
 * @param {string} token
 * @param {number} owner_id
 * @param {typeof fetch} githubFetch
 */
async function verifyOwner(token, owner_id, githubFetch) {
  try {
    const response = await githubFetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json'
      },
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    });
    if (response.ok) {
      const profile = GITHUB_ACCOUNT.parse(await response.json());
      if (profile.id === owner_id) {
        return profile;
      }
    }
  } catch {
    // Fail closed on upstream errors and malformed GitHub profiles.
  }
}

/**
 * Copy the provider status, headers, and cookies without logging OAuth data.
 *
 * @param {Response} result
 * @param {ExpressResponse} response
 * @param {boolean} [redirect_browser]
 */
async function sendOAuthResponse(result, response, redirect_browser = false) {
  const headers = new Headers(result.headers);
  let status = result.status;
  let body = Buffer.from(await result.arrayBuffer());
  if (
    redirect_browser &&
    result.ok &&
    headers.get('Content-Type')?.startsWith('application/json')
  ) {
    const redirect = z
      .object({ redirect: z.literal(true), url: z.string() })
      .safeParse(JSON.parse(body.toString('utf8')));
    if (redirect.success) {
      status = 303;
      headers.set('Location', redirect.data.url);
      headers.delete('Content-Type');
      headers.delete('Content-Length');
      body = Buffer.alloc(0);
    }
  }
  headers.forEach((value, key) => {
    if (key !== 'set-cookie') {
      response.set(key, value);
    }
  });
  const cookies = result.headers.getSetCookie();
  if (cookies.length) {
    response.set('Set-Cookie', cookies);
  }
  response.status(status).send(body);
}

/** @param {string} text */
function escapeAttribute(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * @param {ExpressRequest} request
 * @param {string} origin
 * @param {string | undefined} raw_body
 * @param {string} [path]
 * @param {string} [content_type]
 */
function oauthRequest(
  request,
  origin,
  raw_body,
  path = request.originalUrl,
  content_type = request.get('content-type')
) {
  // Resolve path against the configured origin without accepting an absolute request target.
  const url = new URL(origin);
  const query_at = path.indexOf('?');
  url.pathname = query_at === -1 ? path : path.slice(0, query_at);
  url.search = query_at === -1 ? '' : path.slice(query_at);
  const headers = new Headers();
  for (const key of [
    'accept',
    'authorization',
    'cookie',
    'origin',
    'referer',
    'sec-fetch-mode',
    'sec-fetch-site'
  ]) {
    const value = request.get(key);
    if (value) {
      headers.set(key, value);
    }
  }
  if (content_type) {
    headers.set('content-type', content_type);
  }
  return new Request(url, { method: request.method, headers, body: raw_body });
}

/**
 * @param {Gateway} gateway
 * @param {PublicConfig} config
 */
export async function createPublicApp(gateway, config) {
  const {
    origin,
    secret,
    owner_id = 0,
    approval,
    redirect_uris,
    github_fetch: githubFetch = fetch
  } = config;
  const origin_url = new URL(origin);
  if (
    origin_url.protocol !== 'https:' ||
    origin_url.origin !== origin ||
    !/^[a-f\d]{64,}$/i.test(secret) ||
    (!approval &&
      (!Number.isSafeInteger(owner_id) ||
        owner_id <= 0 ||
        !config.github_client_id ||
        !config.github_client_secret)) ||
    redirect_uris.length === 0 ||
    redirect_uris.some((uri) => {
      const url = new URL(uri);
      return (
        url.protocol !== 'https:' || url.username || url.password || url.hash
      );
    }) ||
    Object.values(config.labels).some((label) => !ACTOR.test(label))
  ) {
    throw new Error('Invalid public gateway configuration');
  }

  const resource = origin + '/mcp';
  const home = origin + '/household/mcp';
  const resources = config.household ? [resource, home] : [resource];
  const names = new Map([
    [resource, 'work'],
    [home, 'household']
  ]);
  for (const space of config.custom ?? []) {
    if (!approval) throw new Error('Custom spaces require approval');
    if (personal(space.tools)) continue;
    const url = origin + '/' + space.name + '/mcp';
    resources.push(url);
    names.set(url, space.name);
  }
  const allowed = new Set(redirect_uris);
  /** @type {OAuthOptions<Scope[]>} */
  const provider_options = {
    loginPage: LOGIN,
    consentPage: CONSENT,
    scopes: [SCOPE, 'offline_access'],
    grantTypes: ['authorization_code', 'refresh_token'],
    accessTokenExpiresIn: 3600,
    resources,
    clientRegistrationDefaultResources: resources,
    clientRegistrationAllowedResources: resources,
    clientRegistrationDefaultScopes: [SCOPE, 'offline_access'],
    clientRegistrationAllowedScopes: [SCOPE, 'offline_access'],
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    clientRegistrationRequirePKCE: true,
    validateRedirectUri: (uri, _registered, matches) =>
      matches && allowed.has(uri),
    disableJwtPlugin: true
  };
  const database = new DatabaseSync(config.database_path);
  database.exec('PRAGMA max_page_count = 8192');
  const auth = betterAuth({
    baseURL: origin,
    basePath: OAUTH_BASE,
    secret,
    database,
    trustedOrigins: [origin],
    rateLimit: { enabled: false }, // The loopback gateway applies its own bounded per-client and listener budgets.
    logger: { disabled: true },
    account: { encryptOAuthTokens: true, accountLinking: { enabled: false } },
    socialProviders: approval
      ? {}
      : {
          github: {
            clientId: config.github_client_id ?? '',
            clientSecret: config.github_client_secret ?? '',
            disableDefaultScope: true,
            async getUserInfo(tokens) {
              const profile =
                tokens.accessToken &&
                (await verifyOwner(tokens.accessToken, owner_id, githubFetch));
              if (!profile) {
                return null;
              }
              const id = String(owner_id);
              return {
                user: {
                  name: 'Beads owner',
                  email: `github-${id}@users.noreply.github.com`,
                  emailVerified: true
                },
                // Better Auth uses the validated provider ID as the account subject.
                data: /** @type {GithubProfile} */ ({ ...profile, id })
              };
            }
          }
        },
    plugins: [
      oauthProvider(provider_options),
      {
        id: 'beads-token-verifier',
        endpoints: {
          // Only the adapter below can reach this endpoint. Never forward /auth/*.
          completeApproval: createAuthEndpoint(
            '/complete-approval',
            {
              method: 'POST',
              body: z.object({
                actor: z.string(),
                tools: z.array(z.string()),
                oauth_query: z.string()
              })
            },
            async (ctx) => {
              if (!approval) throw new Error('Approval disabled');
              const { actor, tools, oauth_query } = ctx.body;
              const query = new URLSearchParams(oauth_query);
              const adapter = ctx.context.internalAdapter;
              const user = await adapter.createUser(
                {
                  name: actor,
                  email: actor + '@hub.invalid',
                  emailVerified: false
                },
                { method: 'anonymous' }
              );
              database
                .prepare('INSERT INTO hub_grants VALUES(?,?,?,?,?)')
                .run(
                  user.id,
                  actor,
                  query.get('client_id'),
                  query.get('resource'),
                  JSON.stringify(tools)
                );
              const session = await adapter.createSession(user.id);
              await setSessionCookie(ctx, { session, user });
              return ctx.json({ success: true });
            }
          ),
          verifyHubToken: createAuthEndpoint.serverOnly(
            {
              method: 'POST',
              body: z.object({ token: z.string() })
            },
            async (ctx) =>
              ctx.json(
                await getOAuthProviderApi(
                  ctx,
                  provider_options
                ).requireActiveAccessToken(ctx.body.token)
              )
          )
        }
      }
    ]
  });
  try {
    const migrations = await getMigrations(auth.options);
    await migrations.runMigrations();
    if (approval) {
      database.exec(
        'CREATE TABLE IF NOT EXISTS hub_grants(subject TEXT PRIMARY KEY, actor TEXT UNIQUE, client TEXT NOT NULL, audience TEXT NOT NULL, tools TEXT NOT NULL)'
      );
      prepareSessions(database);
    }
  } catch {
    database.close();
    throw new Error('OAuth database migration failed');
  }

  /**
   * @param {string} subject
   * @param {string} client
   * @param {string} audience
   */
  function findGrant(subject, client, audience) {
    return database
      .prepare(
        'SELECT actor, tools FROM hub_grants WHERE subject=? AND client=? AND audience=?'
      )
      .get(subject, client, audience);
  }

  const app = config.app ?? createGatewayApp();
  const metadata = oauthProviderAuthServerMetadata(auth);
  const metadata_path = '/.well-known/oauth-protected-resource';
  app.get(
    [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/auth'
    ],
    async (request, response) => {
      await sendOAuthResponse(
        await metadata(oauthRequest(request, origin, undefined)),
        response
      );
    }
  );
  app.get([LOGIN, CONSENT], async (request, response) => {
    const query = new URL(request.originalUrl, origin).search.slice(1);
    if (!(await verifyOAuthQueryParams(query, secret))) {
      response.status(400).send('Invalid or expired authorization request.');
      return;
    }
    const message =
      request.path === LOGIN
        ? approval
          ? 'Request owner approval'
          : 'Sign in with GitHub'
        : 'Allow';
    const action = request.path === LOGIN ? LOGIN : CONSENT;
    const callback = new URLSearchParams(query).get('redirect_uri');
    const board = names.get(
      new URLSearchParams(query).get('resource') ?? resource
    );
    const unified = approval && board === 'work';
    const consent =
      action === CONSENT && callback && allowed.has(callback)
        ? unified
          ? `<p>Use only the Dibs spaces and tools selected by the owner. Return to ${html(callback)}.</p>`
          : `<dl class="kv"><dt>Board</dt><dd>${html(board ?? '')}</dd><dt>Returns to</dt><dd>${html(callback)}</dd></dl><p>It can read and update the ${html(board ?? '')} board.</p>`
        : '';
    const allowedOrigins = [...allowed]
      .map((uri) => new URL(uri).origin)
      .join(' ');
    const buttons =
      action === LOGIN
        ? `<button class="go block">${message}</button>`
        : '<button class="go block" name="accept" value="true">Allow</button><button class="textbtn" name="accept" value="false">Deny</button>';
    const heading =
      action === LOGIN
        ? '<h1>Connect an app to Dibs</h1><p class="lede">The hub owner decides which app may use which board.</p>'
        : '<h1>Allow this app to use Dibs?</h1>';
    response
      .set({
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${styleHash}'; frame-ancestors 'none'; form-action 'self' https://github.com ${allowedOrigins}`,
        'Referrer-Policy': 'same-origin'
      })
      .type('html')
      .send(
        layout({
          title: action === LOGIN ? 'Connect an app' : 'Allow access',
          body: `${heading}${consent}<form method="post" action="${action}"><input type="hidden" name="oauth_query" value="${escapeAttribute(query)}"><div class="actions">${buttons}</div></form>`
        })
      );
  });

  app.post([LOGIN, CONSENT], async (request, response) => {
    const form = new URLSearchParams(response.locals.raw_body.toString('utf8'));
    const oauth_query = form.get('oauth_query');
    if (
      request.get('origin') !== origin ||
      !oauth_query ||
      !(await verifyOAuthQueryParams(oauth_query, secret))
    ) {
      response.status(400).send('Invalid or expired authorization request.');
      return;
    }
    const login = request.path === LOGIN;
    if (login && approval) {
      const params = new URLSearchParams(oauth_query);
      const audience = params.get('resource');
      if (
        !audience ||
        !resources.includes(audience) ||
        params.getAll('resource').length !== 1
      )
        return response.sendStatus(400);
      const space = names.get(audience);
      if (!space) return response.sendStatus(400);
      const proof = form.get('proof');
      const nonce = proof ?? randomBytes(32).toString('hex');
      const digest = createHash('sha256')
        .update(nonce + '\n' + oauth_query)
        .digest('hex');
      response.set({
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${styleHash}'; script-src 'sha256-${scriptHash}'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'`,
        'Referrer-Policy': 'same-origin'
      });
      const grant = proof
        ? approval.consume(digest)
        : { url: approval.start(clientAddress(request), digest, space) };
      if (!grant)
        return response
          .status(410)
          .send('This request ended. Start a new connection from your app.');
      if ('url' in grant) {
        if (!grant.url) return response.sendStatus(429);
        const steps = approvalSteps(approval.ownerKey);
        return response
          .status(proof ? 202 : 200)
          .type('html')
          .send(
            layout({
              title: `Approve ${space === 'work' ? 'Dibs' : space}`,
              script: poll,
              body: `<p class="over">Waiting for the owner</p><h1>Approve ${html(space === 'work' ? 'Dibs' : space)} access</h1>${matchCode(digest.slice(0, 12), 'The owner checks this code before approving.')}<ol class="steps"><li>${steps.open}</li><li>Select the request with this code, check the ${html(space === 'work' ? 'Dibs' : space)} tools and tap Approve. ${steps.here}, <a href="${html(grant.url)}" target="_blank" rel="noreferrer">open the approval page here</a>.</li></ol><div class="notice"><p id="status" role="status">Waiting for approval. This page checks automatically.</p></div><form method="post" data-digest="${digest}"><input type="hidden" name="oauth_query" value="${escapeAttribute(oauth_query)}"><input type="hidden" name="proof" value="${escapeAttribute(nonce)}"><div class="actions"><button class="block">Check now</button></div></form>`
            })
          );
      }
      return sendOAuthResponse(
        await auth.handler(
          oauthRequest(
            request,
            origin,
            JSON.stringify({ ...grant, oauth_query }),
            OAUTH_BASE + '/complete-approval',
            'application/json'
          )
        ),
        response,
        true
      );
    }
    if (approval && !login && form.get('accept') === 'true') {
      // The browser session can change between owner approval and consent.
      const params = new URLSearchParams(oauth_query);
      const session = await auth.api.getSession({
        headers: oauthRequest(request, origin, undefined).headers
      });
      if (
        !session ||
        !findGrant(
          session.user.id,
          params.get('client_id') ?? '',
          params.get('resource') ?? ''
        )
      ) {
        response
          .status(403)
          .send(
            'This session does not match the approved connection. Restart sign-in from your app.'
          );
        return;
      }
    }
    const body = login
      ? { oauth_query, provider: 'github' }
      : { oauth_query, accept: form.get('accept') === 'true' };
    const path = login
      ? OAUTH_BASE + '/sign-in/social'
      : OAUTH_BASE + '/oauth2/consent';
    const result = await auth.handler(
      oauthRequest(
        request,
        origin,
        JSON.stringify(body),
        path,
        'application/json'
      )
    );
    await sendOAuthResponse(result, response, true);
  });

  app.get(OAUTH_BASE + '/oauth2/authorize', async (request, response) => {
    const query = new URL(request.originalUrl, origin).searchParams;
    if (query.getAll('resource').length > 1) {
      response.status(400).json({ error: 'invalid_target' });
      return;
    }
    if (!query.has('resource')) {
      query.set('resource', resource);
    }
    if (approval && !query.get('prompt')?.split(' ').includes('none'))
      query.set('prompt', 'login consent');
    const path = OAUTH_BASE + '/oauth2/authorize?' + query;
    await sendOAuthResponse(
      await auth.handler(oauthRequest(request, origin, undefined, path)),
      response,
      true
    );
  });
  if (!approval)
    app.get(OAUTH_BASE + '/callback/github', async (request, response) => {
      await sendOAuthResponse(
        await auth.handler(oauthRequest(request, origin, undefined)),
        response,
        true
      );
    });
  app.post(REGISTER, async (request, response) => {
    const raw_body = response.locals.raw_body.toString('utf8');
    try {
      const registration = REDIRECTS.parse(JSON.parse(raw_body));
      if (!registration.redirect_uris.every((uri) => allowed.has(uri))) {
        throw new Error('Unknown redirect URI');
      }
    } catch {
      response.status(400).json({ error: 'invalid_redirect_uri' });
      return;
    }
    await sendOAuthResponse(
      await auth.handler(oauthRequest(request, origin, raw_body)),
      response
    );
  });
  app.post(OAUTH_BASE + '/oauth2/token', async (request, response) => {
    if (!request.is('application/x-www-form-urlencoded')) {
      response.status(415).json({ error: 'invalid_request' });
      return;
    }
    // An omitted resource inherits the board bound at authorization.
    const raw_body = response.locals.raw_body.toString('utf8');
    await sendOAuthResponse(
      await auth.handler(oauthRequest(request, origin, raw_body)),
      response
    );
  });
  app.post(OAUTH_BASE + '/oauth2/revoke', async (request, response) => {
    const raw_body = response.locals.raw_body.toString('utf8');
    await sendOAuthResponse(
      await auth.handler(oauthRequest(request, origin, raw_body)),
      response
    );
  });

  /**
   * @param {string} path
   * @param {Gateway} board
   * @param {typeof registerHousehold | typeof registerTools} register
   * @param {string[]} [ceiling]
   */
  function mount(path, board, register, ceiling) {
    const audience = origin + path;
    const discovery = metadata_path + path;
    app.get(
      path === '/mcp' ? [discovery, metadata_path] : discovery,
      async (_request, response) => {
        const result = await auth.api.getOAuthServerConfig();
        response.json({
          resource: audience,
          authorization_servers: [result.issuer],
          scopes_supported: [SCOPE, 'offline_access'],
          bearer_methods_supported: ['header']
        });
      }
    );
    app.all(path, async (request, response) => {
      /** @type {string | undefined} */
      let client_id;
      /** @type {string[]|undefined} */
      let tools;
      /** @type {string|undefined} */
      let approvedActor;
      // Why a request is refused, for the request log only (hub-d3xqb). Never
      // the token or a provider's reply.
      let reason = 'no_bearer';
      try {
        const token = bearerToken(request);
        if (token) {
          reason = 'token_invalid';
          const payload = await auth.api.verifyHubToken({ body: { token } });
          reason = 'token_claims';
          const { sub, aud, scope } = payload;
          if (
            sub &&
            (aud === audience ||
              (Array.isArray(aud) &&
                aud.length === 1 &&
                aud[0] === audience)) &&
            typeof scope === 'string' &&
            scope.split(' ').includes(SCOPE) &&
            typeof payload.client_id === 'string' &&
            ACTOR.test(payload.client_id) &&
            !payload.cnf
          ) {
            reason = 'not_approved client=' + payload.client_id;
            if (approval) {
              const grant = findGrant(sub, payload.client_id, audience);
              if (grant) {
                tools = z
                  .array(z.string())
                  .parse(JSON.parse(String(grant.tools)));
                approvedActor = String(grant.actor);
                client_id = payload.client_id;
              }
            } else {
              const context = await auth.$context;
              const accounts = await context.internalAdapter.findAccounts(sub);
              const account = accounts.find(
                (entry) =>
                  entry.providerId === 'github' &&
                  entry.accountId === String(owner_id)
              );
              if (account) {
                const { accessToken } = await auth.api.getAccessToken({
                  body: { accountId: account.id, userId: sub }
                });
                if (
                  accessToken &&
                  (await verifyOwner(accessToken, owner_id, githubFetch))
                ) {
                  client_id = payload.client_id;
                }
              }
            }
          }
        }
      } catch {
        // Fail closed without emitting credentials or provider response details.
      }
      if (!client_id) {
        response.locals.reason = reason;
        response
          .set(
            'WWW-Authenticate',
            `Bearer resource_metadata="${origin}${discovery}"`
          )
          .status(401)
          .json({ error: 'unauthorized' });
        return;
      }
      const actor = Object.hasOwn(config.labels, client_id)
        ? config.labels[client_id]
        : `oauth-${client_id}`;
      if (path === '/mcp' && tools?.some((t) => t.includes('/'))) {
        const grants = decodeGrant('work', tools);
        const spaces = [
          { name: 'work', gateway, tools: workTools },
          ...(config.custom ?? [])
        ];
        if (config.household)
          spaces.push({
            name: 'household',
            gateway: config.household,
            tools: householdTools
          });
        return serveMcp(
          request,
          response,
          (server) =>
            registerSpaces(
              server,
              spaces,
              approvedActor ?? actor,
              grants,
              approvedActor
                ? workspaceSessions(database, approvedActor)
                : undefined
            ),
          undefined,
          TASK_INSTRUCTIONS
        );
      }
      await serveMcp(
        request,
        response,
        (server) =>
          register(
            server,
            board,
            approvedActor ?? actor,
            ceiling ? ceiling.filter((t) => tools?.includes(t)) : tools
          ),
        undefined,
        // A household board has items, not task ids.
        register === registerTools ? TASK_INSTRUCTIONS : undefined
      );
    });
  }
  mount('/mcp', gateway, registerTools);
  if (config.household)
    mount('/household/mcp', config.household, registerHousehold);
  for (const space of config.custom ?? [])
    if (!personal(space.tools))
      mount(
        '/' + space.name + '/mcp',
        space.gateway,
        registerTools,
        space.tools
      );
  /** @type {import('./admin.js').OAuthAdmin} */
  const grants = {
    list: () =>
      database
        .prepare('SELECT actor,audience,tools FROM hub_grants')
        .all()
        .map((row) => ({
          kind: 'oauth',
          actor: String(row.actor),
          version: String(row.actor),
          grants: decodeGrant(
            names.get(String(row.audience)) ?? 'inactive',
            z.array(z.string()).parse(JSON.parse(String(row.tools)))
          )
        })),
    revoke: (actor) =>
      database.prepare('DELETE FROM hub_grants WHERE actor=?').run(actor)
        .changes === 1
  };
  return { app, grants, close: () => database.close() };
}
