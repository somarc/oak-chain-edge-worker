#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=./edge-worker-common.sh
source "$SCRIPT_DIR/edge-worker-common.sh"

cleanup_stale_pid_file
pid="$(current_pid)"
if is_pid_alive "$pid"; then
  # The proxy's inbound token: OPS_API_AUTH_TOKEN, else the validator token. Fed to curl on stdin, never in argv.
  token="${OPS_API_AUTH_TOKEN:-${OAK_OPS_API_AUTH_TOKEN:-${OPS_UPSTREAM_AUTH_TOKEN:-${OAK_OPS_UPSTREAM_AUTH_TOKEN:-}}}}"
  escaped="$(printf '%s' "$token" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  code="$( { [ -z "$token" ] || printf 'header = "Authorization: Bearer %s"\n' "$escaped"; } \
    | curl -s --config - -o /tmp/oak-edge-worker-status.json -w "%{http_code}" "http://${OPS_MOCK_HOST}:${OPS_MOCK_PORT}/ops/v1/overview" || echo 000)"
  echo "ops-proxy:UP pid=${pid} url=http://${OPS_MOCK_HOST}:${OPS_MOCK_PORT} http=${code} upstream=${OPS_UPSTREAM_BASE} log=${LOG_FILE}"
else
  echo "ops-proxy:DOWN url=http://${OPS_MOCK_HOST}:${OPS_MOCK_PORT} upstream=${OPS_UPSTREAM_BASE} log=${LOG_FILE}"
  exit 1
fi
