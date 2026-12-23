// The trial needs one persistent shell for the two session IDs and task IDs.
// local-trial.sh sources this script's output against its private launcher.
import { readFile } from 'node:fs/promises';
import { docBlocks } from '../doc-commands.js';

const file = 'docs/core-setup.md';
const blocks = docBlocks(
  await readFile(new URL('../../' + file, import.meta.url), 'utf8'),
  file
);
if (blocks.length !== 4)
  throw new Error(file + ' needs the solo, A, B and attribution examples');
let refusals = 0;
for (const [index, block] of blocks.entries()) {
  for (const command of block.commands) {
    if (command === "one='paste first ID here' two='paste second ID here'")
      continue;
    if (command.includes('# refused:')) {
      refusals++;
      console.log('status=0');
      console.log('refusal=$(' + command.split('#')[0] + ' 2>&1) || status=$?');
      console.log('check_refusal');
    } else if (index === 3) {
      console.log(
        command + ' | jq -e \'.session == "a" and .holderMatches == true\''
      );
    } else console.log(command);
  }
  if (index === 0)
    console.log(
      '[[ $(dibs show "$task" --json | jq -r \'.[0].status\') == closed ]]'
    );
}
if (refusals !== 1) throw new Error(file + ' needs one expected claim refusal');
