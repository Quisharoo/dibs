import { createHash } from 'node:crypto';

/**
 * The one stylesheet every hub page shares. It is served inline and allowed
 * by its hash, so pages carry no style attributes and load nothing else.
 */
export const style = `:root{color-scheme:light dark;--band:#f7f6f4;--page:#fff;--panel:#f6f6f5;--ink:#1f1f1f;--muted:#646464;--line:#e7e5e2;--cell:#fff;--green:#1f883d;--dot:#3fa66b;--wait:#d4a72c;--idle:#d4d4d4;--pill:#dcf5dc;--pill-ink:#1a5e2a;--red:#cf222e;--bad:#fff0f0;--focus:#0969da}
@media (prefers-color-scheme:dark){:root{--band:#1b1b1b;--page:#121212;--panel:#1c1c1c;--ink:#ededed;--muted:#a1a1a1;--line:#2e2e2e;--cell:#121212;--green:#238636;--dot:#3fb950;--wait:#d29922;--idle:#555;--pill:#1d3a24;--pill-ink:#7ee2a0;--red:#ff7b72;--bad:#2d1617;--focus:#58a6ff}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--page);color:var(--ink);font:17px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow-wrap:anywhere}
.band{background:var(--band);border-bottom:1px solid var(--line)}
.band>div{max-width:36rem;margin:0 auto;padding:0 20px;min-height:56px;display:flex;align-items:center;gap:16px}
.brand{font-weight:650;color:var(--ink);text-decoration:none}
.band nav{margin-left:auto;display:flex;gap:4px}
.band nav a{color:var(--muted);text-decoration:none;min-height:44px;display:inline-flex;align-items:center;padding:0 10px;border-radius:8px}
.band nav a[aria-current]{color:var(--ink);font-weight:600}
main{max-width:36rem;margin:0 auto;padding:8px 20px 48px}
a{color:var(--ink)}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
p{margin:0 0 12px}
.back{display:inline-flex;align-items:center;min-height:44px;color:var(--muted);text-decoration:none;font-size:15px}
.over{color:var(--muted);font-size:15px;margin:8px 0 2px}
h1{font-size:28px;line-height:1.2;letter-spacing:-.01em;margin:8px 0 6px;font-weight:700}
h2{font-size:15px;font-weight:600;color:var(--muted);margin:32px 0 4px;display:flex;align-items:center;gap:8px}
.meta{color:var(--muted);margin:0}
.lede{color:var(--muted)}
.pill{display:inline-block;font-size:13px;font-weight:500;line-height:1;padding:5px 8px;border-radius:4px;background:var(--pill);color:var(--pill-ink);white-space:nowrap}
.pill.gray{background:var(--panel);color:var(--muted);border:1px solid var(--line)}
code{font:.88em ui-monospace,"SF Mono",Menlo,monospace}
.nowrap{white-space:nowrap}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.code{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px;margin:24px 0 8px}
.code p{margin:0;font-size:15px;color:var(--muted)}
.code .label{font-weight:600;color:var(--ink);margin-bottom:12px}
.cells{display:flex;align-items:center;gap:3px;margin:0 0 12px}
.cells span{flex:1 1 0;max-width:40px;aspect-ratio:3/4;display:grid;place-items:center;background:var(--cell);border:1px solid var(--line);border-radius:6px;font:600 clamp(17px,5.4vw,26px) ui-monospace,"SF Mono",Menlo,monospace}
.cells i{flex:none;width:12px;text-align:center;color:var(--muted);font-style:normal}
.warn{font-size:15px;margin:12px 0 0}
.rows{list-style:none;padding:0;margin:0;border-top:1px solid var(--line)}
form>.rows:first-child{margin-top:24px}
.rows>li,details.row{border-bottom:1px solid var(--line)}
.rows>li{display:flex;gap:12px;align-items:flex-start;padding:14px 0}
.rows>li.empty{color:var(--muted);display:block}
.dot{flex:none;width:10px;height:10px;border-radius:50%;background:var(--dot);margin-top:.5em}
.dot.wait{background:var(--wait)}
.dot.idle{background:var(--idle)}
.row .t .dot{margin-top:0}
.grow{flex:1 1 auto;min-width:0}
.grow p{margin:0}
.title{font-weight:650;text-decoration:none}
.side{display:flex;align-items:center;gap:4px;flex:none}
.side form{display:contents}
.ask{white-space:pre-wrap}
details.row>summary{list-style:none;cursor:pointer;display:grid;grid-template-columns:1fr auto;gap:2px 12px;padding:14px 0;min-height:56px}
details.row>summary::-webkit-details-marker{display:none}
.row .t{font-weight:650;display:flex;align-items:center;gap:8px}
.row .s{color:var(--muted);font-size:15px;grid-column:1}
.row .n{grid-row:1/span 2;grid-column:2;align-self:center;color:var(--muted);font-size:15px;display:flex;align-items:center;gap:12px}
.row .n::after{content:"";width:8px;height:8px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:translateY(-3px) rotate(45deg);transition:transform .15s}
details.row[open] .n::after{transform:translateY(2px) rotate(-135deg)}
.row .more{grid-row:1/span 2;grid-column:2;align-self:center;color:var(--muted);font-size:20px;letter-spacing:2px;padding:0 4px}
.row .body{padding:0 0 16px}
.boxes{margin:0 0 12px;padding:0;list-style:none}
.boxes label{display:flex;align-items:center;gap:12px;min-height:44px;cursor:pointer}
input[type=checkbox]{width:20px;height:20px;margin:0;accent-color:var(--green);flex:none}
.confirm{display:flex;align-items:center;gap:12px;min-height:44px;cursor:pointer;font-size:15px}
.note{font-size:15px;color:var(--muted);margin:8px 0 0}
.actions{display:flex;flex-direction:column;gap:4px;margin-top:32px}
.actions form{display:contents}
button,.btn{font:inherit;font-weight:600;min-height:48px;border-radius:8px;border:1px solid var(--line);padding:0 20px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;text-decoration:none;background:var(--page);color:var(--ink)}
button[hidden]{display:none}
textarea.block{display:block;margin:8px 0;font:inherit;color:var(--ink);background:var(--page);border:1px solid var(--line);border-radius:8px;padding:8px 12px}
.go{background:var(--green);color:#fff;border-color:rgba(31,35,40,.15)}
.textbtn{background:none;border-color:transparent;color:var(--red);font-weight:500}
.small{min-height:44px;padding:0 14px;font-size:15px}
.block{width:100%}
.facts{list-style:none;padding:0;margin:28px 0 0;font-size:14px;color:var(--muted)}
.facts li{padding:2px 0}
.facts li::before{content:"\\2022";margin-right:8px}
.done{display:flex;flex-direction:column;align-items:flex-start;gap:12px;margin:24px 0 8px}
.check{width:48px;height:48px;border-radius:50%;background:var(--dot);display:grid;place-items:center}
.check::after{content:"";width:12px;height:22px;border-right:3px solid #fff;border-bottom:3px solid #fff;transform:translate(0,-3px) rotate(45deg)}
.card{border:1px solid var(--line);border-radius:12px;padding:20px;margin-top:28px}
.card h2{margin:0 0 8px;font-size:19px;color:var(--ink);font-weight:650}
.card ol,ol.steps{margin:0;padding-left:22px}
ol.steps{margin:16px 0}
ol.steps li+li{margin-top:10px}
.card li+li{margin-top:10px}
details.card>summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:12px;min-height:44px;margin:-8px 0}
details.card>summary::-webkit-details-marker{display:none}
details.card>summary h2{margin:0;flex:1}
details.card>summary::after{content:"+";color:var(--muted);font-size:24px;line-height:1}
details.card[open]>summary{margin-bottom:12px}
details.card[open]>summary::after{content:"\\2212"}
#invite{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px;font-size:15px}
p[role=status]{min-height:1.5em;font-size:15px;color:var(--muted);margin:8px 0 0}
.notice{border-radius:12px;padding:16px;margin:24px 0;background:var(--panel);border:1px solid var(--line)}
.notice.bad{background:var(--bad);border-color:var(--red)}
.notice p{margin:0}
dl.kv{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px;margin:0 0 12px;font-size:15px}
dl.kv dt{color:var(--muted)}
dl.kv dd{margin:0;min-width:0}
label.field{display:block;font-weight:600;margin:24px 0 8px}
input[type=password]{display:block;width:100%;margin-top:8px;font:inherit;color:var(--ink);background:var(--page);border:1px solid var(--line);border-radius:8px;min-height:48px;padding:8px 12px}
.or{display:flex;align-items:center;gap:12px;color:var(--muted);font-size:15px;margin:24px 0 0}
.or::before,.or::after{content:"";flex:1;border-top:1px solid var(--line)}
@media (min-width:720px){
body{background:var(--band)}
.band{border-bottom:0}
.band>div{max-width:34rem;padding:0 8px}
main{background:var(--page);border:1px solid var(--line);border-radius:12px;padding:24px 32px 32px;margin:16px auto 48px;max-width:34rem}
.actions{flex-direction:row-reverse;justify-content:flex-start;gap:12px}
.actions .block{width:auto}
}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}`;
export const styleHash = createHash('sha256').update(style).digest('base64');

/**
 * Escapes text for an element or a double-quoted attribute.
 *
 * @param {string} value
 */
export function html(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * The shared page. Owner pages name `nav`; public and signed-out pages leave
 * it out, so they link nowhere else on the hub.
 *
 * @param {{title:string,body:string,nav?:{current?:'admin'|'passkey',passkeys:boolean},script?:string}} page
 */
export function layout({ title, body, nav, script }) {
  const link = (
    /** @type {string} */ href,
    /** @type {string} */ text,
    /** @type {boolean} */ current
  ) => `<a href="${href}"${current ? ' aria-current="page"' : ''}>${text}</a>`;
  const header = nav
    ? `<a class="brand" href="/admin">Dibs</a><nav>${link('/admin', 'Requests', nav.current === 'admin')}${nav.passkeys ? link('/admin/passkey', 'Passkeys', nav.current === 'passkey') : ''}</nav>`
    : '<span class="brand">Dibs</span>';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>${html(title)} · Dibs</title><style>${style}</style><header class="band"><div>${header}</div></header><main>${body}</main>${script ? `<script>${script}</script>` : ''}`;
}

/**
 * The match code as large separate characters in three groups. Screen
 * readers and copy get the plain 12 characters.
 *
 * @param {string} code
 * @param {string} caption
 */
export function matchCode(code, caption) {
  const cells = [0, 4, 8]
    .map((start) =>
      [...code.slice(start, start + 4)]
        .map((c) => `<span>${html(c)}</span>`)
        .join('')
    )
    .join('<i>–</i>');
  return `<div class="code" role="group" aria-labelledby="code-label"><p class="label" id="code-label">Match code</p><div class="cells" aria-hidden="true">${cells}</div><span class="sr"><strong>${html(code)}</strong></span><p>${caption}</p></div>`;
}

/**
 * A readable UTC time, with the exact instant in the markup.
 *
 * @param {number} ms
 */
export function when(ms) {
  const at = new Date(ms);
  return `<time datetime="${at.toISOString()}">${at.toLocaleString('en-GB', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' })} UTC</time>`;
}

/**
 * @param {number} n
 * @param {string} one - The singular noun.
 */
export function count(n, one) {
  return n + ' ' + one + (n === 1 ? '' : 's');
}
