import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabaseConnection } from '../../../../../foundation/runtime/server/database.js';
import { ensureProfileSchema } from '../backend/public.js';

test('profile initialization is repeatable without workflow tables', t => {
  const db = openDatabaseConnection(':memory:');
  t.after(() => db.close());
  ensureProfileSchema(db);
  ensureProfileSchema(db);
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  assert.ok(rows.some(row => row.name === 'profiles'));
  assert.ok(!rows.some(row => row.name === 'tasks'));
});
