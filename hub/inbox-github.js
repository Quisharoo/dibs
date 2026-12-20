// The GitHub App assigns one private issue per gate to the named approvers.
import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { renderGate } from './human-gate.js';
import { inboxApprovers } from './inbox-approvers.js';

const api = 'https://api.github.com';

/**
 * Read the inbox configuration, or null when the inbox is not set up.
 *
 * @param {string} directory
 */
export async function inboxConfig(directory) {
  const files = await Promise.all(
    ['inbox-app.env', 'inbox-app.pem'].map((name) =>
      readFile(join(directory, name), 'utf8')
    )
  ).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!files) return null;
  const [env, key] = files;
  const values = Object.fromEntries(
    env
      .split('\n')
      .map((line) => line.match(/^([A-Z_]+)=(.*)$/))
      .filter((match) => match !== null)
      .map((match) => [match[1], match[2].trim()])
  );
  const parsed = z
    .object({
      INBOX_APP_ID: z.string().regex(/^\d+$/),
      INBOX_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/)
    })
    .parse(values);
  const [owner, repo] = parsed.INBOX_REPO.split('/');
  return {
    appId: parsed.INBOX_APP_ID,
    owner,
    repo,
    approvers: inboxApprovers(
      values.INBOX_ASSIGNEE || owner,
      values.INBOX_APPROVERS
    ),
    key
  };
}

/** @param {string|Buffer} value */
const b64 = (value) => Buffer.from(value).toString('base64url');

/**
 * @param {typeof fetch} send
 * @param {string} method
 * @param {string} path
 * @param {Record<string,string>} auth
 * @param {unknown} [body]
 */
async function github(send, method, path, auth, body) {
  const result = await send(api + path, {
    method,
    headers: {
      ...auth,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'beads-hub-inbox'
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(10000)
  });
  if (!result.ok)
    throw new Error(`GitHub refused ${method} ${path}: ${result.status}`);
  return result.json();
}

/**
 * @param {NonNullable<Awaited<ReturnType<typeof inboxConfig>>>} config
 * @param {typeof fetch} send
 */
async function token(config, send) {
  const now = Math.floor(Date.now() / 1000);
  const body =
    b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) +
    '.' +
    b64(JSON.stringify({ iat: now - 60, exp: now + 540, iss: config.appId }));
  const jwt =
    body + '.' + b64(createSign('RSA-SHA256').update(body).sign(config.key));
  const app = { Authorization: 'Bearer ' + jwt };
  const installation = z
    .object({ id: z.number() })
    .parse(
      await github(
        send,
        'GET',
        `/repos/${config.owner}/${config.repo}/installation`,
        app
      )
    );
  // Scoped to the inbox and issues, whatever the installation allows.
  const minted = z.object({ token: z.string() }).parse(
    await github(
      send,
      'POST',
      `/app/installations/${installation.id}/access_tokens`,
      app,
      {
        repositories: [config.repo],
        permissions: { issues: 'write' }
      }
    )
  );
  return { Authorization: 'Bearer ' + minted.token };
}

/**
 * @param {NonNullable<Awaited<ReturnType<typeof inboxConfig>>>} config
 * @param {typeof fetch} [send]
 * @returns {import('./inbox.js').DecisionChannel}
 */
export function githubChannel(config, send = fetch) {
  const path = `/repos/${config.owner}/${config.repo}/issues`;
  /** @type {Promise<Record<string,string>>|undefined} */
  let auth;
  // Mint one installation token per run, and only when there is work.
  /** @param {string} method - @param {string} suffix @param {unknown} [body] */
  const call = async (method, suffix, body) =>
    github(
      send,
      method,
      path + suffix,
      await (auth ??= token(config, send)),
      body
    );
  return {
    name: 'github',
    approvers: config.approvers,
    async open(id, ask, legacy, prompt = '') {
      const { title, body } = ask
        ? renderGate(id, ask)
        : {
            title: legacy.split('\n')[0].slice(0, 120),
            body:
              legacy +
              `\n\n---\nClose this issue with no comment to accept the recommendation. ` +
              `To answer differently, comment first, then close. Beads gate: \`${id}\`.`
          };
      const created = await call('POST', '', {
        title,
        body: prompt + body,
        assignees: config.approvers.assignees
      });
      const issue = z.object({ number: z.number() }).parse(created);
      return String(issue.number);
    },
    async read(ref) {
      const issue = z
        .object({
          state: z.string(),
          state_reason: z.string().nullish(),
          closed_at: z.string().nullish(),
          closed_by: z.object({ login: z.string() }).nullish()
        })
        .parse(await call('GET', '/' + ref));
      const link = `https://github.com/${config.owner}/${config.repo}/issues/${ref}`;
      if (issue.state !== 'closed') return { closed: false, link };
      const comments = z
        .array(
          z.object({ body: z.string(), user: z.object({ login: z.string() }) })
        )
        .parse(await call('GET', `/${ref}/comments?per_page=100`));
      return {
        closed: true,
        by: issue.closed_by?.login,
        declined: issue.state_reason === 'not_planned',
        at: issue.closed_at ?? new Date().toISOString(),
        link,
        replies: comments.map((c) => ({
          sender: c.user.login,
          text: c.body.trim()
        }))
      };
    },
    async reopen(ref) {
      await call('PATCH', '/' + ref, { state: 'open' });
    },
    async retire(ref) {
      const issue = z
        .object({ state: z.string() })
        .parse(await call('GET', '/' + ref));
      if (issue.state === 'open')
        await call('PATCH', '/' + ref, {
          state: 'closed',
          state_reason: 'completed'
        });
    }
  };
}
