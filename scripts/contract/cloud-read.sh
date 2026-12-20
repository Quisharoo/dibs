#!/usr/bin/env bash
set -euo pipefail
work=$1
here=$(cd "$(dirname "$0")" && pwd)
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -subj '/CN=localhost' -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout "$work/test.key" -out "$work/test.crt"
NODE_EXTRA_CA_CERTS="$work/test.crt" node "$here/../../hub/cloud-read.contract.js" "$@"
