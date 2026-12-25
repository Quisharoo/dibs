// Each row pairs an MCP tool with a CLI command, gateway operation and
// inputs. A bare field maps to the kebab-case flag. @ means positional.
// Graph members are inside --graph, not individual switches.
export const shared = [
  ['activity', 'activity', '', 'label label_any'],
  [
    'list',
    'list',
    'issues.list',
    'status label label_any brief closed_after closed_before due_after due_before limit q=search.query'
  ],
  ['show', 'show', 'issues.get', 'id=@'],
  ['ready', 'ready', 'ready.list', 'label label_any brief limit'],
  [
    'create',
    'create',
    'issues.create',
    'title description priority labels parent due_at=due acceptance_criteria=acceptance issue_type=type'
  ],
  [
    'update',
    'update',
    'issues.update',
    'id=@ title description priority due_at=due expected_version=if-revision acceptance_criteria=acceptance'
  ],
  ['defer', 'defer', 'issues.update', 'id=@ until reason'],
  ['undefer', 'undefer', 'issues.update', 'id=@'],
  ['unclaim', 'unclaim', 'issues.release', 'id=@'],
  ['claim', 'update', 'issues.claim', 'id=@', 'claim'],
  ['heartbeat', 'heartbeat', 'issues.heartbeat', 'id=@'],
  ['close', 'close', 'issues.close', 'id=@ reason'],
  ['comment', 'comment', 'issues.addComment', 'id=@ text=@'],
  ['dep_add', 'dep/add', 'dependencies.add', 'id=@ depends_on=@'],
  ['dep_remove', 'dep/remove', 'dependencies.remove', 'id=@ depends_on=@'],
  ['gate', 'gate/create', 'issues.create', 'blocks reason'],
  [
    'label',
    'update',
    'issues.update',
    'id=@ add=add-label remove=remove-label'
  ],
  [
    'create_batch',
    'create',
    'issues.batchApply',
    'items=graph items.title=graph items.description=graph items.priority=graph items.labels=graph items.due_at=graph items.issue_type=graph items.acceptance_criteria=graph items.key=graph items.parent_key=graph items.depends_on=graph'
  ]
];

// These upstream command trees are outside the Dibs task API. Still check
// their root names. In particular never dispatch help to a mail provider.
export const outside = `backup branch conflicts export federation import restore sync vc
bootstrap config connect dolt forget hooks human info init kv migrate-personal onboard prime quickstart setup where
compact doctor flatten gc migrate ping preflight prune purge recompute-blocked rename-prefix rules sql upgrade worktree
admin jira linear repo ado audit completion cook formula github gitlab help init-safety mail metrics mol notion orphans rename schema serve ship version
merge-slot provenance diff find-duplicates history statuses types versions`;

// Exact, reviewable differences. These are advertised inputs, not a promise
// that every native option is usable over HTTP. Never expand a token's grants
// to make a row pass.
export const exceptions = {
  'MCP connection and retry state travels separately on the CLI': `
mcp:start_session
mcp:create session_id
mcp:update session_id
mcp:claim session_id
mcp:defer session_id
mcp:undefer session_id
mcp:unclaim session_id
mcp:heartbeat session_id
mcp:close session_id
mcp:comment session_id
mcp:dep_add session_id
mcp:dep_remove session_id
mcp:gate session_id
mcp:label session_id
mcp:create_batch session_id idempotency_key
mcp:list cursor`,
  'Bounded MCP reads. The CLI has show --comments-tail and pages locally': `
mcp:show view section cursor`,
  'Native overrides, separate reason comments and alternate status writes stay CLI-only': `
unclaim force if-assignee reason
reopen if-revision reason
route issues.reopen issues.claimNext
ready claim
create defer
update defer status`,
  'CLI transport, machine state, statistics and bulk operations': `
route context config.list config.get memories.list memories.get memories.remember events.list events.watch stats.get ready.count issues.count issues.query issues.related issues.casMetadata issues.batchCreate issues.batchClose dependencies.list dependencies.count dependencies.tree dependencies.cycles dependencies.blocking blocked.list
global actor cpu-profile database db directory dolt-auto-commit global ignore-schema-skew json mem-profile no-color quiet readonly sandbox verbose version
activity json
groom offset apply
pickup label
wait any timeout every
gate/create authority question why option recommend you-do detail what when-where step done-when`,
  'Native edit shortcuts and bulk fields beyond the restricted MCP patch': `
delete cascade dry-run force from-file if-revision
promote reason
lint status type
duplicate of
duplicates auto-merge dry-run
epic
epic/close-eligible dry-run reason
epic/status eligible-only
graph all box compact dot html max-rows open
graph/check
supersede with
swarm
swarm/create coordinator force
swarm/list
swarm/status
swarm/validate verbose
assign force if-revision
close claim-next continue force if-revision no-auto reason-file session suggest-next
comment file stdin
comments local-time
comments/add author file
comments/list
create allow-empty-description append-notes assignee body-file context deps design design-file dry-run ephemeral estimate event-actor event-category event-payload event-target external-ref file force id metadata mol-type no-history no-inherit-labels notes repo silent skills spec-id status stdin storage-class validate waits-for waits-for-gate wisp-type
create-form parent
edit acceptance description design notes title
note file stdin
priority
q labels parent priority type
reclaim any-replica assignee exclude-label id label label-any older-than
set-state reason
state
state/list
tag
todo
todo/add description priority
todo/done reason
todo/list all
update allow-empty-description append-notes assignee await-id body-file clear-notes design design-file ephemeral estimate external-ref force history if-assignee if-status metadata no-history notes parent persistent session set-labels set-metadata spec-id stdin type unset-metadata`,
  'Local views and additional filters outside the bounded MCP queries': `
children pretty
list all assignee created-after created-before defer-after defer-before deferred deps desc-contains empty-description exclude-label exclude-type external-contains external-ref flat format has-metadata-key id include-comments include-ephemeral include-gates include-infra include-templates label-pattern label-regex long max-rows metadata-field mol-type no-assignee no-labels no-pager no-parent no-pinned notes-contains offset overdue parent pinned pretty priority priority-max priority-min ready reverse skip-labels sort spec title title-contains tree type updated-after updated-before watch wisp-type
query all limit long offset parse-only reverse sort
search assignee closed-after closed-before created-after created-before desc-contains empty-description external-contains has-metadata-key label label-any limit long metadata-field no-assignee no-labels notes-contains priority-max priority-min reverse sort status type updated-after updated-before
show as-of brief-deps children comments-tail current id include-comments include-dependents local-time long refs short thread watch
count assignee by-assignee by-label by-priority by-status by-type closed-after closed-before created-after created-before desc-contains empty-description exclude-status exclude-type has-metadata-key id include-ephemeral include-infra label label-any metadata-field no-assignee no-labels no-parent notes-contains parent priority priority-max priority-min status title title-contains type updated-after updated-before
stale days exclude-label label label-any limit status
status all assigned no-activity no-blocked
blocked exclude-label flags label label-any parent raw
ready assignee exclude-label exclude-type explain flat gated has-metadata-key include-deferred include-ephemeral label-pattern label-regex max-rows metadata-field mol mol-type offset parent plain pretty priority sort type unassigned`,
  'CLI graph inspection and management beyond blocking edges and human gates': `
gate
gate/add-waiter
gate/check dry-run escalate limit type
gate/create await-id repo timeout title type
gate/discover branch dry-run limit max-age
gate/list all limit
gate/resolve reason
gate/show
label
label/add
label/list
label/list-all
label/propagate
label/remove prefix
label/rename dry-run
link type
dep blocks no-cycle-check
dep/add blocked-by depends-on file no-cycle-check type
dep/cycles include-tracks limit
dep/list direction type
dep/relate
dep/tree direction format max-depth max-rows reverse show-all-paths status
dep/unrelate`,
  'Machine context and event tooling require native CLI grants': `
context
memories
recall
remember force key
batch dry-run file message
events
events/export limit
events/prune before
events/tail exit-on-stdin-eof follow limit since`
};

export function compare(observed, allowDifferences = true) {
  const expected = new Set(['route']);
  for (const [tool, cmd, route, inputs, extra] of shared) {
    expected.add(cmd);
    expected.add('mcp:' + tool);
    if (route) expected.add('route.' + route);
    if (extra) expected.add(cmd + '.' + extra);
    for (const field of inputs.split(' ').filter(Boolean)) {
      const [name, flag = name.replaceAll('_', '-')] = field.split('=');
      expected.add('mcp:' + tool + '.' + name);
      if (flag !== '@')
        expected.add(flag.includes('.') ? flag : cmd + '.' + flag);
    }
  }
  for (const cmd of outside.split(/\s+/)) expected.add(cmd);
  if (allowDifferences)
    for (const [reason, block] of Object.entries(exceptions)) {
      if (!reason.trim()) throw new Error('Explain the parity exception');
      for (const row of block.trim().split('\n')) {
        const [cmd, ...args] = row.split(' ');
        expected.add(cmd);
        for (const arg of args) expected.add(cmd + '.' + arg);
      }
    }
  return [
    ...[...observed]
      .filter((k) => !expected.has(k))
      .map((k) => 'unpaired ' + k),
    ...[...expected].filter((k) => !observed.has(k)).map((k) => 'missing ' + k)
  ];
}
