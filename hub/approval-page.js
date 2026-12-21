import { count, html, layout, matchCode, when } from './page.js';

/** @typedef {{actor:string,kind:string,source:string,space?:string,created:number,digest:string}} Request */
/** @typedef {{current?:'admin'|'passkey',passkeys:boolean}} Nav */

const WHO = /** @type {Record<string,string>} */ ({
  machine: 'A machine',
  cloud: 'A cloud agent',
  session: 'A temporary agent',
  person: 'A person',
  agent: 'An agent',
  app: 'An app',
  oauth: 'An app'
});

/** @param {string} kind */
function kindLabel(kind) {
  return kind === 'oauth' ? 'App' : kind[0].toUpperCase() + kind.slice(1);
}

/**
 * CLI operations grouped by what they touch. Hub-wide reads (context,
 * stats, config) sit together.
 *
 * @param {string} tool
 */
function area(tool) {
  const prefix = tool.includes('.') ? tool.slice(0, tool.indexOf('.')) : '';
  return !prefix || prefix === 'stats' || prefix === 'config' ? 'hub' : prefix;
}

/**
 * @param {string} title
 * @param {boolean} write
 * @param {string} field
 * @param {{value:string,label:string}[]} tools
 * @param {boolean} checked
 */
function row(title, write, field, tools, checked) {
  const boxes = tools
    .map(
      (t) =>
        `<li><label><input type="checkbox" name="${html(field)}" value="${html(t.value)}"${checked ? ' checked' : ''}>${html(t.label)}</label></li>`
    )
    .join('');
  return `<details class="row"${checked ? '' : ' open'}><summary><span class="t">${html(title)}${write ? ' <span class="pill">Write</span>' : ''}</span><span class="s">${tools.map((t) => html(t.label)).join(', ')}</span><span class="n">${count(tools.length, 'tool')}</span></summary><ul class="boxes">${boxes}</ul></details>`;
}

/**
 * @param {string[]} tools
 * @param {boolean} checked
 */
function cliRows(tools, checked) {
  /** @type {Map<string,{value:string,label:string}[]>} */
  const areas = new Map();
  for (const tool of tools) {
    const name = area(tool);
    const label = tool.startsWith(name + '.')
      ? tool.slice(name.length + 1)
      : tool;
    areas.set(name, [...(areas.get(name) ?? []), { value: tool, label }]);
  }
  const order = ['issues', 'dependencies', 'ready', 'memories', 'events'];
  const rank = (/** @type {string} */ name) =>
    order.includes(name) ? order.indexOf(name) : order.length;
  return [...areas]
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([name, list]) =>
      row(name[0].toUpperCase() + name.slice(1), false, 'work', list, checked)
    )
    .join('');
}

/**
 * The page the owner approves a request on. Field names and values are the
 * ones the POST reads: `<space>=<tool>` checkboxes, and a separate deny form
 * that posts `id` and `action=deny` to /admin. `access=view` (the second
 * button) approves the ticked view tools and no change tool.
 *
 * The source network gets its own line, with how many other requests from it
 * wait, so a burst of look-alike names from one place stands out.
 *
 * @param {{id:string,entry:Request,choices:Record<string,string[]>,checked:boolean,cli:boolean,read:(tool:string)=>boolean,nav:Nav,notice?:string,others?:number}} page
 */
export function approvePage({
  id,
  entry,
  choices,
  checked,
  cli,
  read,
  nav,
  notice,
  others = 0
}) {
  const { actor, kind, space: requested, source, created, digest } = entry;
  const space = requested === 'work' ? 'Dibs' : requested;
  const oauth = kind === 'oauth';
  const name = html(oauth && space ? space : actor);
  const sections = cli
    ? Object.entries(choices)
        .map(
          ([, tools]) =>
            `<h2>Can view</h2><div class="rows">${cliRows(tools.filter(read), checked)}</div><h2>Can change <span class="pill">Write</span></h2><div class="rows">${cliRows(
              tools.filter((t) => !read(t)),
              checked
            )}</div>`
        )
        .join('')
    : Object.entries(choices)
        .map(([field, tools]) => {
          const view = tools.filter(read).map((t) => ({ value: t, label: t }));
          const change = tools
            .filter((t) => !read(t))
            .map((t) => ({ value: t, label: t }));
          return `${Object.keys(choices).length > 1 ? `<h2>${html(field)}</h2>` : ''}<div class="rows">${view.length ? row('Can view', false, field, view, checked) : ''}${change.length ? row('Can change', true, field, change, checked) : ''}</div>`;
        })
        .join('');
  const all = Object.values(choices).flat();
  const viewOnly = all.some(read) && !all.every(read);
  const caption = oauth
    ? 'It must match the code shown in the app.'
    : `It must match the code shown on ${html(actor)}.`;
  const body = `<a class="back" href="/admin">← Requests</a><p class="over">${oauth ? 'An app wants access to' : (WHO[kind] ?? 'A client') + ' wants to connect'}</p><h1>${name}</h1><p class="meta">${kindLabel(kind)} · from ${html(source)} · ${when(created)}</p>${matchCode(digest.slice(0, 12), caption)}<p class="warn">Sent from <strong>${html(source)}</strong>${others > 0 ? `, with <strong>${count(others, 'other request')}</strong> from that network waiting` : ''}. Approve only if you started this request.</p>${notice ? '<p>' + html(notice) + '</p>' : ''}${kind === 'session' ? '<p class="note">Access expires 24 hours after approval. You can revoke it sooner under Saved access.</p>' : ''}<form method="post">${sections}<p class="note">Write tools change data. Nothing here can delete or sweep.</p><div class="actions"><button class="go block">Approve</button>${viewOnly ? '<button class="btn block" name="access" value="view">Approve view only</button>' : ''}<button class="textbtn" form="deny" name="action" value="deny">Deny request</button></div></form><form id="deny" method="post" action="/admin"><input type="hidden" name="id" value="${html(id)}"></form><ul class="facts">${oauth ? '' : `<li>${html(actor)} made its own key. Approving shares no secret.</li>`}<li>You can revoke access later under Saved access.</li></ul>`;
  return layout({
    title: oauth ? `Connect an app to ${space}` : `Connect ${actor}`,
    body,
    nav: { ...nav, current: 'admin' }
  });
}

/**
 * The confirmation after approving, with what the requester does next.
 *
 * @param {{entry:Request,grants:Record<string,string[]>,read:(tool:string)=>boolean,nav:Nav}} page
 */
export function approvedPage({ entry, grants, read, nav }) {
  const { actor, kind } = entry;
  const space = Object.keys(grants)
    .filter((s) => grants[s].length)
    .join(', ');
  const tools = Object.values(grants).flat();
  const view = tools.filter(read).length;
  const summary = `${count(tools.length, 'tool')}: ${view} view, ${tools.length - view} change`;
  if (kind === 'oauth')
    return layout({
      title: `Approved ${space} access`,
      nav: { ...nav, current: 'admin' },
      body: `<div class="done" role="status"><span class="check" aria-hidden="true"></span><div><h1>Access approved</h1><p class="meta">App · ${html(space ?? '')} · ${summary}</p></div></div><section class="card"><h2>What happens next</h2><p>Go back to the app that asked. It updates by itself and then asks you to allow access.</p></section><div class="actions"><a class="btn block" href="/admin">Back to requests</a></div>`
    });
  return layout({
    title: `Approved ${actor}`,
    nav: { ...nav, current: 'admin' },
    body: `<div class="done" role="status"><span class="check" aria-hidden="true"></span><div><h1>${html(actor)} is approved</h1><p class="meta">${kindLabel(kind)} · ${summary}</p></div></div><section class="card"><h2>What happens next</h2><ol><li>If the installer is still waiting, it finishes by itself within a few seconds.</li><li>If it already stopped (for example with <code class="nowrap">--no-wait</code>), run the finish command it printed on ${html(actor)}, or the install again.</li></ol></section><div class="actions"><a class="btn go block" href="/admin">Back to requests</a></div>`
  });
}

/**
 * An approval that cannot go ahead: ended (410), refused by the registry
 * (409, 503) or submitted with nothing selected (400).
 *
 * @param {{heading:string,text:string,back?:string,nav:Nav}} page
 */
export function stoppedPage({ heading, text, back, nav }) {
  return layout({
    title: heading,
    nav: { ...nav, current: 'admin' },
    body: `<a class="back" href="/admin">← Requests</a><div class="notice bad" role="alert"><h1>${html(heading)}</h1><p>${html(text)}</p></div><div class="actions">${back ? `<a class="btn go block" href="${html(back)}">Back to the request</a>` : '<a class="btn block" href="/admin">Back to requests</a>'}</div>`
  });
}
