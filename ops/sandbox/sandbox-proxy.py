#!/usr/bin/env python3
"""The only way out of a dispatch worker container (hub-uzp4x).

An HTTP CONNECT proxy that tunnels port 443 to the hostnames in ALLOW_HOSTS
(comma-separated, exact match) and refuses everything else, including any name
that resolves to a private, loopback or link-local address, so a worker cannot
use an allowed name to reach the host or another container."""

import ipaddress
import os
import socket
import socketserver
import threading

ALLOWED = {h.strip().lower() for h in os.environ.get("ALLOW_HOSTS", "").split(",") if h.strip()}


def target(line):
    """(host, port) for a `CONNECT host:443 HTTP/1.1` line, else None."""
    parts = line.split()
    if len(parts) != 3 or parts[0] != "CONNECT":
        return None
    host, _, port = parts[1].rpartition(":")
    host = host.lower().rstrip(".")
    if port != "443" or host not in ALLOWED:
        return None
    return host, 443


def public_address(host, resolve=socket.getaddrinfo):
    for family, _, _, _, addr in resolve(host, 443, type=socket.SOCK_STREAM):
        if family in (socket.AF_INET, socket.AF_INET6) and ipaddress.ip_address(addr[0]).is_global:
            return addr
    return None


def pump(source, sink):
    try:
        while data := source.recv(65536):
            sink.sendall(data)
    except OSError:
        pass
    finally:
        for sock in (source, sink):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        line = self.rfile.readline(2048).decode("latin-1")
        while self.rfile.readline(2048).strip():  # discard the request headers
            pass
        found = target(line)
        try:
            addr = public_address(found[0]) if found else None
            upstream = socket.create_connection(addr[:2], timeout=30) if addr else None
        except OSError:
            upstream = None
        if upstream is None:
            self.wfile.write(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
            return
        self.wfile.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
        self.wfile.flush()
        threading.Thread(target=pump, args=(upstream, self.connection), daemon=True).start()
        pump(self.connection, upstream)


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    Server(("0.0.0.0", 3128), Handler).serve_forever()
