#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
port="${PORT:-8787}"

# Build first so a build error fails fast instead of leaving stale processes.
pnpm exec vite build --config web/vite.config.ts

find_demo_pids() {
  {
    pgrep -f 'server/src/server\.ts' 2>/dev/null || true
    pgrep -f 'server/src/worker\.ts' 2>/dev/null || true
    pgrep -f 'concurrently.*server/src/server\.ts' 2>/dev/null || true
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
    # No listener; still clean orphan workers from this demo directory.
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

  echo "检测到端口 ${port} 上已有旧 demo 实例，先停止旧实例..."
  for pid in $(find_demo_pids); do
    if is_this_demo "${pid}"; then kill "${pid}" 2>/dev/null || true; fi
  done
  if is_this_demo "${existing}"; then kill "${existing}" 2>/dev/null || true; fi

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

echo "Starting platform demo on http://127.0.0.1:${port}"
exec concurrently -k -n server,worker -c blue,green \
  "tsx server/src/server.ts" \
  "tsx server/src/worker.ts"
