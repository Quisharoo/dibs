import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest } from './digest.js';

test('only the active Telegram inbox gets one digest per day, advancing on success', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'digest-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, '.config/beads-hub');
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'telegram.env'),
    'TELEGRAM_BOT_TOKEN=123456:test-token-not-real-aaaaaaaa\nTELEGRAM_CHAT_ID=1001\n'
  );
  const channels = join(directory, 'channels.json');
  await writeFile(channels, '{"decisions":["github","telegram"]}');
  const today = new Date('2026-12-20T19:00:00Z');
  /** @type {string[]} */
  const sent = [];
  /** @param {Date} date */
  const run = (date) =>
    digest(
      home,
      date,
      async (start) => 'Since ' + start,
      async (_, init) => {
        const body = JSON.parse(String(init?.body));
        assert.deepEqual(body, { chat_id: '1001', text: body.text });
        sent.push(body.text);
        return Response.json({ ok: sent.length > 1, result: {} });
      }
    );
  await run(today);
  assert.equal(sent.length, 0);
  await writeFile(channels, '{"decisions":["telegram"]}');
  await assert.rejects(run(today), /delivery failed/);
  await run(today);
  await run(today);
  await run(new Date('2026-12-22T19:00:00Z'));
  assert.deepEqual(sent, [
    'Since 2026-12-19T19:00:00.000Z',
    'Since 2026-12-19T19:00:00.000Z',
    'Since ' + today.toISOString()
  ]);
});
