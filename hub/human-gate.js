import { z } from 'zod';

const line = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n]+$/);
// A bead ID's hash has a digit or a .N child; words like hub-only do not.
// An all-letter ID can slip into a headline, which is cosmetic; refusing an
// ordinary word blocks the gate.
const beadId = /\b[a-z]+-(?=[\da-z]*\d|[\da-z]+\.\d)[\da-z]+(?:\.\d+)*\b/i;
const headline = line.max(120).superRefine((s, ctx) => {
  const hit =
    [beadId, /https?:\/\/\S+/i].map((re) => re.exec(s)?.[0]).find(Boolean) ??
    (/[.!?]\s/.test(s) && 'a second sentence');
  if (hit)
    ctx.addIssue({
      code: 'custom',
      message: `Use one plain sentence. Put links and bead IDs in details (found ${hit}).`
    });
});
const steps = z.array(line).min(1);
const details = z.array(line).optional();
const option = z.strictObject({
  label: line,
  outcome: line,
  recommended: z.boolean().default(false),
  // Picking this option settles the waiting work: the hub closes it with the
  // decision link instead of dispatching an agent to re-derive the answer.
  close: z.enum(['superseded', 'wont_do']).optional()
});
const ownerChoice =
  'Decide ordering, sequencing and which fix comes first yourself. File a task for the parts only the owner can do.';
const decision = z.strictObject({
  kind: z.literal('decision'),
  authority: z.enum(
    ['taste', 'voice', 'money', 'irreversible_risk', 'permission'],
    { error: ownerChoice }
  ),
  question: headline,
  why: line.refine(
    (s) => s.split(/[.!?]\s+/).length <= 2,
    'Explain the consequence in one or two sentences.'
  ),
  you_do: z.union([z.literal('nothing, just decide'), steps]),
  options: z
    .array(option)
    .min(2)
    .refine(
      (choices) => choices.filter((c) => c.recommended).length === 1,
      'Mark exactly one option recommended.'
    )
    .refine(
      (choices) =>
        new Set(choices.map((c) => c.label.toLowerCase())).size ===
        choices.length,
      'Give each option a different label.'
    ),
  details
});
const task = z.strictObject({
  kind: z.literal('task'),
  what: headline,
  when_where: line,
  steps,
  done_when: line,
  details
});
const gate = z.discriminatedUnion('kind', [decision, task]);

// The examples conventions.md.example shows, so the error and the docs agree.
export const EXAMPLES = [
  {
    kind: 'decision',
    authority: 'money',
    question: 'Renew the subscription?',
    why: 'Access ends on Friday.',
    you_do: 'nothing, just decide',
    options: [
      { label: 'Cancel', outcome: 'Access ends on Friday.', recommended: true },
      { label: 'Renew', outcome: 'We pay €10 for another month.' }
    ]
  },
  {
    kind: 'task',
    what: 'Sign in to the app.',
    when_where: 'Laptop, about 2 minutes',
    steps: ['Open Settings → Account → Sign in.'],
    done_when: 'Your name appears in Settings.',
    details: ['Account settings']
  }
];

/**
 * The gate format a hub enforces: the rule its errors start with, the shape a
 * reason must have, and valid examples to correct an agent from.
 *
 * @typedef {{rule: string, schema: z.ZodType, examples: unknown[], builtin?: boolean}} GateFormat
 */

/** @type {GateFormat} */
export const PRINCIPLE_5 = {
  rule: 'Principle 5. Give the owner a complete human gate.',
  schema: gate,
  examples: EXAMPLES,
  builtin: true
};

/**
 * The format a policy's human_gate setting names: absent means Principle 5,
 * false means no check, and an object replaces it with the operator's own
 * JSON Schema and examples.
 *
 * @param {false | {rule: string, schema: Record<string, unknown>, examples: Record<string, unknown>[]} | undefined} setting
 * @returns {GateFormat | false}
 */
export function gateFormat(setting) {
  if (setting === undefined) return PRINCIPLE_5;
  if (setting === false) return false;
  return {
    rule: setting.rule,
    schema: z.fromJSONSchema(
      /** @type {z.core.JSONSchema.JSONSchema} */ (setting.schema)
    ),
    examples: setting.examples
  };
}

/** @param {unknown} value */
const plain = (value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : undefined;

/**
 * A valid reason close to what the agent sent: its fields that passed, and
 * the format's example for every field that failed or was missing.
 *
 * @param {GateFormat} format
 * @param {unknown} value
 * @param {readonly z.core.$ZodIssue[]} issues
 */
export function corrected(format, value, issues) {
  const sent = plain(value) ?? {};
  const example =
    format.examples.find((e) => plain(e)?.kind === sent.kind) ??
    format.examples[0];
  const bad = new Set(
    issues.flatMap((i) =>
      i.code === 'unrecognized_keys' ? i.keys : [String(i.path[0] ?? '')]
    )
  );
  const kept = Object.fromEntries(
    Object.entries(sent).filter(([key]) => !bad.has(key))
  );
  const filled = { ...plain(example), ...kept };
  return format.schema.safeParse(filled).success ? filled : example;
}

/**
 * @param {unknown} description
 * @param {GateFormat | false} [format] - The hub's human_gate setting.
 */
export function parseGate(description, format = PRINCIPLE_5) {
  if (!format) return {};
  const text = typeof description === 'string' ? description.trim() : '';
  const marker = '\n\nReason: ';
  const index = text.indexOf(marker);
  const example = (/** @type {unknown} */ value) =>
    ' For example: --reason ' + JSON.stringify(value);
  let value;
  try {
    value = JSON.parse(index < 0 ? text : text.slice(index + marker.length));
  } catch {
    return {
      error:
        (format.builtin
          ? 'Pass --reason JSON with kind "decision" or "task", or build it with flags (dibs gate create --help). See dibs conventions.'
          : 'Pass --reason JSON. See dibs conventions.') +
        example(format.examples[0])
    };
  }
  const parsed = format.schema.safeParse(value);
  if (!parsed.success)
    return {
      error:
        parsed.error.issues
          .map((i) => i.path.join('.') + ' ' + i.message)
          .join('. ') +
        '.' +
        example(corrected(format, value, parsed.error.issues))
    };
  if (!format.builtin) return { data: undefined };
  const data = /** @type {z.output<typeof gate>} */ (parsed.data);
  const target = text
    .slice(0, index)
    .match(/^Ad-hoc gate blocking ([\w.-]+)$/)?.[1];
  if (index >= 0 && target)
    data.details = [...(data.details ?? []), `Waiting work: \`${target}\``];
  return { data };
}

/**
 * A rule for new gates only: stored gates keep parsing as they were filed,
 * so their buttons keep their meaning. The owner reads gates on a phone,
 * where only a full URL opens.
 *
 * @param {{steps?: string[], details?: string[]}|undefined} data
 * @returns {string|undefined}
 */
export function unlinkedReference(data) {
  const hit = [...(data?.steps ?? []), ...(data?.details ?? [])].find((s) =>
    /(^|[\s(])#\d+\b/.test(s)
  );
  return hit
    ? `Give the full pull request or issue URL, not a bare #number (found "${hit}").`
    : undefined;
}

/** @param {string[]} items */
const numbered = (items) =>
  items.map((item, i) => `${i + 1}. ${item}`).join('\n');

/**
 * @param {string} id
 * @param {z.output<typeof gate>} ask
 */
export function renderGate(id, ask) {
  const footer = [
    '### Details',
    ...(ask.details ?? []),
    `Beads gate: \`${id}\``
  ];
  if (ask.kind === 'task') {
    return {
      title: ask.what,
      body: [
        ask.what,
        `**When and where**  \n${ask.when_where}`,
        numbered(ask.steps),
        `**Done when**  \n${ask.done_when}`,
        '**Close when done.** Closing tells us you finished. An agent will check the result in the system.',
        ...footer
      ].join('\n\n'),
      answer: `Owner reports done. Verify in the system before completing the work: ${ask.done_when}`
    };
  }
  const choice = ask.options.find((c) => c.recommended);
  if (!choice) throw new Error('Missing recommended option');
  return {
    title: ask.question,
    body: [
      ask.question,
      `**Why**  \n${ask.why}`,
      '**Your part**  \n' +
        (typeof ask.you_do === 'string'
          ? 'Just decide.'
          : numbered(ask.you_do)),
      '### Options',
      ...ask.options.map(
        (c) =>
          `- **${c.label}${c.recommended ? ' (recommended)' : ''}** — ${c.outcome}`
      ),
      `**Close without commenting to choose “${choice.label}”.** To choose differently, comment with your choice, then close.`,
      ...footer
    ].join('\n\n'),
    answer: `Accepted the recommendation: ${choice.label}. ${choice.outcome}`
  };
}

/** @param {GateFormat | false} format */
export function gateInstructions(format) {
  if (!format) return 'Use a plain-text reason or a JSON object.';
  return (
    format.rule +
    ' Use a JSON reason. Examples: ' +
    format.examples.map((e) => JSON.stringify(e)).join(' ')
  );
}
