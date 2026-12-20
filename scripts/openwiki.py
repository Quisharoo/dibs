"""Line-oriented client for coding agents without a registered OpenWiki MCP server.

Run from the repository root with OpenWiki on PATH. Keep stdin open for a run.
Each input is ["begin", {"mode":"update"}] or another tool suffix and arguments.
"""
import json
import subprocess
import sys
from pathlib import Path


def rpc(server, request_id, method, params):
    message = {"jsonrpc": "2.0", "method": method, "params": params}
    if request_id is not None:
        message["id"] = request_id
    print(json.dumps(message), file=server.stdin, flush=True)
    if request_id is None:
        return
    for line in server.stdout:
        reply = json.loads(line)
        if reply.get("id") == request_id:
            if "error" in reply:
                raise RuntimeError(reply["error"])
            return reply["result"]
    raise RuntimeError("OpenWiki exited before replying")


def main():
    root = subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip()
    if Path(root) != Path.cwd():
        sys.exit("Run from the worktree root")
    with subprocess.Popen(
        ["openwiki", "mcp", "--host", "codex"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    ) as server:
        rpc(server, 1, "initialize", {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "dibs-docs", "version": "1"},
        })
        rpc(server, None, "notifications/initialized", {})
        for number, line in enumerate(sys.stdin, 2):
            name, args = json.loads(line)
            if name == "schema":
                tools = rpc(server, number, "tools/list", {})["tools"]
                print(json.dumps({t["name"]: t["inputSchema"] for t in tools}), flush=True)
                continue
            if name == "begin":
                args["root"] = root
            result = rpc(server, number, "tools/call", {
                "name": "openwiki_" + name, "arguments": args,
            })
            print(result["content"][0]["text"], flush=True)


if __name__ == "__main__":
    main()
