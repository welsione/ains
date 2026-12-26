#!/usr/bin/env bash
# Verify the distributable platform and a fresh app without local demo sources.
set -euo pipefail
cd "$(dirname "$0")/.."
workdir="$(mktemp -d "${TMPDIR:-/tmp}/ains-public.XXXXXXXX")"
trap 'rm -rf "$workdir"' EXIT

pnpm generate:contracts
pnpm check:contracts
pnpm typecheck
pnpm test:architecture
node --import tsx --test \
  tests/codegen/watch.test.ts \
  tests/integration/a03-modular-allowlists.test.ts \
  tests/integration/clean.test.ts \
  tests/integration/console-s02.test.ts \
  tests/integration/legacy-data-hint.test.ts \
  tests/integration/rapid-module.test.ts \
  tests/integration/rd2-*.test.ts \
  tests/integration/record-test-helper.test.ts
node --test foundation/development/scaffold/test/copy-safety.test.mjs
pnpm build
AINS_LOCAL_KIT="$PWD/dist/local-kit" node --import tsx --test tests/e2e/rd2-web-entry.ts

app="$workdir/contacts-app"
AINS_LOCAL_KIT="$PWD/dist/local-kit" pnpm create:app "$app" --no-examples --no-install
(
  cd "$app"
  pnpm install --frozen-lockfile
  pnpm create:module customer --title 客户管理
  pnpm create:module contacts --title 联系人
  # Exercise the README field change in the disposable application only.
  node --input-type=module -e '
    import fs from "node:fs";
    for (const [id, fields] of Object.entries({
      customer: { city: { type: "string", title: "城市", maxLength: 64 } },
      contacts: { score: { type: "integer", title: "评分" } },
    })) {
      const file = `modules/${id}/contracts/schemas/${id}-input.v1.schema.json`;
      const schema = JSON.parse(fs.readFileSync(file, "utf8"));
      Object.assign(schema.properties, fields);
      fs.writeFileSync(file, JSON.stringify(schema, null, 2) + "\n");
    }
  '
  pnpm context customer
  pnpm generate:contracts
  pnpm verify:module contacts
  pnpm verify | tee "$workdir/verify.log"
  for module in customer contacts; do
    grep -E "^RECORD_UI_PASS .*\"moduleId\":\"$module\"" "$workdir/verify.log" >/dev/null || {
      echo "缺少 $module 业务页面的浏览器验收结果" >&2
      exit 1
    }
  done
)
node --import tsx tests/e2e/rd2-customer-api.mjs "$app"
node tests/e2e/rd2-records-ux.mjs "$app"
node tests/e2e/rd2-numeric.mjs "$app"
node tests/e2e/console-check.mjs "$app" blank
