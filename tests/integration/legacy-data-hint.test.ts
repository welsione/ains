import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRootApp } from '../../apps/server/src/app.ts';
import { modules as serverModules } from '../../.ains/generated/registry/server.js';
import { resolveAppPaths } from '../../foundation/runtime/server/paths.ts';
import { legacyDataConflictMessage } from '../../foundation/runtime/server/paths.ts';

test('legacy default data directory produces an explicit hint instead of a silent empty database', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-legacy-hint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const legacyDb = path.join(root, 'templates/base/data/demo.sqlite');
  fs.mkdirSync(path.dirname(legacyDb), { recursive: true });
  fs.writeFileSync(legacyDb, 'legacy-placeholder');
  const paths = resolveAppPaths({ appRoot: root, env: {} });
  const message = legacyDataConflictMessage(paths.dbPath, root);
  assert.ok(message && message.includes('DEMO_DB') && message.includes(legacyDb));
  assert.equal(fs.existsSync(paths.dbPath), false);
  await assert.rejects(
    () => buildRootApp({ rootDir: root, modules: serverModules }),
    /历史默认数据目录|DEMO_DB/,
  );
  assert.equal(fs.existsSync(paths.dbPath), false);
});
