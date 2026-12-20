"""Private file transfers for the installed dibs wrapper."""
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import secrets
import ssl
import sys
import urllib.error
import urllib.request

LIMIT = 32 * 1024 * 1024


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(url, data=None, headers=None, ca=None):
    if not url.startswith(("https://", "http://127.0.0.1:")):
        sys.exit("Expected HTTPS.")
    context = ssl.create_default_context(cafile=ca or None)
    client = urllib.request.build_opener(
        NoRedirect(), urllib.request.HTTPSHandler(context=context))
    with client.open(urllib.request.Request(url, data, headers or {}), timeout=60) as response:
        return response.read(LIMIT + 1)


def post_file(upload, data):
    boundary = secrets.token_hex(24)
    parts = []
    for key, value in upload["fields"].items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode())
    parts.extend([f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="blob"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode(),
                  data, f'\r\n--{boundary}--\r\n'.encode()])
    request(upload["url"], b"".join(parts),
            {"Content-Type": "multipart/form-data; boundary=" + boundary})


def main(endpoint, token, project, ca, operation, *args):
    def call(**fields):
        headers = {"Authorization": "Bearer " + Path(token).read_text().strip(),
                   "BD-Project-ID": project, "Content-Type": "application/json"}
        return json.loads(request(endpoint + "/attachments/" + operation,
                                  json.dumps(dict(id=args[0], **fields)).encode(), headers, ca))

    if operation == "attach" and len(args) in (2, 3):
        path = Path(args[1])
        with path.open("rb") as source:
            data = source.read(LIMIT + 1)
        if not 0 < len(data) <= LIMIT:
            sys.exit("Choose a file from 1 byte to 32 MiB.")
        mime = args[2] if len(args) == 3 else mimetypes.guess_type(path.name)[0]
        info = dict(filename=path.name, media_type=mime or "application/octet-stream",
                    size=len(data), sha256=hashlib.sha256(data).hexdigest())
        result = call(**info)
        if "upload" in result:
            post_file(result["upload"], data)
            result = call(complete=True, **info)
    elif operation == "list_attachments" and len(args) in (1, 2):
        result = call(**({"cursor": args[1]} if len(args) == 2 else {}))
    elif operation == "get_attachment" and len(args) == 3:
        output = args[2]
        if output in ("", ".", "..") or "/" in output or "\\" in output:
            sys.exit("Choose a new filename in this directory.")
        reply = call(attachment_id=args[1])
        result = reply["attachment"]
        data = request(reply["download_url"])
        if (len(data) != result["size"] or len(data) > LIMIT or
                hashlib.sha256(data).hexdigest() != result["sha256"]):
            sys.exit("Integrity check failed. No file written.")
        with os.fdopen(os.open(output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as target:
            target.write(data)
    else:
        sys.exit("dibs attach ID FILE [MIME] | list_attachments ID [CURSOR] | get_attachment ID FILE_ID OUTPUT_BASENAME")
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except urllib.error.HTTPError as error:
        sys.exit(f"Transfer failed (HTTP {error.code}). Check grants and retry with the same arguments.")
    except FileExistsError:
        sys.exit("File already exists. Choose a new filename.")
    except (OSError, ValueError, KeyError):
        sys.exit("Transfer failed. Check the file, connection and storage configuration.")
