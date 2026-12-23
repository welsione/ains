#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

port="${E2E_PORT:-8799}"
tmpdir="$(mktemp -d "${TMPDIR:-/tmp}/demo-ui-e2e.XXXXXX")"
export DEMO_DB="${tmpdir}/demo.sqlite"
export DEMO_DATA_DIR="${tmpdir}/data"
export PLATFORM_URL="http://127.0.0.1:${port}"
export DEMO_URL="http://127.0.0.1:${port}"

server_pid=""
worker_pid=""
cleanup() {
  if [[ -n "${worker_pid}" ]]; then kill "${worker_pid}" 2>/dev/null || true; fi
  if [[ -n "${server_pid}" ]]; then kill "${server_pid}" 2>/dev/null || true; fi
  wait "${worker_pid}" 2>/dev/null || true
  wait "${server_pid}" 2>/dev/null || true
  rm -rf "${tmpdir}"
}
trap cleanup EXIT

PORT="${port}" node --import tsx server/src/server.ts > /tmp/demo-ui-server.log 2>&1 &
server_pid=$!

ready=false
for i in $(seq 1 80); do
  if curl -sf "http://127.0.0.1:${port}/api/health" >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 0.2
done
if [[ "${ready}" != "true" ]]; then
  echo "server did not become ready" >&2
  tail -40 /tmp/demo-ui-server.log >&2 || true
  exit 1
fi

node --import tsx server/src/worker.ts > /tmp/demo-ui-worker.log 2>&1 &
worker_pid=$!

if ! node scripts/ui-check.mjs; then
  echo "--- server log ---" >&2
  tail -30 /tmp/demo-ui-server.log >&2 || true
  echo "--- worker log ---" >&2
  tail -40 /tmp/demo-ui-worker.log >&2 || true
  exit 1
fi
