// The rules every decision channel must keep, run against a harness that plays
// the platform's side. A new channel passes these before it can reach the owner.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncInbox } from './inbox.js';

/**
 * @typedef {object} Harness
 * @property {()=>Promise<void>} [beforeSync] - Deliver pending events from a separate listener.
 * @property {()=>import('./inbox.js').DecisionChannel} channel - A new channel
 * instance. The hub builds one per timer run, so anything a channel keeps
 * only in memory (an update offset, a button press) is gone by the next run.
 * @property {(ref:string, by:string, options?:{declined?:boolean})=>void} close - Someone answers on the platform.
 * @property {(ref:string, sender:string, text:string)=>void} reply
 * @property {(ref:string)=>boolean} isOpen - The ask is still in front of the owner.
 * @property {()=>number} posted - Asks posted so far.
 * @property {()=>string} [latest] - Ref of the newest ask, when refs are not
 * simply 1, 2, 3 (a chat numbers every message, notes included).
 */

const decision = JSON.stringify({
  kind: 'decision',
  authority: 'taste',
  question: 'Which name should the release use',
  why: 'The name is public once shipped.',
  you_do: 'nothing, just decide',
  options: [
    { label: 'Aster', outcome: 'Ship as Aster.', recommended: true },
    { label: 'Briar', outcome: 'Ship as Briar.' }
  ]
});

/**
 * Every resolution names the approver who answered, as the channel reports
 * them, so a team with several approvers can tell who decided.
 *
 * @param {() => Promise<Harness>} make - A fresh harness; 'owner' is a listed approver.
 */
export async function channelContract(make) {
  const directory = await mkdtemp(join(tmpdir(), 'inbox-contract-'));
  try {
    const h = await make();
    const owner = 'owner';
    /** @type {[string,string,string][]} */
    const resolved = [];
    /** @type {{id:string,description?:string}[]} */
    let open = [];
    /** @type {Record<string,string>} */
    const refs = {};
    const stateFile = join(directory, 'inbox.json');
    const sync = async () => {
      await h.beforeSync?.();
      const before = h.posted();
      const result = await syncInbox({
        // A fresh instance every run: answers must survive a restart.
        channels: [h.channel()],
        open,
        stateFile,
        resolve: async (id, reason, receipt) => {
          resolved.push([id, reason, receipt]);
        }
      });
      // The harness learns refs from the order messages were posted.
      return { result, newPosts: h.posted() - before };
    };
    /** @param {string} id */
    const post = async (id) => {
      open = [...open, { id, description: decision }];
      const { newPosts } = await sync();
      assert.equal(newPosts, 1, `${id} posted once`);
      refs[id] = h.latest?.() ?? String(h.posted());
    };
    /** @param {string} id */
    const done = (id) => {
      open = open.filter((g) => g.id !== id);
    };

    await post('g1');
    assert.equal((await sync()).newPosts, 0, 'no repost while open');

    h.close(refs.g1, owner);
    await sync();
    assert.equal(resolved.at(-1)?.[0], 'g1');
    assert.match(
      resolved.at(-1)?.[1] ?? '',
      /^Accepted the recommendation: Aster\. Ship as Aster\. \(answered by \S+\)$/
    );
    assert.match(resolved.at(-1)?.[2] ?? '', /Check \S+ for the current/);
    done('g1');

    await post('g2');
    h.reply(refs.g2, 'someone-else', 'Ship Briar now');
    h.close(refs.g2, 'someone-else');
    const count = resolved.length;
    await sync();
    assert.equal(resolved.length, count, 'a non-owner never answers');
    assert.ok(h.isOpen(refs.g2), 'the ask goes back to the owner');
    h.reply(refs.g2, owner, 'Hold until Monday');
    h.close(refs.g2, owner);
    await sync();
    assert.equal(resolved.at(-1)?.[0], 'g2');
    assert.match(
      resolved.at(-1)?.[1] ?? '',
      /^Owner answered: Hold until Monday \(answered by \S+\)$/
    );
    assert.doesNotMatch(
      resolved.at(-1)?.[1] ?? '',
      /someone-else/,
      'only the approver who answered is named'
    );
    done('g2');

    await post('g3');
    h.close(refs.g3, owner, { declined: true });
    await sync();
    assert.match(
      resolved.at(-1)?.[1] ?? '',
      /^Declined the recommendation.* \(answered by \S+\)$/
    );
    done('g3');

    await post('g4');
    done('g4');
    await sync();
    assert.ok(!h.isOpen(refs.g4), 'answered elsewhere: retired');
    assert.equal(resolved.at(-1)?.[0], 'g3', 'retiring resolves nothing');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
