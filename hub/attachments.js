import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const maxBytes = 32 * 1024 * 1024;
const ttl = 300;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const filename = z
  .string()
  .min(1)
  .max(180)
  .refine(
    (name) =>
      name !== '.' &&
      name !== '..' &&
      !/[\\/]/.test(name) &&
      !/[\p{Cc}\p{Cf}]/u.test(name),
    'Use a plain filename.'
  );
const media_type = z
  .string()
  .max(120)
  .regex(/^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/i);
const details = z.strictObject({
  filename,
  media_type,
  size: z.number().int().min(1).max(maxBytes),
  sha256: digest
});
const record = details.extend({
  id: z.string(),
  attachment_id: digest,
  uploader: z.string(),
  created_at: z.iso.datetime()
});
const settings = z.strictObject({
  endpoint: z.url({ protocol: /^https$/ }),
  region: z.string().min(1),
  bucket: z.string().regex(/^[a-z0-9.-]{3,63}$/),
  credentials: z.strictObject({
    accessKeyId: z.string().min(1),
    secretAccessKey: z.string().min(1)
  }),
  fileHosts: z.array(z.hostname()).default([])
});
/** @param {string|Buffer} bytes */
function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export class AttachmentError extends Error {
  /** @param {number} status
   * @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** @param {string} directory
 * @param {string} project */
export async function loadAttachments(directory, project) {
  const raw = await readFile(join(directory, 'attachments.json'), 'utf8').catch(
    (error) => {
      if (error.code !== 'ENOENT') throw error;
    }
  );
  if (raw === undefined) return;
  let parsed;
  try {
    parsed = settings.safeParse(JSON.parse(raw));
  } catch {
    throw new Error('Invalid attachments.json');
  }
  if (!parsed.success) throw new Error('Invalid attachments.json');
  const { bucket, fileHosts, ...options } = parsed.data;
  return attachmentStore(
    new S3Client({ ...options, forcePathStyle: true }),
    bucket,
    project,
    fileHosts
  );
}

/** @param {unknown} error
 * @param {number} status */
function hasStatus(error, status) {
  return (
    /** @type {{ $metadata?:{httpStatusCode?:number}}} */ (error)?.$metadata
      ?.httpStatusCode === status
  );
}

// Unlink before writing any private bytes. Closing the descriptor (including
// on process exit) releases the file even when a transfer fails mid-stream.
let transferring = false;
/** @typedef {{file: import('node:fs/promises').FileHandle, size:number, sha256:string}} VerifiedFile */
/** @template T
 * @param {AsyncIterable<Uint8Array>} stream
 * @param {number} capacity
 * @param {(body: VerifiedFile) => Promise<T>} consume */
async function spool(stream, capacity, consume) {
  const path = join(tmpdir(), 'dibs-' + randomUUID());
  const file = await open(path, 'wx+', 0o600);
  try {
    await unlink(path);
    const digest = createHash('sha256');
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > capacity)
        throw new AttachmentError(
          400,
          'Attachment exceeds the declared size or 32 MiB.'
        );
      digest.update(chunk);
      await file.writeFile(chunk);
    }
    return await consume({ file, size, sha256: digest.digest('hex') });
  } finally {
    await file.close();
  }
}

/** @param {string|undefined} value */
function decodeRecord(value) {
  return record.parse(
    JSON.parse(Buffer.from(value ?? '', 'base64url').toString())
  );
}

/** @param {S3Client} client
 * @param {string} Bucket
 * @param {string} project
 * @param {string[]} [fileHosts] */
export function attachmentStore(client, Bucket, project, fileHosts = []) {
  /** @param {string} id */
  const prefix = (id) => 'v1/' + project + '/' + hash(id) + '/';
  /** @param {string} id
   * @param {string} attachment_id */
  async function head(id, attachment_id) {
    try {
      const result = await client.send(
        new HeadObjectCommand({ Bucket, Key: prefix(id) + attachment_id })
      );
      const data = decodeRecord(result.Metadata?.record);
      if (
        data.id !== id ||
        data.attachment_id !== attachment_id ||
        data.size !== result.ContentLength
      )
        throw new Error('Invalid attachment record');
      return data;
    } catch (error) {
      if (!hasStatus(error, 404)) throw error;
    }
  }
  /** @param {string} id
   * @param {string} actor
   * @param {z.infer<typeof details>} info
   * @param {boolean} complete
   * @param {VerifiedFile} [bytes] */
  async function attach(id, actor, info, complete, bytes) {
    const attachment_id = hash(
      JSON.stringify([
        actor,
        info.filename,
        info.media_type,
        info.sha256,
        info.size
      ])
    );
    const Key = prefix(id) + attachment_id;
    const stage = 'pending/' + Key;
    const existing = await head(id, attachment_id);
    if (existing) return existing;
    if (!bytes) {
      if (!complete)
        return {
          upload: await createPresignedPost(client, {
            Bucket,
            Key: stage,
            Expires: ttl,
            Conditions: [['content-length-range', info.size, info.size]]
          })
        };
      try {
        const { Body } = await client.send(
          new GetObjectCommand({ Bucket, Key: stage })
        );
        if (!Body) throw new Error();
        return await spool(
          /** @type {AsyncIterable<Uint8Array>} */ (Body),
          info.size,
          publish
        );
      } catch (error) {
        if (hasStatus(error, 404))
          throw new AttachmentError(404, 'Upload missing. Start attach again.');
        throw error;
      }
    }
    return publish(bytes);
    /** @param {VerifiedFile} body */
    async function publish(body) {
      if (body.size !== info.size || body.sha256 !== info.sha256)
        throw new AttachmentError(400, 'Size or SHA-256 mismatch.');
      const data = {
        ...info,
        id,
        attachment_id,
        uploader: actor,
        created_at: new Date().toISOString()
      };
      // Publish metadata and the verified bytes in one conditional write. A
      // concurrent repeat reads the winner's timestamp. No copy from a mutable key.
      try {
        await client.send(
          new PutObjectCommand({
            Bucket,
            Key,
            Body: body.file.createReadStream({ start: 0, autoClose: false }),
            ContentLength: body.size,
            IfNoneMatch: '*',
            ContentType: 'application/octet-stream',
            ContentDisposition: 'attachment',
            CacheControl: 'private, no-store',
            ChecksumSHA256: Buffer.from(info.sha256, 'hex').toString('base64'),
            Metadata: {
              record: Buffer.from(JSON.stringify(data)).toString('base64url')
            }
          })
        );
      } catch (error) {
        if (!hasStatus(error, 412)) throw error;
        const winner = await head(id, attachment_id);
        if (!winner) throw error;
        return winner;
      }
      if (complete)
        await client
          .send(new DeleteObjectCommand({ Bucket, Key: stage }))
          .catch(() => {
            /* Lifecycle expires abandoned staging objects. */
          });
      return data;
    }
  }
  return {
    attach,
    fileHosts,
    // Offline operator sweep. A missing task can reflect a partial restore,
    // so only report committed objects. Staging is never a durable reference.
    /** @param {(id:string)=>Promise<boolean>} exists
     * @param {boolean} [clean] */
    async reconcile(exists, clean = false) {
      const cutoff = Date.now() - 86400000;
      const orphans = [];
      let abandoned = 0;
      for (const staging of [false, true]) {
        const Prefix = (staging ? 'pending/' : '') + 'v1/' + project + '/';
        /** @type {string|undefined} */
        let ContinuationToken;
        do {
          const page = await client.send(
            new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken })
          );
          for (const { Key, LastModified } of page.Contents ?? []) {
            if (
              !Key?.startsWith(Prefix) ||
              !/^([a-f0-9]{64})\/[a-f0-9]{64}$/.test(Key.slice(Prefix.length))
            )
              continue;
            if (staging) {
              if (!LastModified || LastModified.getTime() > cutoff) continue;
              abandoned++;
              if (clean)
                await client.send(new DeleteObjectCommand({ Bucket, Key }));
            } else {
              const response = await client.send(
                new HeadObjectCommand({ Bucket, Key })
              );
              const item = decodeRecord(response.Metadata?.record);
              if (prefix(item.id) + item.attachment_id !== Key)
                throw new Error('Invalid attachment key');
              if (!(await exists(item.id)))
                orphans.push({
                  id: item.id,
                  attachment_id: item.attachment_id
                });
            }
          }
          ContinuationToken = page.NextContinuationToken;
        } while (ContinuationToken);
      }
      return { abandoned, orphans };
    },
    /** @param {string} id
     * @param {number} limit
     * @param {string} [cursor] */
    async list(id, limit, cursor) {
      const Prefix = prefix(id);
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket,
          Prefix,
          MaxKeys: limit,
          StartAfter: cursor ? Prefix + cursor : undefined
        })
      );
      const items = await Promise.all(
        (page.Contents ?? []).map(async (entry) => {
          const item = await head(
            id,
            digest.parse(entry.Key?.slice(Prefix.length))
          );
          if (!item) throw new Error('Attachment changed during listing');
          return item;
        })
      );
      return {
        items,
        cursor: page.IsTruncated ? items.at(-1)?.attachment_id : undefined
      };
    },
    /** @param {string} id
     * @param {string} attachment_id */
    async get(id, attachment_id) {
      const attachment = await head(id, attachment_id);
      if (!attachment) throw new AttachmentError(404, 'Attachment not found.');
      return {
        attachment,
        download_url: await getSignedUrl(
          client,
          new GetObjectCommand({ Bucket, Key: prefix(id) + attachment_id }),
          { expiresIn: ttl }
        )
      };
    }
  };
}

export const attachmentInputs = {
  attach: {
    file: z
      .strictObject({
        file_id: z.string().min(1),
        download_url: z.string().max(8192),
        file_name: z.string().optional(),
        mime_type: z.string().optional()
      })
      .optional(),
    ...details.partial().shape,
    complete: z.boolean().optional()
  },
  list_attachments: {
    limit: z.number().int().min(1).max(25).optional(),
    cursor: digest.optional()
  },
  get_attachment: { attachment_id: digest }
};

/** @param {ReturnType<typeof attachmentStore>} store
 * @param {string} actor
 * @param {string} id
 * @param {unknown} args */
export async function upload(store, actor, id, args) {
  const { file, complete, ...info } = z
    .strictObject(attachmentInputs.attach)
    .parse(args);
  if (!file && !complete)
    return store.attach(id, actor, details.parse(info), false);
  if (transferring)
    throw new AttachmentError(
      429,
      'Gateway is processing another file. Retry shortly.'
    );
  transferring = true;
  try {
    if (file) {
      if (
        complete !== undefined ||
        info.size !== undefined ||
        info.sha256 !== undefined
      )
        throw new AttachmentError(
          400,
          'Use either file or the signed upload protocol.'
        );
      const name = filename.parse(
        info.filename ?? file.file_name ?? 'attachment'
      );
      const type = media_type.parse(
        info.media_type ?? file.mime_type ?? 'application/octet-stream'
      );
      const url = URL.parse(file.download_url);
      if (
        !url ||
        url.protocol !== 'https:' ||
        url.port ||
        url.username ||
        url.password ||
        !store.fileHosts.includes(url.hostname)
      )
        throw new AttachmentError(
          400,
          'Unapproved file host. Use dibs attach with a local file.'
        );
      const response = await fetch(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: { 'accept-encoding': 'identity' }
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new AttachmentError(
          400,
          'File unavailable. Select it again or use dibs attach.'
        );
      }
      if (
        response.headers.get('content-encoding') &&
        !['identity'].includes(response.headers.get('content-encoding') ?? '')
      ) {
        await response.body.cancel();
        throw new AttachmentError(
          400,
          'Encoded download refused. Use dibs attach.'
        );
      }
      return await spool(
        /** @type {AsyncIterable<Uint8Array>} */ (response.body),
        maxBytes,
        (bytes) =>
          store.attach(
            id,
            actor,
            details.parse({
              filename: name,
              media_type: type,
              size: bytes.size,
              sha256: bytes.sha256
            }),
            false,
            bytes
          )
      );
    }
    return await store.attach(id, actor, details.parse(info), true);
  } finally {
    transferring = false;
  }
}
