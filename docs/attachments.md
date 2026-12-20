# Private attachment setup and transfer contract

Task spaces use `attach`, `list_attachments` and `get_attachment`. Grant each
operation separately alongside `show`. Use the space prefix in workspace MCP
(e.g. `work__attach`) or POST JSON to `/tools/attach` on the private automation
listener (prefix the path with `/<space>` outside work). Every call checks the
current grant and loads the exact bead. Ordinary reads never load files.

## Transfer examples

1. Call attach with
   `{"id":"demo-abc12","filename":"site log.txt","media_type":"text/plain","size":3,"sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}`.
   The response contains `upload` with `url` and `fields`. POST those form
   fields followed by the binary `file` part (here the three bytes abc) to that
   URL within five minutes. Never forward the Dibs bearer. Repeat attach with
   the same input plus `"complete":true`. Only a verified upload returns
   metadata.
2. Example result (IDs abbreviated here and below)
   `{"id":"demo-abc12","attachment_id":"c5…","filename":"site log.txt","media_type":"text/plain","size":3,"sha256":"ba78…","uploader":"client","created_at":"2026-01-01T00:00:00.000Z"}`.
   Identical retries by one actor return this record directly, even on step one.
   Changing the bytes or filename produces a different ID.
3. list_attachments `{"id":"demo-abc12","limit":10}` returns
   `{"items":[…],"cursor":"c5…"}`. Pass the last cursor until omitted. Pages are
   ordered by attachment ID, default 10, maximum 25. Restart pagination to
   include concurrent additions before the cursor.
4. get_attachment `{"id":"demo-abc12","attachment_id":"c5…"}` returns
   `{"attachment":{…},"download_url":"…"}`. GET immediately and verify SHA-256.
   Signed URLs and forms are bearer capabilities. Keep them out of comments and
   logs. They expire after five minutes even if the session has ended.
   Revocation blocks new calls immediately. Existing capabilities last until
   expiry.

Files are opaque, 1 byte to 32 MiB. Use a basename up to 180 characters and a
MIME type without parameters. Invalid input or checksum gives 400, missing
bead/object 404, missing scope 403 or hidden tool, unavailable storage 503. On
expired POST or missing staging data restart step one. On expired GET request a
fresh URL. Never retry by changing the bead.

## Client capabilities

ChatGPT hosts supporting
[file inputs](https://developers.openai.com/plugins/reference) can supply `file`
on attach alongside the bead ID. The host supplies `file_id`, `download_url`,
optionally `file_name` and `mime_type`. Dibs copies bytes during that call. A
Library page, sandbox path or opaque ID alone cannot transfer them. A tool-only
host without file inputs needs the authenticated CLI or form flow. Generic MCP
and HTTP clients can use the same form and GET protocol. Text-only agents can
inspect metadata and ask a file-capable client to perform the transfer.
Cloud-read is show-only, item boards and notification channels have no
attachment operations.

## Enable private storage

Use a dedicated **private**, versioned, encrypted general-purpose bucket. Block
all public access and disable ACLs. Require TLS, path-style SigV4, presigned
form POST with length conditions, conditional PUT, SHA-256 checksums,
ListObjectsV2 with StartAfter and signed GET. The endpoint must be reachable
from both the gateway and transferring clients. Set a quota and alerts. Grant
the service ListBucket and GetObject/PutObject within `v1/` and `pending/v1/`,
DeleteObject only within `pending/v1/`. Expire pending objects after one day,
including noncurrent versions according to backup policy. Never apply this rule
to committed objects.

Place `attachments.json` in BEADS_CONFIG_DIR with mode 0600, restart the
gateways and reapprove only the required tools. Omit the file to disable. Use
placeholders below only as a shape. Keep credentials outside the repo.

```json
{
  "endpoint": "https://objects.example.test",
  "region": "region",
  "bucket": "private-files",
  "credentials": { "accessKeyId": "REPLACE", "secretAccessKey": "REPLACE" },
  "fileHosts": []
}
```

For native chat import, add only verified, dedicated provider download hostnames
to fileHosts. Every granted uploader can cause a GET to any path there. Restrict
outbound access to public provider addresses at the network boundary. Redirects
and arbitrary URLs are refused. Leave empty when the host cannot be verified. No
credential or source URL is saved with the file.

The installed machine needs issues.get alongside attachment operations. Custom
spaces require show and those tools in both the definition and grant.

```sh
dibs attach demo-abc12 'test photo.jpg' image/jpeg
dibs list_attachments demo-abc12
dibs get_attachment demo-abc12 "$attachment_id" 'local copy.jpg'
```

## Retention and recovery

No Dolt migration is needed. The first upload starts the v1 namespace. Each key
is v1/project-UUID/SHA256(bead-ID)/attachment-ID. S3 user metadata `record`
holds base64url JSON. Closing or reopening leaves it intact. Deleting a task
hides the files and retains them for recovery. Never reuse task IDs within a
project. With uploads paused and the core running, run
`node hub/check-attachments.js` as the service user with BEADS_CONFIG_DIR set.
Review the report privately. Repeat with `--clean-pending` to remove only
staging keys older than 24 hours. Verify reported orphans against backups,
retention and legal holds before an operator purges specific keys and versions
with a separate privileged identity. The gateway cannot purge committed files.

Dolt snapshots exclude S3. At each snapshot pause writes, back up v1/ to
independent encrypted private storage preserving keys, versions, user metadata,
content headers and checksums, and record the matching project UUIDs and Dolt
snapshot. Protect encryption keys separately. To restore, keep writes paused,
restore Dolt and original project IDs, restore the matching objects and headers,
then audit, list and retrieve by ID and compare SHA-256 before resuming writes.
A missing object disappears from listings. Use the backup inventory to locate
its key and restore a verified version. Never replace missing content with an
expired source link.

## Local two-client drill

Install FFmpeg, OpenSSL, Pillow and Moto with its server extra in an isolated
test environment. Start a disposable emulator with
`moto_server -H 127.0.0.1 -p 19877`. In another shell run
`DIBS_TEST_MOTO=1 node --test hub/attachments.spec.js`. The test uses temporary
machine credentials, a generated CLI wrapper and a loopback MCP gateway with a
simulated task backend. It imports a synthetic JPEG via a simulated ChatGPT
download, revokes the source credential and retrieves it via the CLI. The
reverse path covers JPEG, PDF, WAV, MP4, log and CSV. It compares SHA-256,
backdates a signed link, checks a fresh signature, sweeps abandoned staging and
restores a copy to a second bucket. Moto does not prove provider enforcement of
expiry or bucket policy. For a second drill with expiry enforcement, start an
isolated MinIO instance on loopback port 19879 with a disposable data directory,
browser disabled, user `fixture` and a random test-only password. Set
`DIBS_TEST_MINIO_SECRET` to that password in the test shell and run
`DIBS_TEST_MINIO=1 node --test hub/attachments.spec.js`. The test requires a 403
expiry response for the backdated URL and verifies a fresh download. Never use
production credentials or data. Live ChatGPT file selection and provider access
still need an approved test deployment. Check the actual file host and grant
before enabling import.

The gateway processes one upload at a time. Retry HTTP 429 with backoff. Provide
32 MiB of private temporary disk space per gateway on a filesystem that supports
unlinking open files. The gateway unlinks the file before writing bytes,
verifies the size and checksum, then streams from the same descriptor to
storage. Closing the descriptor releases the space, including on process exit.
Check service and slice memory limits under load, including filesystem cache,
SDK and network buffers.
