#!/usr/bin/env bash
# Verify the distributable platform and a fresh app without local demo sources.
set -euo pipefail
cd "$(dirname "$0")/.."
workdir="$(mktemp -d "${TMPDIR:-/tmp}/ains-public.XXXXXXXX")"
trap 'rm -rf "$workdir"' EXIT

pnpm generate:contracts
pnpm check:contracts
pnpm typecheck:web
pnpm typecheck:server
pnpm typecheck:worker
node --import tsx --test tests/architecture/{foundation-runtime,module-manifest}.test.ts \
  tests/codegen/watch.test.ts tests/integration/{clean,legacy-data-hint,rapid-module}.test.ts
node --test foundation/development/scaffold/test/copy-safety.test.mjs
pnpm build

app="$workdir/contacts-app"
AINS_LOCAL_KIT="$PWD/dist/local-kit" pnpm create:app "$app" --no-examples --no-install
(
  cd "$app"
  pnpm install --frozen-lockfile
  pnpm create:module contacts --title 联系人
  pnpm verify:module contacts
  pnpm verify
)
node tests/e2e/console-check.mjs "$app" blank
