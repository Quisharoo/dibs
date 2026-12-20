import {
  CopyObjectCommand,
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { attachmentStore, upload as transfer } from './attachments.js';
import { createAutomationApp } from './automation.js';
import { mountAttachmentCli } from './cli.js';
import { LOOPBACK, createGatewayServer } from './http.js';
import { ToolError, availableTools, workTools } from './tools.js';

const run = promisify(execFile);
const id = 'demo-abc12';
const project = 'testproject';
/** @param {string|Buffer} bytes */
function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** @param {import('node:test').TestContext} t */
async function fixture(t, enabled = false) {
  const directory = await mkdtemp(join(tmpdir(), 'dibs-files-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = join(directory, 'automation.json');
  const bearer = randomBytes(32).toString('hex');
  const workspace = randomBytes(32).toString('hex');
  const machine = randomBytes(32).toString('hex');
  const token = join(directory, 'machine');
  await writeFile(token, machine);
  await writeFile(
    registry,
    JSON.stringify({ chat: { tools: workTools, sha256: hash(bearer) } })
  );
  await writeFile(
    join(directory, 'cli.json'),
    JSON.stringify({
      workspace: {
        tools: [],
        grants: { work: workTools },
        sha256: hash(workspace)
      },
      machine: {
        tools: ['issues.get', 'attach', 'get_attachment', 'list_attachments'],
        sha256: hash(machine)
      }
    })
  );
  let status = 'open';
  /** @type {import('./tools.js').Gateway} */
  const gateway = async (name, actor, request) => {
    if (name === 'list') return [{ id, status }];
    if (request.path !== '/issues/' + id || status === 'deleted')
      throw new ToolError('Missing task', 404);
    return { id, status };
  };
  if (enabled)
    gateway.attachments = attachmentStore(client(), 'fixture', project);
  const app = createAutomationApp(gateway, registry, undefined, [
    { name: 'work', gateway, tools: workTools }
  ]);
  function start() {
    mountAttachmentCli(app, directory, [
      {
        name: 'work',
        gateway,
        tools: workTools,
        project_id: project,
        port: 0,
        token
      }
    ]);
    const server = createGatewayServer(app).listen(0, LOOPBACK);
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    return server;
  }
  const server = start();
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const base = 'http://' + LOOPBACK + ':' + address.port;
  /** @param {string} [name]
   * @param {object} [args]
   * @param {boolean} [qualified] */
  async function rpc(name, args = {}, qualified = false) {
    const response = await fetch(base + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + (qualified ? workspace : bearer),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        ...(name
          ? {
              method: 'tools/call',
              params: {
                name: qualified ? 'work__' + name : name,
                arguments: name === 'list' ? args : { id, ...args }
              }
            }
          : { method: 'tools/list' })
      })
    });
    assert.equal(response.status, 200);
    const { result, error } = await response.json();
    assert(!error, JSON.stringify(error));
    if (!name) return result.tools;
    const text = result.content[0].text;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  }
  const env = {
    ...process.env,
    HOME: directory,
    BEADS_HUB_NO_AUTO_UPDATE: '1'
  };
  if (enabled) {
    // Exercise the generated wrapper with a loopback CA and simulated bd
    // bootstrap. All attachment commands go through the real machine route.
    await run(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem'
      ],
      { cwd: directory }
    );
    const tls = createServer(
      {
        key: await readFile(join(directory, 'key.pem')),
        cert: await readFile(join(directory, 'cert.pem'))
      },
      app
    ).listen(0, LOOPBACK);
    t.after(() => {
      tls.closeAllConnections();
      tls.close();
    });
    await once(tls, 'listening');
    const address = tls.address();
    assert(address && typeof address === 'object');
    await run(
      'bash',
      [
        '-ec',
        `
scripts=$PWD/scripts
bin=$HOME/bin client=$HOME/client stage=$HOME token_file=$HOME/machine
name=machine endpoint=127.0.0.1:$1 project_id=testproject hub_ca=$HOME/cert.pem setup_path=no
mkdir -p "$bin" "$client/.beads"
cat > "$bin/bd-hub" <<'STUB'
#!/bin/bash
case $1 in
  connect) exit 0 ;;
  --version) echo 'bd version 1.4.0' ;;
  metrics) echo 'Anonymous usage metrics: OFF' ;;
  *) exit 1 ;;
esac
STUB
chmod 700 "$bin/bd-hub"
use_hub_proxy(){ :; }
hub_curl(){
  read -r header
  case \${@: -1} in
    */identity*) echo 'machine testproject context ready.list core=1.4.0 client=fixture' ;;
    */v0/beads/ready*) echo '{"items":[]}' ;;
    *) exit 1 ;;
  esac
}
. scripts/install-wrapper.sh
`,
        'test',
        String(address.port)
      ],
      { env }
    );
  }
  // Installer preserves an existing dibs on PATH and installs only bdh then.
  const entry = existsSync(join(directory, 'bin', 'dibs')) ? 'dibs' : 'bdh';
  /** @param {string} command
   * @param {string[]} args */
  async function cli(command, ...args) {
    const { stdout } = await run(
      join(directory, 'bin', entry),
      [command, id, ...args],
      { cwd: directory, env }
    );
    return JSON.parse(stdout);
  }
  return {
    directory,
    registry,
    gateway,
    cli,
    rpc,
    base,
    bearer,
    /** @param {string} value */ change(value) {
      status = value;
    }
  };
}

const minio = process.env.DIBS_TEST_MINIO === '1';
const endpoint = minio ? 'http://127.0.0.1:19879' : 'http://127.0.0.1:19877';
function client() {
  return new S3Client({
    endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: 'fixture',
      secretAccessKey: minio
        ? (process.env.DIBS_TEST_MINIO_SECRET ?? '')
        : 'fixture'
    }
  });
}

test('publish verified streams without retaining entire files across transfers', async (t) => {
  const block = Buffer.alloc(65536, 7);
  const size = 32 * 1024 * 1024;
  const digest = createHash('sha256');
  for (let i = 0; i < size; i += block.length) digest.update(block);
  const sha256 = digest.digest('hex');
  const staged = {
    filename: 'large.bin',
    media_type: 'application/octet-stream',
    size,
    sha256,
    complete: true
  };
  const source = {
    file: {
      file_id: 'fixture',
      download_url: 'https://files.example.test/large'
    }
  };
  let overflow = true;
  function* chunks() {
    for (let i = 0; i < size; i += block.length) yield block;
    if (overflow) yield Buffer.of(1);
  }
  t.mock.method(globalThis, 'fetch', () => {
    const data = chunks();
    return new Response(
      new ReadableStream({
        pull(controller) {
          const next = data.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        }
      })
    );
  });
  let published = 0;
  let fail = true;
  const backend = {
    /** @param {unknown} command */
    async send(command) {
      if (command instanceof HeadObjectCommand)
        throw { $metadata: { httpStatusCode: 404 } };
      if (command instanceof GetObjectCommand) return { Body: chunks() };
      if (command instanceof PutObjectCommand) {
        const { Body, ContentLength } = command.input;
        assert.equal(ContentLength, size);
        assert.ok(
          Body &&
            Symbol.asyncIterator in Object(Body) &&
            !Buffer.isBuffer(Body),
          'Stream the verified file to storage instead of holding a full upload in memory'
        );
        const received = createHash('sha256');
        for await (const part of /** @type {AsyncIterable<Uint8Array>} */ (
          Body
        )) {
          assert.ok(part.length < size);
          received.update(part);
        }
        assert.equal(received.digest('hex'), sha256);
        if (fail) throw new Error('transfer interrupted');
        published++;
      }
      return {};
    }
  };
  const store = attachmentStore(
    /** @type {S3Client} */ (/** @type {unknown} */ (backend)),
    'test',
    project,
    ['files.example.test']
  );
  const send = (/** @type {unknown} */ args) =>
    transfer(store, 'actor', id, args);
  await assert.rejects(send(source), /exceeds/);
  overflow = false;
  await assert.rejects(send(staged), /interrupted/);
  fail = false;
  await send(source);
  await send(staged);
  assert.equal(published, 2);
});

test('storage is opt-in and ChatGPT file descriptors require a visible task and trusted host', async (t) => {
  const { rpc, gateway } = await fixture(t);
  assert(!availableTools(gateway, workTools).includes('attach'));
  assert.deepEqual(await rpc('show'), { id, status: 'open' });
  gateway.attachments = attachmentStore(client(), 'fixture', project);
  assert.deepEqual(availableTools(gateway, ['attach', 'get_attachment']), []);
  const tools = await rpc();
  const tool = tools.find(
    /** @param {{name:string}} entry */ (entry) => entry.name === 'attach'
  );
  assert.deepEqual(tool._meta['openai/fileParams'], ['file']);
  const workspaceTools = await rpc(undefined, {}, true);
  const qualified = workspaceTools.find(
    /** @param {{name:string}} entry */ (entry) => entry.name === 'work__attach'
  );
  assert.deepEqual(qualified._meta['openai/fileParams'], ['file']);
  await assert.rejects(
    rpc('attach', { id: 'demo-missing' }, true),
    /Missing task/
  );
  assert.deepEqual(tool.inputSchema.properties.file.required.sort(), [
    'download_url',
    'file_id'
  ]);
  await assert.rejects(
    rpc('attach', {
      file: {
        file_id: 'fixture',
        download_url: 'https://library.example.test/private'
      }
    }),
    /Unapproved/
  );
  await assert.rejects(rpc('attach', { id: 'demo-missing' }), /Missing task/);
  await assert.rejects(rpc('attach', { size: 32 * 1024 * 1024 + 1 }));
  await assert.rejects(rpc('attach', { filename: '../unsafe' }));
});

test(
  'two-client handoff, restart, cleanup and restore against loopback storage',
  { skip: !minio && process.env.DIBS_TEST_MOTO !== '1' },
  async (t) => {
    const s3 = client();
    const Bucket = 'files-' + randomBytes(8).toString('hex');
    await s3.send(new CreateBucketCommand({ Bucket }));
    const { gateway, rpc, cli, directory, change, base, bearer, registry } =
      await fixture(t, true);
    const store = attachmentStore(s3, Bucket, project, ['files.example.test']);
    gateway.attachments = store;
    const photo = 'test photo.jpg';
    const cwd = directory;
    await run(
      'ffmpeg',
      [
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=brown:s=64x64',
        '-frames:v',
        '1',
        '-threads',
        '1',
        photo
      ],
      { cwd }
    );
    const jpeg = await readFile(join(cwd, photo));
    const source = 'https://files.example.test/temporary';
    const realFetch = globalThis.fetch;
    let live = true;
    t.mock.method(
      globalThis,
      'fetch',
      /** @type {typeof fetch} */ (
        async (url, options) => {
          if (String(url) !== source) return realFetch(url, options);
          assert.equal(options?.redirect, 'error');
          return live
            ? new Response(new Uint8Array(jpeg))
            : new Response(null, { status: 403 });
        }
      )
    );
    const file = {
      file_id: 'fixture',
      file_name: photo,
      mime_type: 'image/jpeg',
      download_url: source
    };
    const first = await rpc('attach', { file });
    assert.equal(first.sha256, hash(jpeg));
    assert.equal(first.uploader, 'chat');
    assert.deepEqual(await rpc('attach', { file }), first);
    const { attachment_id } = first;
    // Backdate only signing. Moto does not enforce presigned expiry.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 600000 });
    const previous = await rpc('get_attachment', { attachment_id });
    t.mock.timers.reset();
    assert.equal(
      new URL(previous.download_url).searchParams.get('X-Amz-Expires'),
      '300'
    );
    if (minio) {
      const expired = await realFetch(previous.download_url);
      assert.equal(expired.status, 403);
      assert.match(await expired.text(), /expired/i);
    }
    live = false;
    await assert.rejects(rpc('attach', { file }), /unavailable/);
    const original = await readFile(registry);
    await writeFile(registry, '{}');
    const revoked = await fetch(base + '/tools/get_attachment', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + bearer },
      body: JSON.stringify({ id, attachment_id })
    });
    assert.equal(revoked.status, 401);
    change('closed');
    assert.deepEqual((await cli('list_attachments')).items, [first]);
    change('open');
    gateway.attachments = attachmentStore(client(), Bucket, project);
    await cli('get_attachment', attachment_id, 'fresh file.jpg');
    assert.deepEqual(await readFile(join(cwd, 'fresh file.jpg')), jpeg);
    await writeFile(registry, original);
    const fresh = await rpc('get_attachment', { attachment_id });
    /** @param {string} url */
    const signed = (url) => new URL(url).searchParams.get('X-Amz-Date');
    assert.notEqual(signed(fresh.download_url), signed(previous.download_url));
    await assert.rejects(
      cli('get_attachment', attachment_id, 'fresh file.jpg'),
      /already exists/
    );
    await assert.rejects(
      cli('get_attachment', attachment_id, '../escape'),
      /this directory/
    );
    await assert.rejects(
      rpc('get_attachment', { attachment_id: '0'.repeat(64) }),
      /not found/
    );
    change('deleted');
    await assert.rejects(rpc('list_attachments'), /Missing/);
    change('open');
    const other = attachmentStore(client(), Bucket, 'different');
    assert.deepEqual((await other.list(id, 10)).items, []);
    await assert.rejects(other.get(id, attachment_id), /not found/);
    const invalid = {
      filename: 'bad.log',
      media_type: 'text/plain',
      size: 3,
      sha256: hash('abc')
    };
    const { upload } = await rpc('attach', invalid);
    const form = new FormData();
    for (const [key, value] of Object.entries(upload.fields))
      form.append(key, String(value));
    form.append('file', new Blob(['xyz']), 'blob');
    assert.ok((await fetch(upload.url, { method: 'POST', body: form })).ok);
    await assert.rejects(
      rpc('attach', { ...invalid, complete: true }),
      /mismatch/
    );
    assert.deepEqual((await rpc('list_attachments')).items, [first]);
    assert.deepEqual(await rpc('show'), { id, status: 'open' });
    assert.deepEqual(await rpc('list'), [{ id, status: 'open' }]);
    // Advance only the sweep cutoff. Storage requests must use real time.
    const clock = t.mock.method(
      Date,
      'now',
      () => new Date().getTime() + 90000000,
      { times: 1 }
    );
    assert.equal((await store.reconcile(async () => true, true)).abandoned, 1);
    clock.mock.restore();
    assert.equal(
      (await store.reconcile(async () => false)).orphans[0].attachment_id,
      attachment_id
    );
    assert.deepEqual((await store.get(id, attachment_id)).attachment, first);
    const backup = Bucket + '-restore';
    await s3.send(new CreateBucketCommand({ Bucket: backup }));
    const { Contents } = await s3.send(new ListObjectsV2Command({ Bucket }));
    assert.equal(Contents?.length, 1);
    const Key = Contents?.[0].Key;
    await s3.send(
      new CopyObjectCommand({
        Bucket: backup,
        Key,
        CopySource: Bucket + '/' + Key
      })
    );
    const restored = await attachmentStore(client(), backup, project).get(
      id,
      attachment_id
    );
    assert.equal(
      hash(
        Buffer.from(await (await fetch(restored.download_url)).arrayBuffer())
      ),
      first.sha256
    );
    await run(
      'ffmpeg',
      [
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=1',
        'voice.wav'
      ],
      { cwd }
    );
    await run(
      'ffmpeg',
      [
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=blue:s=64x64:d=1',
        '-threads',
        '1',
        'video.mp4'
      ],
      { cwd }
    );
    await writeFile(join(cwd, 'test.log'), 'synthetic log\n'.repeat(10000));
    await writeFile(join(cwd, 'sheet.csv'), 'value,count\ntest,1\n');
    await run(
      'python3',
      [
        '-c',
        "from PIL import Image; Image.new('RGB',(16,16)).save('test.pdf')"
      ],
      { cwd }
    );
    for (const name of [
      photo,
      'test.pdf',
      'voice.wav',
      'video.mp4',
      'test.log',
      'sheet.csv'
    ]) {
      const item = await cli('attach', name);
      assert.equal(item.uploader, 'machine');
      assert.deepEqual(await cli('attach', name), item);
      const { download_url } = await rpc(
        'get_attachment',
        {
          attachment_id: item.attachment_id
        },
        true
      );
      const bytes = Buffer.from(
        await (await fetch(download_url)).arrayBuffer()
      );
      assert.equal(hash(bytes), item.sha256);
      assert.deepEqual(bytes, await readFile(join(cwd, name)));
    }
    await writeFile(
      join(cwd, photo),
      Buffer.concat([jpeg, Buffer.from('different')])
    );
    const different = await cli('attach', photo);
    assert.notEqual(different.sha256, first.sha256);
    const ids = new Set();
    let cursor;
    do {
      const page = await rpc('list_attachments', { limit: 2, cursor });
      for (const item of page.items) ids.add(item.attachment_id);
      cursor = page.cursor;
    } while (cursor);
    assert.equal(ids.size, 8);
    await writeFile(
      registry,
      JSON.stringify({
        chat: { tools: ['get_attachment'], sha256: hash(bearer) }
      })
    );
    const denied = await fetch(base + '/tools/get_attachment', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + bearer },
      body: JSON.stringify({ id, attachment_id })
    });
    assert.equal(denied.status, 403);
  }
);
