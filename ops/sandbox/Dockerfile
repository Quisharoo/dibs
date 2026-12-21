# Dispatch worker image (hub-uzp4x). Build on the dispatch Mac:
#   docker build -t dibs-worker:1 ops/sandbox
# Holds the tools a repo's checks use (node, python, git, bun) plus Codex. It
# carries no credentials: the worker's login is mounted per run.
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 git ca-certificates make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --no-audit --no-fund @openai/codex@0.179.0 bun
COPY sandbox-proxy.py /opt/sandbox-proxy.py
