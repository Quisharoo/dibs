// The commands the docs tell an agent to run, read from the docs themselves so
// the docs and their test cannot diverge (hub-jxri4). Put `<!-- doc-test -->`
// on its own line before the block to run:
// - a fenced sh or bash block: each command line runs;
// - any other fenced block (an agent prompt) or a paragraph: each inline
//   `dibs ...` code span runs, in order;
// - a heading: the same, for every paragraph and list item in that section.
// A `{...}` code span in the block is a JSON value: a command with `<JSON>`
// runs once with each. scripts/contract/docs.js runs them against a local hub.
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

export const MARKER = '<!-- doc-test -->';

/** Files that hold documented commands: the docs and what `dibs conventions` serves. */
export async function docFiles(/** @type {string} */ repo) {
  const docs = (await readdir(join(repo, 'docs'), { recursive: true }))
    .filter((file) => file.endsWith('.md'))
    .sort()
    .map((file) => join(repo, 'docs', file));
  return [...docs, join(repo, 'hub', 'conventions.md.example')];
}

/**
 * @typedef {{ file: string, line: number, commands: string[] }} DocBlock
 */

/**
 * The marked blocks of one Markdown text, with their commands.
 *
 * @param {string} text
 * @param {string} file - Shown in errors and results.
 * @returns {DocBlock[]}
 */
export function docBlocks(text, file) {
  const lines = text.split('\n');
  /** @type {DocBlock[]} */
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== MARKER) continue;
    let start = i + 1;
    while (start < lines.length && !lines[start].trim()) start++;
    const where = `${file}:${i + 1}`;
    if (start >= lines.length)
      throw new Error(
        `${where}: ${MARKER} marks nothing. Put it right before a block.`
      );
    const first = lines[start];
    /** @type {string[]} */
    let commands;
    const fence = /^(`{3,})(\S*)/.exec(first);
    if (fence) {
      const end = lines.findIndex(
        (line, n) => n > start && line.startsWith(fence[1])
      );
      if (end < 0) throw new Error(`${where}: the marked fence never closes.`);
      const body = lines.slice(start + 1, end);
      commands = ['sh', 'bash'].includes(fence[2])
        ? shellCommands(body)
        : spanCommands(body.join('\n'));
    } else if (/^#{1,6} /.test(first)) {
      const level = /^#+/.exec(first)?.[0].length ?? 0;
      let end = start + 1;
      while (
        end < lines.length &&
        !(
          /^#{1,6} /.test(lines[end]) &&
          (/^#+/.exec(lines[end])?.[0].length ?? 0) <= level
        )
      )
        end++;
      commands = spanCommands(lines.slice(start + 1, end).join('\n'));
    } else {
      let end = start;
      while (end < lines.length && lines[end].trim()) end++;
      commands = spanCommands(lines.slice(start, end).join('\n'));
    }
    if (!commands.length)
      throw new Error(
        `${where}: the marked block holds no dibs command. Mark a block with one, or remove the marker.`
      );
    blocks.push({ file, line: i + 1, commands });
  }
  return blocks;
}

/**
 * Inline `dibs ...` code spans, each `<JSON>` expanded with the block's JSON spans.
 *
 * @param {string} text
 */
function spanCommands(text) {
  const spans = [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]);
  const json = spans.filter((span) => span.startsWith('{'));
  for (const value of json) {
    JSON.parse(value);
    if (value.includes("'"))
      throw new Error(
        `A JSON example holds a single quote, which '<JSON>' cannot carry: ${value}`
      );
  }
  return spans
    .filter((span) => /^dibs\s/.test(span))
    .flatMap((span) => {
      if (!span.includes('<JSON>')) return [span];
      if (!json.length)
        throw new Error(`No JSON example for <JSON> in: ${span}`);
      return json.map((value) => span.replaceAll('<JSON>', value));
    });
}

/**
 * Command lines of a shell block, joining backslash continuations.
 *
 * @param {string[]} body
 */
function shellCommands(body) {
  /** @type {string[]} */
  const commands = [];
  let pending = '';
  for (const line of body) {
    if (!pending && (!line.trim() || line.trim().startsWith('#'))) continue;
    if (line.endsWith('\\')) {
      pending += line.slice(0, -1) + ' ';
      continue;
    }
    commands.push((pending + line).trim());
    pending = '';
  }
  if (pending) commands.push(pending.trim());
  return commands;
}

/**
 * Every marked block in the repository, in file order.
 *
 * @param {string} repo
 */
export async function repoDocBlocks(repo) {
  const blocks = [];
  for (const file of await docFiles(repo))
    blocks.push(
      ...docBlocks(await readFile(file, 'utf8'), relative(repo, file))
    );
  return blocks;
}
