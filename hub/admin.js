import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { hours } from './flow.js';
import { count, html, layout, when } from './page.js';
import { ACTOR } from './tools.js';

/**
 * What the owner pastes to a new agent. It names only this hub's public join
 * link and the steps the guide there runs, so it carries no key, token or
 * approval: the agent makes its own key and the owner still matches its code.
 *
 * @param {string} host
 * @param {boolean} [privateCa]
 */
export function agentInvite(host, privateCa = false) {
  const link = 'https://' + host + '/join';
  return [
    'Join my Dibs task list.',
    ...(privateCa
      ? [
          'This hub uses a private certificate authority. I will send you its CA file and SHA-256 separately; fetch the link with `curl --cacert <CA file>`.'
        ]
      : []),
    `1. Open ${link} and run its first install block. You need no key or token from me.`,
    '2. It stops with a `status=pending` line. Send me that line, then wait while I match the code and approve.',
    `3. Run the same block again, then run \`dibs ready --limit 1\` and tell me the task it lists.`,
    `If a download is blocked, ask me to allow ${host}, github.com and release-assets.githubusercontent.com in your network settings.`
  ].join('\n');
}
/**
 * Copies the invite. Served inline on /admin and allowed by its CSP hash; it
 * makes no requests. Without it the invite is still selectable text.
 */
export const inviteScript = `function copy(id,done){
  const button=document.getElementById(id+'-copy');
  if(!button)return;
  const text=document.getElementById(id);
  const statusLine=document.getElementById(id+'-status');
  button.addEventListener('click',async()=>{
    try{await navigator.clipboard.writeText(text.textContent);statusLine.textContent=done;}
    catch{getSelection().selectAllChildren(text);statusLine.textContent='Copying was blocked. The text is selected. Copy it by hand.';}
  });
}
copy('invite','Copied. Paste it to the agent.');
copy('connector','Copied. Paste it in the app’s MCP settings.');`;
export const inviteScriptHash = createHash('sha256')
  .update(inviteScript)
  .digest('base64');

/** @typedef {{actor:string,label?:string,approvedBy?:string[],grants:Record<string,string[]>,kind:string,version:string}} Access */
/** @typedef {{list:()=>Access[],revoke:(actor:string)=>boolean}} OAuthAdmin */
/** @param {string} path */
async function optional(path) {
  return readFile(path, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}
const registry = z.record(
  z.string().regex(ACTOR),
  z.object({
    kind: z.string().optional(),
    expires_at: z.number().optional(),
    approved_by: z.array(z.string()).optional(),
    tools: z.array(z.string()),
    grants: z.record(z.string(), z.array(z.string())).optional()
  })
);
/**
 * @param {string} directory
 * @param {()=>Promise<string[]>} [inbox]
 * @param {Record<string,string[]>} spaces
 * @param {()=>{id:string,actor:string,kind:string,code:string}[]} pending
 * @param {(id:string)=>boolean} deny
 * @param {()=>Promise<{id:string,description?:string}[]>} gates - Open human gates.
 * @param {()=>Promise<{actor:string,seen?:string}[]>} [behind] - Machines on another client.
 * @param {()=>Promise<import('./claims.js').Claim[]>} [claimed] - Held claims, stalest first.
 * @param {(choice:{id:string,holder:string,updated:string,reason?:string})=>Promise<'released'|'moved'|'missing'>} [release]
 * Releases one claim if its holder and last write are unchanged (claims.js releaseClaim).
 */
export function administration(
  directory,
  spaces,
  pending,
  deny,
  gates,
  behind = async () => [],
  claimed = async () => [],
  release = async () => 'missing',
  inbox = async () => [],
  flow = async () => /** @type {import('./flow.js').Flow[]} */ ([])
) {
  /** @type {OAuthAdmin|undefined} */
  let oauth;
  const files = ['cli', 'automation'];
  /** @returns {Promise<Access[]>} */
  async function access() {
    const rows = oauth?.list() ?? [];
    for (const kind of files) {
      const data = await optional(join(directory, kind + '.json'));
      if (data === undefined) continue;
      const version = createHash('sha256').update(data).digest('hex');
      for (const [actor, rule] of Object.entries(
        registry.parse(JSON.parse(data))
      )) {
        if (rule.kind === 'session' && (rule.expires_at ?? 0) <= Date.now())
          continue;
        const grants =
          kind === 'cli' && !rule.tools.length
            ? (rule.grants ?? {})
            : {
                [kind === 'cli' ? 'work CLI' : 'work']: rule.tools
              };
        rows.push({
          kind,
          label: rule.kind,
          approvedBy: rule.approved_by,
          actor,
          grants,
          version
        });
      }
    }
    return rows;
  }
  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {(res:import('express').Response)=>void} [signOutAll] - Owner-key hubs only.
   * @param {{text:string,note?:string,connector?:string}} [invite] - The agent invite, from
   * agentInvite. The page then needs inviteScriptHash in its CSP.
   * @param {string} [person]
   * @param {boolean} [member] - May only review pending connections.
   */
  async function handle(req, res, signOutAll, invite, person, member = false) {
    const passkeys = Boolean(signOutAll);
    if (req.method === 'POST') {
      const form = new URLSearchParams(res.locals.raw_body.toString('utf8'));
      const action = form.get('action');
      if (member && action !== 'deny') return res.sendStatus(403);
      if (action === 'sign-out-all' && signOutAll) return signOutAll(res);
      if (action === 'deny') {
        if (!deny(form.get('id') ?? '')) return res.sendStatus(410);
      } else if (action === 'release' && form.get('confirm') === 'yes') {
        const outcome = await release({
          id: form.get('id') ?? '',
          holder: form.get('holder') ?? '',
          updated: form.get('updated') ?? '',
          reason: form.get('reason') ?? ''
        });
        if (outcome === 'moved')
          return res
            .status(409)
            .send(
              'That claim changed since the page loaded. Nothing was released. Go back and refresh.'
            );
        if (outcome === 'missing') return res.sendStatus(410);
      } else if (action === 'revoke' && form.get('confirm') === 'yes') {
        const row = (await access()).find(
          (r) =>
            r.kind === form.get('kind') &&
            r.actor === form.get('actor') &&
            r.version === form.get('version')
        );
        if (!row) return res.sendStatus(409);
        if (row.kind === 'oauth') {
          if (!oauth?.revoke(row.actor)) return res.sendStatus(409);
        } else if (files.includes(row.kind)) {
          await promisify(execFile)(
            'bash',
            [
              new URL('revoke.sh', import.meta.url).pathname,
              directory,
              row.kind,
              row.actor,
              row.version
            ],
            { timeout: 10000 }
          );
        } else return res.sendStatus(400);
      } else return res.sendStatus(400);
      return res.redirect(303, '/admin');
    }
    const empty = (/** @type {string} */ text) =>
      `<li class="empty">${text}</li>`;
    const waiting = pending();
    const requests = waiting
      .map(
        (e) =>
          `<li><span class="dot${e.kind.includes(' ') ? '' : ' wait'}" aria-hidden="true"></span><div class="grow"><a class="title" href="/approve/${html(e.id)}">${html(e.actor)}</a><p class="meta">${html(e.kind)} · code <code>${html(e.code)}</code></p></div><div class="side"><a class="btn go small" href="/approve/${html(e.id)}">Review</a><form method="post"><input type="hidden" name="id" value="${html(e.id)}"><button class="textbtn small" name="action" value="deny">Deny</button></form></div></li>`
      )
      .join('');
    const header = `<h1>Requests</h1>${person ? '<p>Signed in as ' + html(person) + '</p>' : ''}<h2>Waiting to connect <span class="pill gray">${waiting.length}</span></h2><p class="meta">Check the code on the requesting device before you approve.</p><ul class="rows">${requests || empty('None pending')}</ul><p><a class="back" href="/admin">Refresh</a></p>`;
    if (member)
      return res.type('html').send(layout({ title: 'Requests', body: header }));
    const gateRows = await gates().then(
      (list) =>
        list
          .map(
            (g) =>
              `<li><span class="dot wait" aria-hidden="true"></span><div class="grow"><p class="title">${html(g.id)}</p><p class="ask">${html(g.description ?? '')}</p><p class="meta">${person ? 'Answer through your configured decision channel.' : 'Answer any agent, or run <code>dibs gate resolve ' + html(g.id) + '</code>'}</p></div></li>`
          )
          .join('') || empty('Nothing waiting'),
      () => empty('Could not read gates. Run <code>dibs gate list</code>.')
    );
    const ago = (/** @type {string|undefined} */ when) => {
      const ms = Date.now() - Date.parse(when ?? '');
      if (!Number.isFinite(ms)) return 'unknown';
      const hours = Math.floor(ms / 3600000);
      if (hours >= 48) return Math.floor(hours / 24) + ' days ago';
      if (hours >= 1) return hours + (hours === 1 ? ' hour ago' : ' hours ago');
      return Math.max(0, Math.floor(ms / 60000)) + ' min ago';
    };
    const claimRows = await claimed().then(
      (list) =>
        list
          .map(
            (c) =>
              `<details class="row"><summary><span class="t"><span class="dot wait" aria-hidden="true"></span>${html(c.id)}</span><span class="s">${html(c.holder)} · claimed ${html(ago(c.started))}</span><span class="more" aria-hidden="true">•••</span></summary><div class="body"><p class="meta">${html(c.title)}</p><p class="meta">Status ${html(c.status)} · lease ${c.heartbeat ? 'renewed ' + html(ago(c.heartbeat)) : 'none'} · last change ${html(ago(c.updated))}</p>${c.dispatched ? '<p class="meta">Dispatched work goes straight back to the queue and may be picked up again at once.</p>' : ''}${c.pr ? `<p class="meta">Names PR ${html(c.pr)}, which can still merge itself after a release.</p>` : ''}<form method="post"><input type="hidden" name="id" value="${html(c.id)}"><input type="hidden" name="holder" value="${html(c.holder)}"><input type="hidden" name="updated" value="${html(c.updated ?? '')}"><label class="field">Why (saved in the notes) <input name="reason" maxlength="500" placeholder="abandoned"></label><label class="confirm"><input type="checkbox" required name="confirm" value="yes">Release ${html(c.holder)}'s claim on ${html(c.id)}</label><button class="textbtn small" name="action" value="release">Release claim</button></form></div></details>`
          )
          .join('') || '<p class="meta">Nothing claimed</p>',
      () =>
        '<p class="meta">Could not read claims. Run <code>bdh list --status in_progress</code>.</p>'
    );
    const flowRows = await flow().then(
      (list) =>
        list
          .slice(0, 12)
          .map(
            (f) =>
              `<li><div class="grow"><p class="title">${html(f.group)} <span class="pill gray">${f.done} done</span></p><p class="meta">wait ${hours(f.wait.median)} · work ${hours(f.work.median)} · total ${hours(f.total.median)}, slowest tenth ${hours(f.total.p90)}</p></div></li>`
          )
          .join('') || empty('Nothing closed this week'),
      () => empty('Could not read closed work.')
    );
    const lagging = await behind().then(
      (list) =>
        list
          .map(
            (m) =>
              `<li><span class="dot idle" aria-hidden="true"></span><div class="grow"><p class="title">${html(m.actor)}</p><p class="meta">${m.seen ? 'last reported ' + (Number.isNaN(Date.parse(m.seen)) ? html(m.seen) : when(Date.parse(m.seen))) : 'not reported yet'}</p></div></li>`
          )
          .join('') || empty('All machines current'),
      () => empty('Could not read client versions.')
    );
    const boards = Object.entries(spaces)
      .map(
        ([name, tools]) =>
          `<li><div class="grow"><p class="title">${html(name)}</p><p class="meta">${html(tools.join(', '))}</p></div></li>`
      )
      .join('');
    const reminders = await inbox().catch(() => [
      'Reminder inbox unavailable. Refresh to retry.'
    ]);
    const telegram = await optional(join(directory, 'telegram.env'));
    const phone =
      telegram === undefined
        ? '<p class="meta"><a href="/admin/telegram">Get these on your phone: connect Telegram</a></p>'
        : '';
    const saved = await access();
    const rows = saved
      .map(({ actor, kind, label, approvedBy, grants, version }) => {
        const scopes = Object.entries(grants)
          .filter(([, tools]) => tools.length)
          .map(
            ([name, tools]) =>
              `<p class="meta"><b>${html(name)}</b> · ${count(tools.length, 'tool')}: ${html(tools.join(', '))}</p>`
          )
          .join('');
        const total = Object.values(grants).flat().length;
        return `<details class="row"><summary><span class="t"><span class="dot" aria-hidden="true"></span>${html(actor)}</span><span class="s">${html(label ?? kind)} · ${count(total, 'tool')}</span><span class="more" aria-hidden="true">•••</span></summary><div class="body">${approvedBy ? '<p>Approved by ' + html(approvedBy.join(' and ')) + '</p>' : ''}${scopes}<form method="post"><input type="hidden" name="kind" value="${html(kind)}"><input type="hidden" name="actor" value="${html(actor)}"><input type="hidden" name="version" value="${html(version)}"><label class="confirm"><input type="checkbox" required name="confirm" value="yes">Remove all access for ${html(actor)}</label><button class="textbtn small" name="action" value="revoke">Revoke access</button></form></div></details>`;
      })
      .join('');
    const connection =
      oauth && invite?.connector
        ? `<details class="card"${waiting.length ? '' : ' open'}><summary><h2>Connect a workspace</h2></summary><p>Add Dibs once in your app’s MCP settings. Choose OAuth with automatic registration.</p><p class="ask" id="connector">${html(invite.connector)}</p><button id="connector-copy" type="button">Copy MCP address</button><p id="connector-status" role="status"></p><p>Match the code here and approve only the tools your agents need. New sessions can reuse that connection. Revoke it under Saved access.</p></details>`
        : '';
    const inviting = invite
      ? `<details class="card"${waiting.length || connection ? '' : ' open'}><summary><h2>Invite an agent</h2></summary><p>Paste this to a new agent. It holds no key or token: you still match its code and approve it here.${invite.note ? ' ' + html(invite.note) : ''}</p><p class="ask" id="invite">${html(invite.text)}</p><button id="invite-copy" type="button">Copy invite for an agent</button><p id="invite-status" role="status"></p></details>`
      : '';
    return res.type('html').send(
      layout({
        title: 'Requests',
        nav: { current: 'admin', passkeys },
        script: invite ? inviteScript : undefined,
        body: `${header}${connection}${inviting}<h2>Reminder inbox</h2><ul class="rows">${reminders.map((r) => '<li>' + html(r) + '</li>').join('') || empty('No reminders')}</ul><h2>Needs your answer</h2>${phone}<ul class="rows">${gateRows}</ul><h2>Claimed work</h2><p class="meta">Stalest first. A claim also lapses by itself once its holder stops naming it for 12 hours. Release one to put it back in the queue.</p><div class="rows">${claimRows}</div><h2>How work flows, last 7 days</h2><p class="meta">Medians per label: wait is created to claimed, work is claimed to closed. Gates measure your answer time.</p><ul class="rows">${flowRows}</ul><h2>Machines behind</h2><p class="meta">Each updates itself at its next bdh command.</p><ul class="rows">${lagging}</ul><h2>Spaces</h2><ul class="rows">${boards || empty('None')}</ul><h2>Saved access <span class="pill gray">${saved.length}</span></h2><p class="meta">A space also limits which tools a grant can use.</p><div class="rows">${rows || '<p class="meta">None</p>'}</div>${signOutAll ? '<h2>Owner sessions</h2><form method="post"><button class="textbtn small" name="action" value="sign-out-all">Sign out all devices</button></form>' : ''}`
      })
    );
  }
  return {
    handle,
    /** @param {OAuthAdmin} store */ attach(store) {
      oauth = store;
    }
  };
}
