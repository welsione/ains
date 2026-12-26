#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
port="${PORT:-8787}"

node vendor/ains/tools/contracts-cli.mjs generate
pnpm exec vite build --config apps/web/vite.config.ts

find_demo_pids() {
  {
    pgrep -f 'apps/server/src/main\.ts' 2>/dev/null || true
    pgrep -f 'apps/worker/src/main\.ts' 2>/dev/null || true
    pgrep -f 'concurrently.*apps/server/src/main\.ts' 2>/dev/null || true
  } | sort -u
}

is_this_demo() {
  local pid="$1"
  local cwd
  cwd="$(lsof -a -p "${pid}" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1 || true)"
  [[ "${cwd}" == "${PWD}" || "${cwd}" == "${PWD}/"* ]]
}

stop_stale_demo() {
  local existing
  existing="$(lsof -ti "tcp:${port}" -sTCP:LISTEN 2>/dev/null | head -1 || true)"
  if [[ -z "${existing}" ]]; then
    for pid in $(find_demo_pids); do
      if is_this_demo "${pid}"; then kill "${pid}" 2>/dev/null || true; fi
    done
    return 0
  fi

  if ! curl -sf "http://127.0.0.1:${port}/api/health" 2>/dev/null | grep -q 'platform-demo'; then
    echo "端口 ${port} 被其他进程占用：" >&2
    ps -p "${existing}" -o pid,command >&2 || true
    echo "请先释放端口，或用 PORT=8788 pnpm demo 指定其他端口。" >&2
    exit 1
  fi

  if ! is_this_demo "${existing}"; then
    echo "端口 ${port} 上的 demo 属于其他项目目录，本脚本不会终止它：" >&2
    exit 1
  fi

  echo "检测到端口 ${port} 上已有当前项目的旧 demo 实例，先停止旧实例..."
  for pid in $(find_demo_pids); do
    if is_this_demo "${pid}"; then kill "${pid}" 2>/dev/null || true; fi
  done
  for _ in $(seq 1 40); do
    if [[ -z "$(lsof -ti "tcp:${port}" -sTCP:LISTEN 2>/dev/null || true)" ]]; then
      return 0
    fi
    sleep 0.1
  done
  echo "旧 demo 未能在预期时间内退出，请手动检查端口 ${port}。" >&2
  exit 1
}

stop_stale_demo

export PORT="${port}"
export PLATFORM_URL="http://127.0.0.1:${port}"
export AINS_AUTH_SECRET="${AINS_AUTH_SECRET:-$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')}"

echo "Starting AINS app demo on http://127.0.0.1:${port}"
if node -e "process.exit(require('./.ains/manifests/modules.json').modules.some(m => m.entries.workers) ? 1 : 0)"; then
  exec node --import tsx apps/server/src/main.ts
fi
worker_token="${AINS_WORKER_TOKEN:-$(node -e '
const { createHmac } = require("node:crypto");
const secret = process.env.AINS_AUTH_SECRET;
const nowSec = Math.floor(Date.now() / 1000);
const claims = {
  sub: process.env.WORKER_PRINCIPAL || "local-worker",
  principalId: process.env.WORKER_PRINCIPAL || "local-worker",
  tenantId: process.env.AINS_TENANT_ID || process.env.DEMO_TENANT_ID || "demo-tenant",
  appId: process.env.AINS_APP_ID || process.env.DEMO_APP_ID || "demo-app",
  roles: ["worker"],
  releases: [process.env.AINS_RELEASE_ID || "local-build"],
  iat: nowSec,
  exp: nowSec + 24 * 60 * 60,
};
const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
const input = "ains1." + payload;
const sig = createHmac("sha256", secret).update(input).digest("base64url");
console.log(input + "." + sig);
')}"
exec pnpm exec concurrently -k -n server,worker -c blue,green \
  "node --import tsx apps/server/src/main.ts" \
  "env -u AINS_AUTH_SECRET AINS_WORKER_TOKEN=${worker_token} node --import tsx apps/worker/src/main.ts"
