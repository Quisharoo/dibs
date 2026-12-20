import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createAutomationApp, mountTasks } from './automation.js';
import { mountCli, mountSpaceCli } from './cli.js';
import {
  conventionsRoute,
  enrollment,
  identityRoute,
  installerPin,
  listenPrivate,
  ownerPage
} from './enroll.js';
import { LOOPBACK, createGatewayServer } from './http.js';
import { mountItems, usesItems } from './items.js';
import { PORTS } from './ports.js';
import { inbox, startReminders } from './reminders.js';
import { loadSpaces } from './spaces.js';

async function main() {
  const [mode] = process.argv.slice(2);
  if (!['automation', 'public'].includes(mode) || process.argv.length !== 3) {
    throw new Error('Usage: hub.js public|automation');
  }
  const directory = process.env.BEADS_CONFIG_DIR;
  if (!directory) {
    throw new Error('BEADS_CONFIG_DIR is required');
  }
  const state = join(homedir(), '.local/state/beads-hub');
  const { spaces, project_id } = await loadSpaces(
    state,
    directory,
    mode === 'automation' || process.env.BEADS_PUBLIC_HOUSEHOLD === '1',
    mode === 'automation'
  );
  const gateway = spaces[0].gateway;
  const custom = spaces.filter((s) => s.name !== 'work');
  if (mode === 'automation') {
    const itemSpaces = spaces.filter((s) => usesItems(s.tools));
    const push = { directory, stateDir: join(state, 'channels') };
    for (const board of itemSpaces) void startReminders(board, push);
    const app = createAutomationApp(
      gateway,
      join(directory, 'automation.json'),
      undefined,
      spaces
    );
    for (const space of itemSpaces)
      if (space.legacyRegistry)
        mountItems(app, space.gateway, space.legacyRegistry, space.name);
    const taskSpaces = custom.filter((s) => !usesItems(s.tools));
    for (const space of taskSpaces)
      mountTasks(app, join(directory, 'automation.json'), space);
    mountCli(app, directory, project_id);
    // Machines reach the hub on the private listener or the installer's
    // public one; both serve the same work and space routes.
    const cliSpaces = taskSpaces.map((space) => ({
      name: space.name,
      project: space.project_id,
      core: 'http://127.0.0.1:' + space.port,
      token: space.token,
      tools: space.tools
    }));
    for (const space of cliSpaces) mountSpaceCli(app, directory, space);
    const binary = join(homedir(), 'services/beads-hub/current/core/bd');
    app.locals.coreVersion = execFileSync(binary, ['--version'], {
      encoding: 'utf8'
    })
      .trim()
      .split(/\s+/)[2];
    const config = await readFile(join(directory, 'enroll.json'), 'utf8').catch(
      (error) => {
        if (error.code !== 'ENOENT') throw error;
      }
    );
    // Pin the installer the enrollment listener serves, for self-update.
    identityRoute(
      app,
      directory,
      project_id,
      cliSpaces,
      config === undefined ? undefined : installerPin(JSON.parse(config)),
      config === undefined ? undefined : ownerPage(JSON.parse(config))
    );
    conventionsRoute(app, directory, join(directory, 'automation.json'));
    // Funnel (or the proxy profile) fronts 18135 and 18132. Only the proxy
    // profile, which needs owner-key approval, fronts 18133 too: on a
    // Tailscale hub the tailnet reaches it, and machines are told apart by
    // their token instead.
    let fronted = false;
    if (config !== undefined) {
      const settings = JSON.parse(config);
      fronted = settings.approval === 'owner-key';
      const listener = enrollment(
        app,
        directory,
        project_id,
        settings,
        Date.now,
        Object.fromEntries(spaces.map((s) => [s.name, s.tools])),
        cliSpaces,
        () => inbox(itemSpaces)
      );
      if (settings.redirect_uris) {
        const { createPublicApp } = await import('./public.js');
        const { grants } = await createPublicApp(gateway, {
          app: listener,
          custom,
          approval: listener.approval,
          origin: 'https://' + settings.host,
          secret: (
            await readFile(join(directory, 'oauth-signing-key'), 'utf8')
          ).trim(),
          redirect_uris: z.array(z.string()).parse(settings.redirect_uris),
          labels: {},
          database_path: join(state, 'oauth/join.sqlite')
        });
        listener.admin.attach(grants);
      }
      await once(
        createGatewayServer(listener, undefined, { fronted: true }).listen(
          PORTS.enrollment,
          LOOPBACK
        ),
        'listening'
      );
    }
    const socket = await listenPrivate(app, directory);
    if (!socket.listening) await once(socket, 'listening');
    await once(
      createGatewayServer(app, undefined, { fronted }).listen(
        PORTS.gateway,
        LOOPBACK
      ),
      'listening'
    );
    if (process.env.NOTIFY_SOCKET) execFileSync('systemd-notify', ['--ready']);
    return;
  }

  const { createPublicApp } = await import('./public.js');
  const { app, close } = await createPublicApp(gateway, {
    custom,
    origin: process.env.BEADS_PUBLIC_URL ?? '',
    secret: (
      await readFile(join(directory, 'oauth-signing-key'), 'utf8')
    ).trim(),
    github_client_id: process.env.BEADS_GITHUB_CLIENT_ID ?? '',
    github_client_secret: (
      await readFile(join(directory, 'github-client-secret'), 'utf8')
    ).trim(),
    owner_id: Number(process.env.BEADS_GITHUB_OWNER_ID),
    redirect_uris: z
      .array(z.string())
      .parse(JSON.parse(process.env.BEADS_OAUTH_REDIRECT_URIS ?? '[]')),
    labels: z
      .record(z.string(), z.string())
      .parse(JSON.parse(process.env.BEADS_OAUTH_CLIENT_LABELS ?? '{}')),
    database_path: join(state, 'oauth/oauth.sqlite')
  });
  const server = createGatewayServer(app, undefined, {
    fronted: true
  }).listen(PORTS.public, LOOPBACK);
  server.once('close', close);
}

if (
  process.argv[1] &&
  (await realpath(process.argv[1])) === fileURLToPath(import.meta.url)
) {
  try {
    await main();
  } catch {
    console.error(
      'Dibs startup failed. Check the release, project metadata, and listener configuration.'
    );
    process.exit(1);
  }
}
