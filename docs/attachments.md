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
