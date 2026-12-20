import { execFile } from 'node:child_process';
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual
} from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { administration, agentInvite, inviteScriptHash } from './admin.js';
import { approvePage, approvedPage, stoppedPage } from './approval-page.js';
import { attachmentInputs } from './attachments.js';
import { TICK, recordAttention } from './attention.js';
import { authenticate } from './automation.js';
import { heldClaims, releaseClaim } from './claims.js';
import {
  cliReadTools,
  cliTools,
  mountCli,
  mountSpaceCli,
  spaceScopes
} from './cli.js';
import { clientsBehind, recordClient } from './clients.js';
import { openHumanGates } from './gates.js';
import {
  bearerToken,
  clientAddress,
  createGatewayApp,
  createGatewayServer
} from './http.js';
import { gateFormat, gateInstructions } from './human-gate.js';
import { installerProof } from './installer-proof.js';
import { itemReadTools } from './item-tools.js';
import { html, layout, styleHash } from './page.js';
import { passkeyScript, passkeyScriptHash, passkeys } from './passkey.js';
import { people, signIns } from './people.js';
import { createRules, loadPolicy } from './policy.js';
import { telegramPairing } from './telegram-pairing.js';
import { ACTOR, workReadTools, workTools } from './tools.js';

/** @import { Express } from 'express' */

const privateSockets = new WeakSet();

/**
 * Serve runs as root. The service umask and private directory prevent
 * unrelated local users from supplying trusted proxy headers.
 *
 * @param {Express} app
 * @param {string} directory
 */
export async function listenPrivate(app, directory) {
  const path = join(directory, 'serve.sock');
  const existing = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing?.isSocket()) await rm(path);
  const server = createGatewayServer(app, undefined, { fronted: true });
  server.on('connection', (socket) => privateSockets.add(socket));
  return server.listen(path);
}

/**
 * The network a pending request counts against. clientAddress gives an IPv6
 * client's /64; one subscriber or cloud tenant usually holds a whole /48, so
 * the waiting-request budget groups those. IPv4 stays per address.
 *
 * @param {string} source
 */
export function network(source) {
  if (!source.endsWith('::/64')) return source;
  return source.split(':').slice(0, 3).join(':') + '::/48';
}

const hostName = z.string().regex(/^[a-z0-9][a-z0-9.-]+$/);
/**
 * How the owner proves who they are on /admin and /approve. `tailscale`, the
 * default, trusts the Tailscale-User-Login header that only Serve can set on
 * the private socket. `owner-key` asks for a key the owner holds, checked
 * against its SHA-256 digest, so any TLS reverse proxy can front the page
 * (decision 0007). It never reads the Tailscale header.
 */
// `private_ca` says the hub's certificate comes from a private CA, so /join
// leads with the pinned-CA install block. The hub never serves the CA itself:
// clients get it and its pin out of band (decision 0007).
const privateCa = z.boolean().optional();
/**
 * How many machines from one network may wait for approval at once. The hub
 * also caps all waiting requests at 256, so this never raises that.
 */
const pendingPerNetwork = z.number().int().min(1).max(256).optional();
const settings = z.union([
  z.object({
    host: hostName,
    owner: z.string().min(1),
    approval: z.literal('tailscale').optional(),
    private_ca: privateCa,
    pending_per_network: pendingPerNetwork
  }),
  z.object({
    host: hostName,
    approval: z.literal('owner-key'),
    owner_key_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    private_ca: privateCa,
    pending_per_network: pendingPerNetwork
  })
]);
/**
 * The approval mode an enroll.json selects. The installer, the connector page
 * and refresh-installer.js all read it from here.
 *
 * @param {unknown} config
 * @returns {'tailscale'|'owner-key'}
 */
export function approvalMode(config) {
  return settings.parse(config).approval ?? 'tailscale';
}
const SESSION = '__Host-beads-admin';
const SESSION_MS = 12 * 3600000;
const LOGIN_FAILURES = 5;
const scripts = new URL('../scripts/', import.meta.url);
const assets = [
  'beads-attribution.py',
  'beads-read.py',
  'beads-files.py',
  'beads-agent-setup.js',
  'beads-task-hook'
];

const releaseFiles = [
  'install.sh',
  'install-binary.sh',
  'install-wrapper.sh',
  ...assets
];

/**
 * One digest over every client file. The installed bdh keeps the digest it
 * was built from, so health can tell a machine its wrapper is out of date.
 */
export async function clientRelease() {
  const hash = createHash('sha256');
  for (const file of releaseFiles) {
    const bytes = await readFile(new URL(file, scripts), 'utf8');
    // The setup script pins the installer, which embeds this digest. Hash it
    // without that pin, as refresh-installer.js does, to avoid a cycle.
    hash
      .update(file + '\0')
      .update(bytes.replace(/(?<=^digest = ")[a-f0-9]{64}/m, '0'.repeat(64)));
  }
  return hash.digest('hex');
}

/**
 * @param {string} [host]
 * @param {'tailscale'|'owner-key'} [approval] - Only a Tailscale hub tells
 * the user that approval runs on Tailscale.
 */
export async function renderInstaller(
  host = '${BEADS_HUB_HOST:-}',
  approval = 'tailscale'
) {
  const template = await readFile(new URL('install.sh', scripts), 'utf8');
  const binary = await readFile(new URL('install-binary.sh', scripts), 'utf8');
  const wrapper = (
    await readFile(new URL('install-wrapper.sh', scripts), 'utf8')
  ).replace('CLIENT_RELEASE_PLACEHOLDER', await clientRelease());
  const manifest = await Promise.all(
    assets.map(async (file) => {
      const bytes = await readFile(new URL(file, scripts));
      return createHash('sha256').update(bytes).digest('hex') + '  ' + file;
    })
  );
  return template
    .replace('# CLIENT_DIGESTS', manifest.join('\n'))
    .replace('# INSTALL_WRAPPER', () => wrapper)
    .replace('HUB_HOST_PLACEHOLDER', host)
    .replace(
      'OWNER_APPROVAL_PLACEHOLDER',
      approval === 'tailscale' ? ' on Tailscale' : ''
    )
    .replace('# INSTALL_BINARY', () => binary);
}

/**
 * The SHA-256 of the exact bytes the public listener serves at /install.
 * Version 4 identity carries it, so self-update runs only the installer the
 * authenticated hub vouches for, not whatever the public listener returns.
 *
 * @param {string} host
 * @param {'tailscale'|'owner-key'} approval
 */
export async function installerDigest(host, approval) {
  return createHash('sha256')
    .update(await renderInstaller(host, approval))
    .digest('hex');
}

/**
 * The /install digest an enroll.json serves, for {@link identityRoute}. Both
 * listeners pin the same bytes.
 *
 * @param {unknown} config
 */
export function installerPin(config) {
  const { host } = settings.parse(config);
  const approval = approvalMode(config);
  return () => installerDigest(host, approval);
}

/**
 * Where the owner approves, on Tailscale and behind a proxy alike. The one
 * place that knows the address: approval links, the owner sign-in and
 * `dibs open` (through {@link identityRoute}) all take it from here.
 *
 * @param {string} host
 */
function ownerOrigin(host) {
  return 'https://' + host + ':10000';
}

/**
 * The owner page an enroll.json serves, for {@link identityRoute}.
 *
 * @param {unknown} config
 */
export function ownerPage(config) {
  return ownerOrigin(settings.parse(config).host) + '/admin';
}

/**
 * @param {Express} app
 * @param {string} directory
 * @param {string} project
 * @param {{name: string, tools: string[]}[]} [spaces] - Custom spaces, which
 * version 3 clients list in bdh health with whether this machine may use them.
 * @param {() => Promise<string>} [installer] - The /install digest, for
 * version 4 clients. A hub without enrollment serves no installer to pin.
 * @param {string} [owner] - The owner page address, for clients that ask
 * with owner=1. A hub without enrollment has no owner page.
 */
export function identityRoute(
  app,
  directory,
  project,
  spaces = [],
  installer = undefined,
  owner = undefined
) {
  app.post('/attention', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const client = await authenticate(
      join(directory, 'cli.json'),
      bearerToken(req),
      true
    );
    if (!client) return res.status(401).end();
    const tick = TICK.safeParse(req.query);
    if (!tick.success) return res.status(400).end();
    await recordAttention(directory, client.actor, tick.data).catch(() => {});
    return res.status(204).end();
  });
  app.get('/identity', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const client = await authenticate(
      join(directory, 'cli.json'),
      bearerToken(req),
      true
    );
    if (!client)
      return res
        .status(401)
        .send(
          'Invalid credential. Check your bearer or ask the owner to restore access.'
        );
    // Machines report their client so the admin page can list those behind.
    await recordClient(directory, client.actor, req.query.client).catch(
      () => {}
    );
    return res.type('text').send(
      [
        client.actor,
        project,
        ...client.tools,
        ...(['3', '4'].includes(String(req.query.versions))
          ? spaces.map(
              (space) =>
                'space=' +
                space.name +
                ':' +
                (spaceScopes(client.grants?.[space.name], space.tools).length
                  ? 'yes'
                  : 'no')
            )
          : []),
        // Only for clients that ask: older ones read every field before
        // core= as a scope.
        ...(req.query.owner === '1' && owner ? ['owner=' + owner] : []),
        // Version 1 clients parse everything after core= as the version.
        ...(['1', '2', '3', '4'].includes(String(req.query.versions))
          ? ['core=' + app.locals.coreVersion]
          : []),
        // Before client=, which every version parses as the last field.
        ...(req.query.versions === '4' && installer
          ? ['installer=' + (await installer())]
          : []),
        ...(['2', '3', '4'].includes(String(req.query.versions))
          ? ['client=' + (await clientRelease())]
          : [])
      ].join(' ')
    );
  });
}

/**
 * Owner-written conventions (labels, priorities, areas) for this hub. Agents
 * read them with `bdh conventions` before filing work.
 *
 * @param {Express} app
 * @param {string} directory
 * @param {string} [automationFile] - Only on the private automation listener.
 */
export function conventionsRoute(app, directory, automationFile) {
  app.get('/conventions', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const token = bearerToken(req);
    const client = await authenticate(join(directory, 'cli.json'), token, true);
    const automation =
      !client && automationFile
        ? await authenticate(automationFile, token)
        : undefined;
    if (!client && !automation?.tools.some((name) => workTools.includes(name)))
      return res
        .status(401)
        .send(
          'Invalid credential. Check your bearer or ask the owner to restore access.'
        );
    const text = await readFile(
      join(directory, 'conventions.md'),
      'utf8'
    ).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (text === undefined)
      return res
        .type('text/markdown')
        .send(await defaultConventions(directory));
    return res.type('text/markdown').send(text);
  });
}

export const NO_CONVENTIONS =
  'This hub publishes no conventions. Ask the owner to add conventions.md to the hub config directory.\n';

const GATE_SECTION = '## Needing the owner';

/**
 * Include the create rules the hub's policy enforces, and the gate syntax from
 * conventions.md.example.
 *
 * @param {string} directory
 */
export async function defaultConventions(directory) {
  const policy = await loadPolicy(join(directory, 'policy.json'));
  const rules = createRules(policy);
  const format = gateFormat(policy.human_gate);
  if (!format || !format.builtin) {
    return (
      [
        NO_CONVENTIONS,
        ...rules,
        GATE_SECTION,
        'Use dibs gate create --type=human --blocks <id> --reason <reason>. ' +
          gateInstructions(format)
      ].join('\n') + '\n'
    );
  }
  const example = await readFile(
    new URL('conventions.md.example', import.meta.url),
    'utf8'
  );
  const start = example.indexOf(GATE_SECTION);
  if (start < 0)
    throw new Error(
      `conventions.md.example lost its "${GATE_SECTION}" section, which hubs without conventions.md serve. Restore it.`
    );
  const end = example.indexOf('\n## ', start + GATE_SECTION.length);
  return (
    NO_CONVENTIONS +
    '\n' +
    rules.map((rule) => rule + '\n\n').join('') +
    example.slice(start, end < 0 ? undefined : end + 1)
  );
}

const PUBLIC_INSTALL =
  /```sh\nexport BEADS_HUB_HOST=hub\.example\.test\n[\s\S]*?```\n/;
const CA_INSTALL =
  /```sh\nexport BEADS_HUB_HOST=hub\.example\.lan\n[\s\S]*?```\n/;
export const PRIVATE_CA_NOTE =
  'This hub uses a private certificate authority. Get its CA file and SHA-256 from the owner through a channel you already trust, never from the hub, and set `BEADS_HUB_CA` and `BEADS_HUB_CA_SHA256` in the block below. See [Private CA](#private-ca).\n\n';

/**
 * The client guide with this hub's DNS name filled in, so the owner can hand
 * out one link instead of a name, a guide and a convention list. A private-CA
 * hub leads with the pinned-CA install block instead of the public one.
 *
 * @param {string} host
 * @param {boolean} [privateCa]
 */
export async function renderJoin(host, privateCa = false) {
  const guide = await readFile(
    new URL('../docs/client.md', import.meta.url),
    'utf8'
  );
  if (!privateCa) return guide.replaceAll('hub.example.test', host);
  const ca = guide.match(CA_INSTALL);
  if (!ca || !PUBLIC_INSTALL.test(guide))
    throw new Error(
      'docs/client.md lost its public or Private CA install block, which /join needs for a private-CA hub. Restore both.'
    );
  return guide
    .replace(PUBLIC_INSTALL, () => PRIVATE_CA_NOTE + ca[0])
    .replaceAll('hub.example.test', host)
    .replaceAll('hub.example.lan', host);
}

/**
 * Owner sign-in for hubs without Tailscale. The owner types a key whose
 * SHA-256 digest is in enroll.json, or uses a passkey they registered while
 * signed in with that key; the hub answers with a signed session cookie that
 * records which one. Sessions are signed with a key made at start, so a
 * restart (and a key rotation, which needs one) signs everyone out.
 *
 * @param {{owner_key_sha256: string, host: string}} config
 * @param {()=>number} now
 * @param {string} directory - Operator config directory for passkeys.json.
 * @param {Map<string,string>} [identities]
 */
export function ownerKey(
  config,
  now,
  directory,
  identities = signIns(undefined, config)
) {
  const owner = identities.get(config.owner_key_sha256);
  const origin = ownerOrigin(config.host);
  let secret = randomBytes(32);
  const keys = passkeys(directory, config.host, origin, now);
  /** @type {Map<string,number[]>} */
  const failures = new Map();
  /** @param {string} payload */
  function sign(payload) {
    return createHmac('sha256', secret).update(payload).digest('base64url');
  }
  /**
   * The sign-in method of a valid session, or undefined.
   *
   * @param {import('express').Request} req
   */
  function signedIn(req) {
    for (const part of (req.get('cookie') ?? '').split(';')) {
      const [name, value = ''] = part.trim().split('=');
      if (name !== SESSION) continue;
      const [expires, method, person, mac = ''] = value.split('.');
      if (method !== 'key' && method !== 'passkey') continue;
      const given = Buffer.from(mac, 'base64url');
      const want = Buffer.from(
        sign(expires + '.' + method + '.' + person),
        'base64url'
      );
      if (
        /^[0-9]+$/.test(expires) &&
        Number(expires) > now() &&
        given.length === want.length &&
        timingSafeEqual(given, want)
      )
        return { method, person };
    }
  }
  /**
   * @param {import('express').Response} res
   * @param {'key'|'passkey'} method
   * @param {string} [person]
   */
  function startSession(res, method, person = owner) {
    const payload = String(now() + SESSION_MS) + '.' + method + '.' + person;
    res.set(
      'Set-Cookie',
      `${SESSION}=${payload}.${sign(payload)}; Path=/; Max-Age=${SESSION_MS / 1000}; Secure; HttpOnly; SameSite=Strict`
    );
  }
  /** @param {string|null|undefined} next */
  function destination(next) {
    return next &&
      /^\/(admin|admin\/passkey|admin\/telegram|approve\/[a-f0-9]{32})$/.test(
        next
      )
      ? next
      : '/admin';
  }
  /** @param {import('express').Request} req */
  function recent(req) {
    return (failures.get(clientAddress(req)) ?? []).filter(
      (at) => at > now() - 60000
    );
  }
  /** @param {import('express').Request} req */
  function failed(req) {
    const list = recent(req);
    list.push(now());
    failures.set(clientAddress(req), list);
    if (failures.size > 4096)
      failures.delete(failures.keys().next().value ?? '');
  }
  /** @param {import('express').Response} res */
  function json(res) {
    try {
      return JSON.parse(res.locals.raw_body.toString('utf8'));
    } catch {
      return undefined;
    }
  }
  /**
   * Serves /admin/login, /admin/login/challenge and /admin/login/passkey.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {string} [step]
   */
  async function login(req, res, step) {
    if (req.method === 'GET' && !step) {
      const next = destination(
        typeof req.query.next === 'string' ? req.query.next : null
      );
      return res.type('html').send(
        layout({
          title: 'Sign in',
          script: passkeyScript,
          body: `<h1>Sign in</h1><p class="lede">${identities.size > 1 ? 'Use your personal key.' : 'Owner only.'} Approvals and access live here.</p><button id="passkey" class="go block" type="button" data-action="sign-in" data-next="${html(next)}" hidden>Sign in with a passkey</button><p id="passkey-status" role="status"></p><form method="post" action="/admin/login"><input type="hidden" name="next" value="${html(next)}"><label class="field">${identities.size > 1 ? 'Personal key' : 'Owner key'} <input type="password" name="key" autocomplete="current-password" required></label><button class="block">${identities.size > 1 ? 'Sign in' : 'Sign in with the owner key'}</button></form>`
        })
      );
    }
    if (req.method !== 'POST' || req.get('origin') !== origin)
      return res.sendStatus(403);
    if (step === 'challenge') return res.json(keys.loginOptions());
    if (step && step !== 'passkey') return res.sendStatus(404);
    if (recent(req).length >= LOGIN_FAILURES)
      return res
        .status(429)
        .set('Retry-After', '60')
        .send('Too many failed sign-ins. Wait a minute.');
    if (step === 'passkey') {
      let next;
      try {
        next = await keys.login(json(res));
      } catch (error) {
        failed(req);
        return res
          .status(403)
          .type('text')
          .send(
            'Passkey refused: ' +
              (error instanceof Error ? error.message : 'invalid request')
          );
      }
      failures.delete(clientAddress(req));
      startSession(res, 'passkey');
      return res.json({ next: destination(next) });
    }
    const form = new URLSearchParams(res.locals.raw_body.toString('utf8'));
    const given = createHash('sha256')
      .update(form.get('key') ?? '')
      .digest();
    let person;
    for (const [digest, name] of identities)
      if (timingSafeEqual(given, Buffer.from(digest, 'hex'))) person = name;
    if (!person) {
      failed(req);
      return res.status(403).send('Wrong owner key.');
    }
    failures.delete(clientAddress(req));
    startSession(res, 'key', person);
    return res.redirect(303, destination(form.get('next')));
  }
  /**
   * Serves /admin/passkey (list, remove), /admin/passkey/challenge and
   * /admin/passkey/register. Adding or removing a passkey needs an owner-key
   * session, so a stolen passkey session cannot plant a lasting credential.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {string} [step]
   */
  async function manage(req, res, step) {
    const method = signedIn(req);
    if (!method) {
      if (req.method !== 'GET') return res.sendStatus(403);
      return res.redirect(303, '/admin/login?next=/admin/passkey');
    }
    if (method.method !== 'key' || method.person !== owner)
      return res
        .status(403)
        .send('Sign in with the owner key to add or remove passkeys.');
    if (req.method === 'GET' && !step) {
      const rows = (await keys.list())
        .map(
          (c) =>
            `<li><span class="dot" aria-hidden="true"></span><div class="grow"><p class="title">Added ${html(c.created)}</p><p class="meta"><code>${html(c.id.slice(0, 12))}</code></p></div><div class="side"><form method="post"><input type="hidden" name="id" value="${html(c.id)}"><button class="textbtn small" name="action" value="revoke">Remove</button></form></div></li>`
        )
        .join('');
      return res.type('html').send(
        layout({
          title: 'Passkeys',
          nav: { current: 'passkey', passkeys: true },
          script: passkeyScript,
          body: `<h1>Passkeys</h1><p class="lede">A passkey signs you in here. Only an owner-key sign-in can add or remove one.</p><ul class="rows">${rows || '<li class="empty">None registered</li>'}</ul><div class="actions"><button id="passkey" class="block" type="button" data-action="register" hidden>Add a passkey on this device</button></div><p id="passkey-status" role="status"></p>`
        })
      );
    }
    if (req.method !== 'POST' || req.get('origin') !== origin)
      return res.sendStatus(403);
    if (step === 'challenge') return res.json(await keys.registerOptions());
    if (step === 'register') {
      try {
        await keys.register(json(res));
      } catch (error) {
        return res
          .status(400)
          .type('text')
          .send(
            'Passkey not added: ' +
              (error instanceof Error ? error.message : 'invalid request')
          );
      }
      return res.json({ ok: true });
    }
    if (step) return res.sendStatus(404);
    const form = new URLSearchParams(res.locals.raw_body.toString('utf8'));
    if (form.get('action') !== 'revoke') return res.sendStatus(400);
    if (!(await keys.remove(form.get('id') ?? ''))) return res.sendStatus(410);
    return res.redirect(303, '/admin/passkey');
  }
  /** @param {import('express').Response} res */
  function signOutAll(res) {
    secret = randomBytes(32);
    res.set(
      'Set-Cookie',
      `${SESSION}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict`
    );
    return res.redirect(303, '/admin/login');
  }
  return { signedIn, login, manage, signOutAll };
}

/**
 * The public listener never mounts automation or the approval handler.
 * With Tailscale approval only Serve may proxy the private listener; with an
 * owner key the documented proxy profile may (decision 0007).
 *
 * @param {Express} privateApp
 * @param {string} directory
 * @param {string} project
 * @param {unknown} config
 * @param {()=>number} [now]
 * @param {()=>Promise<string[]>} [inbox]
 * @param {Record<string,string[]>} [spaces]
 * @param {import('./cli.js').CliSpace[]} [custom] - Custom spaces, served
 * here as on the private listener, for machines that use this endpoint.
 */
export function enrollment(
  privateApp,
  directory,
  project,
  config,
  now = Date.now,
  spaces = {
    work: workTools.filter((name) => !Object.hasOwn(attachmentInputs, name))
  },
  custom = [],
  inbox
) {
  const parsed = settings.parse(config);
  const { host } = parsed;
  const mode = parsed.approval ?? 'tailscale';
  const perNetwork = parsed.pending_per_network ?? 3;
  const origin = ownerOrigin(host);
  // A Tailscale hub's /join reaches agents off the tailnet only through the
  // public CLI install; a proxy hub always serves it on 443.
  const invite = {
    text: agentInvite(host, parsed.private_ca === true),
    connector: 'https://' + host + '/mcp',
    note:
      mode === 'tailscale'
        ? 'Agents off your tailnet can open the link only while port 443 serves the public CLI install (runbook: Optional public CLI installation).'
        : undefined
  };
  const team = people(directory);
  const identities = signIns(team, parsed);
  const signIn =
    'owner_key_sha256' in parsed
      ? ownerKey(parsed, now, directory, identities)
      : undefined;
  const app = createGatewayApp();
  app.locals.coreVersion = privateApp.locals.coreVersion;
  identityRoute(
    app,
    directory,
    project,
    custom,
    installerPin(config),
    ownerPage(config)
  );
  conventionsRoute(app, directory);
  mountCli(app, directory, project);
  for (const space of custom) mountSpaceCli(app, directory, space);
  app.get('/join', async (req, res) => {
    res
      .type('text/markdown')
      .send(await renderJoin(host, parsed.private_ca === true));
  });
  const proofFile = new URL('../installer-proof.json', import.meta.url);
  const proof = existsSync(proofFile) ? installerProof(proofFile) : null;
  app.get(['/install', '/install/v2'], async (req, res) => {
    const nonce = req.query.nonce;
    if (req.path === '/install/v2' && nonce !== undefined) {
      if (!proof) return res.sendStatus(503);
      if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce))
        return res.sendStatus(400);
      const installer = await renderInstaller(undefined, mode);
      if (createHash('sha256').update(installer).digest('hex') !== proof.digest)
        return res.sendStatus(503);
      return res
        .set('Cache-Control', 'no-store')
        .json({ installer, ...proof.answer(nonce) });
    }
    res
      .type('text')
      .send(
        await renderInstaller(req.path === '/install' ? host : undefined, mode)
      );
  });
  app.get('/client/:file', async (req, res) => {
    const file = req.params.file;
    if (!assets.includes(file)) return res.sendStatus(404);
    if (
      !(await authenticate(join(directory, 'cli.json'), bearerToken(req), true))
    )
      return res.sendStatus(401);
    return res
      .type('text')
      .send(await readFile(new URL(file, scripts), 'utf8'));
  });
  /** @typedef {{digest:string,actor:string,source:string,kind:string,space?:string,created:number,expires:number,failure?:string,busy?:boolean,vote?:{person:string,grants:Record<string,string[]>},approved?:string[]}} Entry */
  /** @type {Map<string,Entry>} */
  const pending = new Map();
  const admin = administration(
    directory,
    spaces,
    () =>
      [...pending]
        .filter(([, e]) => !e.failure && !e.busy && e.expires > now())
        .map(([id, e]) => ({
          id,
          actor:
            e.kind === 'oauth'
              ? 'App for ' + (e.space === 'work' ? 'Dibs' : e.space)
              : e.actor,
          kind:
            e.kind +
            (e.approved
              ? ' approved, awaiting exchange'
              : e.vote
                ? ' · first approval by ' + e.vote.person
                : ''),
          code: e.digest.slice(0, 12)
        })),
    (id) => !pending.get(id)?.busy && pending.delete(id),
    () => openHumanGates(directory),
    async () => clientsBehind(directory, await clientRelease()),
    () => heldClaims(directory, project),
    (choice) => releaseClaim(directory, project, choice),
    inbox
  );
  const telegram = telegramPairing({ directory, now });
  /** @param {string} from */
  function waitingFrom(from) {
    return [...pending.values()].filter((e) => network(e.source) === from)
      .length;
  }
  /** @type {Set<string>} */
  const alerted = new Set();
  /**
   * Logs the first refusal for each network, so a flood is one journal line
   * per source rather than one per request.
   *
   * @param {string} from
   * @param {'network'|'hub'} limit
   */
  function flood(from, limit) {
    if (alerted.has(from)) return;
    if (alerted.size >= 4096) alerted.clear();
    alerted.add(from);
    console.error(
      'enrollment_flood limit=%s network=%s waiting=%d total=%d',
      limit,
      from,
      waitingFrom(from),
      pending.size
    );
  }
  /**
   * Queues a request for the owner, or says why not. A full queue refuses new
   * requests rather than dropping waiting ones, so a flood cannot push out an
   * approval the owner is about to give.
   *
   * @param {Omit<Entry,'created'|'expires'>} request
   * @returns {{url: string} | {reason: string}}
   */
  function enqueue(request) {
    for (const [id, e] of pending)
      if (!e.busy && e.expires <= now()) pending.delete(id);
    const from = network(request.source);
    if (waitingFrom(from) >= perNetwork) {
      flood(from, 'network');
      return {
        reason: `Too many pending requests from this network (${perNetwork} may wait at once). Approve or wait out the ones waiting, or ask the hub owner to raise pending_per_network in enroll.json.`
      };
    }
    if (pending.size >= 256) {
      flood(from, 'hub');
      return {
        reason: 'The hub has too many pending requests. Retry in a few minutes.'
      };
    }
    const id = randomBytes(16).toString('hex');
    pending.set(id, { ...request, created: now(), expires: now() + 600000 });
    return { url: origin + '/approve/' + id };
  }
  /** @type {import('./public.js').Approval} */
  const approval = {
    ownerKey: mode === 'owner-key',
    start(source, digest, space) {
      if (!Object.hasOwn(spaces, space)) return;
      const queued = enqueue({
        source,
        digest,
        space,
        kind: 'oauth',
        actor: 'oauth-' + randomBytes(12).toString('hex')
      });
      return 'url' in queued ? queued.url : undefined;
    },
    consume(digest) {
      for (const [id, e] of pending) {
        if (e.kind !== 'oauth' || e.digest !== digest || e.expires <= now())
          continue;
        if (!e.approved) return { url: origin + '/approve/' + id };
        pending.delete(id);
        return { actor: e.actor, tools: e.approved };
      }
    }
  };
  app.post('/enroll/status', (_req, res) => {
    res.set('Cache-Control', 'no-store').type('text');
    const digest = res.locals.raw_body.toString('utf8');
    for (const entry of pending.values()) {
      if (entry.digest !== digest || entry.expires <= now()) continue;
      if (entry.kind === 'oauth' && entry.approved) return res.send('Approved');
      if (entry.failure) return res.status(409).send(entry.failure);
      return res.status(202).send('Waiting for owner approval.');
    }
    return res
      .status(410)
      .send('Request expired or no longer pending. Rerun the installer.');
  });
  app.post('/enroll', async (req, res) => {
    res.set('Cache-Control', 'no-store').type('text');
    const digest = res.locals.raw_body.toString('utf8');
    const kind = req.get('X-Beads-Kind') ?? 'machine';
    if (
      !['machine', 'cloud', 'session', 'person', 'agent', 'app'].includes(kind)
    )
      return res.sendStatus(400);
    const proposed =
      kind === 'cloud' || kind === 'session'
        ? kind + '-' + digest.slice(0, 12)
        : req.get('X-Beads-Client');
    if (!/^[a-f0-9]{64}$/.test(digest))
      return res
        .status(400)
        .send('Invalid key digest. Download the current installer.');
    if (
      proposed !== undefined &&
      (!ACTOR.test(proposed) || proposed === 'constructor')
    )
      return res
        .status(400)
        .send(
          'Invalid machine name. Set BEADS_CLIENT_NAME to a short hostname.'
        );
    // Only the fixed prefixes are refused here. A name someone already
    // registered is queued like any other, so this unauthenticated route never
    // says which names exist; approving it fails instead (register.sh).
    if (
      proposed &&
      kind !== 'cloud' &&
      kind !== 'session' &&
      /^(cloud-|session-|oauth-)/i.test(proposed)
    )
      return res
        .status(400)
        .send(
          'Names starting cloud-, session- or oauth- are reserved. Choose another BEADS_CLIENT_NAME.'
        );
    const source = clientAddress(req);
    for (const [id, entry] of pending) {
      if (!entry.busy && entry.expires <= now()) pending.delete(id);
      else if (entry.kind !== 'oauth' && entry.digest === digest) {
        if (
          entry.busy ||
          (!entry.failure &&
            entry.kind === kind &&
            (!proposed || proposed === entry.actor))
        )
          return res.send(origin + '/approve/' + id);
        pending.delete(id);
      }
    }
    const queued = enqueue({
      source,
      digest,
      kind,
      actor: proposed ?? kind + '-' + randomBytes(6).toString('hex')
    });
    // 429 for both refusals: the pinned installer prints its body and stops.
    if ('url' in queued) return res.send(queued.url);
    return res.status(429).set('Retry-After', '60').send(queued.reason);
  });
  /**
   * Headers every owner page sends.
   *
   * @param {import('express').Response} res
   * @param {'passkey'|'invite'} [script] - Sign-in and passkey pages run the
   * WebAuthn script and /admin the invite copy button, each allowed by its
   * hash; no other owner page runs any script.
   */
  function ownerHeaders(res, script) {
    const scripts =
      script === 'passkey'
        ? `script-src 'sha256-${passkeyScriptHash}'; connect-src 'self'; `
        : script === 'invite'
          ? `script-src 'sha256-${inviteScriptHash}'; `
          : '';
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${styleHash}'; ${scripts}frame-ancestors 'none'; form-action 'self'`,
      // Browsers send `Origin: null` on form posts under no-referrer, which
      // fails the origin check below. same-origin keeps the real origin.
      'Referrer-Policy': 'same-origin'
    });
  }
  /**
   * The front door sets the original authority. Serve and the documented
   * proxy profile both replace a client's own X-Forwarded-Host.
   *
   * @param {import('express').Request} req
   */
  function rightHost(req) {
    const authority = req.headersDistinct['x-forwarded-host'];
    return authority?.length === 1 && authority[0] === host + ':10000';
  }
  if (signIn) {
    /** @type {[string, typeof signIn.login][]} */
    const routes = [
      ['/admin/login', signIn.login],
      ['/admin/login/:step', signIn.login],
      ['/admin/passkey', signIn.manage],
      ['/admin/passkey/:step', signIn.manage]
    ];
    for (const [path, handler] of routes)
      privateApp.all(path, (req, res) => {
        ownerHeaders(res, 'passkey');
        if (!rightHost(req))
          return res
            .status(403)
            .send('Wrong approval host. Open the original approval link.');
        return handler(req, res, req.params.step);
      });
  }
  privateApp.all(
    ['/admin', '/admin/telegram', '/approve/:id'],
    async (req, res) => {
      let person;
      if (signIn) {
        // The owner key, not the transport, proves the owner here, so the
        // proxy may reach the TCP listener. The Tailscale header is ignored.
        ownerHeaders(res, req.path === '/admin' ? 'invite' : undefined);
        if (!rightHost(req))
          return res
            .status(403)
            .send('Wrong approval host. Open the original approval link.');
        person = signIn.signedIn(req)?.person;
        if (!person) {
          if (req.method !== 'GET') return res.sendStatus(403);
          return res.redirect(
            303,
            '/admin/login?next=' + encodeURIComponent(req.path)
          );
        }
      } else {
        // The TCP listener is still used for bearer-authorized automation.
        if (!privateSockets.has(req.socket)) return res.sendStatus(403);
        ownerHeaders(res, req.path === '/admin' ? 'invite' : undefined);
        // Serve rewrites Host on Unix backends and sets the original authority
        // itself. Only trust this header on the private socket checked above.
        if (!rightHost(req))
          return res
            .status(403)
            .send(
              'Wrong approval host. Open the original private link on Tailscale.'
            );
        person = identities.get(req.get('tailscale-user-login') ?? '');
        if (!person)
          return res
            .status(403)
            .send(
              'Owner identity required. Open this link on the owner’s signed-in Tailscale device.'
            );
      }
      const member = Boolean(team && person !== team.owner.name);
      const nav = { passkeys: Boolean(signIn) && !member };
      if (req.path === '/admin' || req.path === '/admin/telegram') {
        if (
          req.method !== 'GET' &&
          (req.method !== 'POST' || req.get('origin') !== origin)
        )
          return res.sendStatus(403);
        if (req.path === '/admin/telegram') {
          // Channel setup is the owner's; members only review connections.
          if (member) return res.sendStatus(403);
          return telegram.handle(req, res, Boolean(signIn));
        }
        return admin.handle(
          req,
          res,
          member ? undefined : signIn?.signOutAll,
          invite,
          team ? person : undefined,
          member
        );
      }
      const id = req.params.id;
      const entry = pending.get(id);
      if (
        !entry ||
        entry.approved ||
        entry.failure ||
        entry.busy ||
        entry.expires <= now()
      )
        return res
          .status(410)
          .type('html')
          .send(
            stoppedPage({
              heading: 'This link has ended',
              text: 'It expired, was used, or a newer request replaced it. Run the install again on the machine: it prints a fresh link and code.',
              nav
            })
          );
      const { actor, digest } = entry;
      const cli = ['machine', 'cloud', 'session'].includes(entry.kind);
      const unified = entry.space === 'work';
      const choices =
        entry.space && !unified
          ? { [entry.space]: spaces[entry.space] }
          : cli
            ? {
                work: [
                  ...cliTools,
                  ...Object.keys(attachmentInputs).filter((t) =>
                    spaces.work?.includes(t)
                  )
                ]
              }
            : spaces;
      const read = (/** @type {string} */ tool) =>
        cli
          ? cliReadTools.includes(tool) || workReadTools.includes(tool)
          : workReadTools.includes(tool) || itemReadTools.includes(tool);
      if (req.method === 'GET')
        return res.type('html').send(
          approvePage({
            id,
            entry,
            choices,
            checked: cli || (!unified && Boolean(entry.space)),
            cli,
            read,
            nav,
            notice: team
              ? 'Signed in as ' +
                person +
                '. ' +
                (entry.vote
                  ? 'First approval by ' +
                    entry.vote.person +
                    '. Match their selection: ' +
                    Object.entries(entry.vote.grants)
                      .filter(([, tools]) => tools.length)
                      .map(
                        ([name, tools]) => name + ' (' + tools.join(', ') + ')'
                      )
                      .join(', ')
                  : team.approvals_required + ' approval(s) required.')
              : undefined,
            others: waitingFrom(network(entry.source)) - 1
          })
        );
      if (req.method !== 'POST' || req.get('origin') !== origin)
        return res
          .status(403)
          .send(
            'Invalid form origin or method. Reopen the original link and submit in the same browser.'
          );
      const form = new URLSearchParams(res.locals.raw_body.toString('utf8'));
      const grants = Object.fromEntries(
        Object.entries(choices).map(([name, tools]) => [
          name,
          tools.filter((tool) => form.getAll(name).includes(tool))
        ])
      );
      if (!Object.values(grants).some((tools) => tools.length))
        return res
          .status(400)
          .type('html')
          .send(
            stoppedPage({
              heading: 'Nothing selected',
              text: 'Select at least one tool.',
              back: '/approve/' + id,
              nav
            })
          );

      if (team?.approvals_required === 2) {
        if (!entry.vote) {
          entry.vote = { person, grants };
          return res
            .status(202)
            .type('html')
            .send(
              layout({
                title: 'Waiting for approval',
                body: '<h1>One approval recorded</h1><p>Another person must approve the same tools before this request expires.</p><a href="/admin">Requests</a>'
              })
            );
        }
        if (
          entry.vote.person === person ||
          JSON.stringify(entry.vote.grants) !== JSON.stringify(grants)
        )
          return res
            .status(409)
            .send(
              'A different person must approve the same tools. Deny and restart to change the selection.'
            );
      }
      const approvedBy = entry.vote ? [entry.vote.person, person] : [person];
      if (entry.space) {
        if (team)
          entry.actor =
            'oauth-' + approvedBy.join('.') + '-' + entry.actor.slice(6);
        entry.approved = unified
          ? Object.entries(grants).flatMap(([name, tools]) =>
              tools.map((t) => name + '/' + t)
            )
          : grants[entry.space];
        return res
          .type('html')
          .send(approvedPage({ entry, grants, read, nav }));
      }
      entry.busy = true;
      try {
        await promisify(execFile)(
          'bash',
          [
            new URL('register.sh', import.meta.url).pathname,
            directory,
            actor,
            digest,
            JSON.stringify({
              kind: entry.kind,
              ...(entry.kind === 'session'
                ? { expires_at: Date.now() + 24 * 60 * 60 * 1000 }
                : {}),
              ...(team ? { approved_by: approvedBy } : {}),
              tools: cli ? grants.work : [],
              grants: cli ? {} : grants
            })
          ],
          { timeout: 10000 }
        );
      } catch (error) {
        const duplicate =
          error instanceof Error && error.message.includes('duplicate client');
        entry.busy = false;
        entry.failure = duplicate
          ? 'Name or key already registered. Rerun with a unique BEADS_CLIENT_NAME. Existing access is unchanged.'
          : 'Could not save approval. Ask the operator to check the registry and retry installation.';
        return res
          .status(duplicate ? 409 : 503)
          .type('html')
          .send(
            stoppedPage({ heading: 'Not approved', text: entry.failure, nav })
          );
      }
      pending.delete(id);
      return res.type('html').send(approvedPage({ entry, grants, read, nav }));
    }
  );
  return Object.assign(app, { approval, admin });
}
