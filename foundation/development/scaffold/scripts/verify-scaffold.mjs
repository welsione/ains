import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '../../../..');
const cli = path.join(scriptDir, '../bin/create-ains-app.mjs');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-scaffold-smoke-'));
const target = path.join(tempRoot, 'scaffold-smoke');
const reportDir = path.join(repoRoot, 'artifacts');
const reportFile = path.join(reportDir, 'scaffold-verify.json');
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} exited with ${result.status}\n${result.stdout.slice(-3000)}\n${result.stderr.slice(-2000)}`,
    );
  }
  return result.stdout;
}

const report = { generatedAt: new Date().toISOString(), targetName: 'scaffold-smoke' };
try {
  console.log('[scaffold-smoke] building local kit');
  run(process.execPath, [path.join(repoRoot, 'foundation/development/generators/contracts-cli.mjs'), 'generate'], repoRoot);
  run(process.execPath, [path.join(repoRoot, 'foundation/development/generators/build.mjs'), 'local-kit'], repoRoot);

  console.log('[scaffold-smoke] checking invalid Web entries and missing record pages');
  report.webEntry = run(process.execPath, ['--import', 'tsx', '--test', 'tests/e2e/rd2-web-entry.ts'], repoRoot, {
    ...process.env, AINS_LOCAL_KIT: path.join(repoRoot, 'dist/local-kit'),
  }).trim();

  console.log(`[scaffold-smoke] generating ${target}`);
  run(
    process.execPath,
    [cli, target, '--name', 'scaffold-smoke', '--title', 'Scaffold Smoke', '--no-install'],
    repoRoot,
  );

  const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'scaffold-smoke');
  assert.match(fs.readFileSync(path.join(target, 'README.md'), 'utf8'), /^# Scaffold Smoke/);
  assert.equal(fs.existsSync(path.join(target, 'vendor/ains/kit-manifest.json')), true);
  assert.equal(fs.existsSync(path.join(target, 'modules/orders/module.json')), true);
  assert.equal(fs.existsSync(path.join(target, 'modules/profile/module.json')), true);

  // Spaces and Chinese characters in target paths are supported; --no-install preserves installable sources.
  const unicodeTarget = path.join(tempRoot, '空间 目录', '应用 示例');
  run(process.execPath, [cli, unicodeTarget, '--title', '空间 "应用"', '--no-install'], repoRoot);
  const unicodePkg = JSON.parse(fs.readFileSync(path.join(unicodeTarget, 'package.json'), 'utf8'));
  assert.equal(unicodePkg.name, 'ai-native-app');
  assert.equal(fs.existsSync(path.join(unicodeTarget, 'vendor/ains/kit-manifest.json')), true);
  assert.equal(fs.existsSync(path.join(unicodeTarget, 'modules/orders/module.json')), true);
  assert.equal(fs.existsSync(path.join(unicodeTarget, 'node_modules')), false);
  assert.match(fs.readFileSync(path.join(unicodeTarget, 'apps/web/index.html'), 'utf8'), /<title>空间 &quot;应用&quot;<\/title>/);
  report.unicodeTarget = 'passed';

  // Modifying one order contract in the generated project regenerates locally without touching the platform repo.
  const rootSchema = path.join(repoRoot, 'examples/order-analysis/modules/orders/contracts/schemas/analyze-completed.schema.json');
  const rootSchemaHash = fs.readFileSync(rootSchema, 'utf8');
  const projectSchema = path.join(target, 'modules/orders/contracts/schemas/analyze-completed.schema.json');
  const schema = JSON.parse(fs.readFileSync(projectSchema, 'utf8'));
  schema.properties.summary.description = 'Scaffold local contract edit marker';
  fs.writeFileSync(projectSchema, `${JSON.stringify(schema, null, 2)}\n`);

  console.log('[scaffold-smoke] installing generated app dependencies');
  run(pnpm, ['install', '--frozen-lockfile', '--prefer-offline'], target);

  console.log('[scaffold-smoke] regenerating modified project contract');
  run(pnpm, ['generate:contracts'], target);
  const generatedType = fs.readFileSync(
    path.join(target, '.ains/generated/modules/orders/contracts/analyze-completed.ts'),
    'utf8',
  );
  assert.match(generatedType, /Scaffold local contract edit marker/);
  assert.equal(fs.readFileSync(rootSchema, 'utf8'), rootSchemaHash, 'platform example contract must stay unchanged');
  report.contractRegeneration = 'passed';

  console.log('[scaffold-smoke] adding a business module and checking local regeneration');
  run(pnpm, ['create:module', 'customer', '--title', '客户管理'], target);
  assert.match(run(pnpm, ['context', 'customer'], target), /customer-input\.v1/);
  const customerDir = path.join(target, 'modules/customer');
  const entry = path.join(customerDir, 'backend/public.ts');
  fs.appendFileSync(entry, '\n// hand-written extension\n');
  const modelFile = path.join(customerDir, 'contracts/schemas/customer-input.v1.schema.json');
  const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
  model.properties.city = { type: 'string', title: '城市', maxLength: 64 };
  fs.writeFileSync(modelFile, JSON.stringify(model, null, 2));
  assert.throws(() => run(pnpm, ['create:module', 'customer'], target), /模块已存在/);
  run(pnpm, ['test:module', 'customer'], target);
  assert.match(fs.readFileSync(entry, 'utf8'), /hand-written extension/);
  assert.match(fs.readFileSync(path.join(target, '.ains/generated/modules/customer/contracts/customer-input/v1.ts'), 'utf8'), /city\?: string/);
  report.customerModule = 'passed';

  console.log('[scaffold-smoke] verifying generated app core (no browser)');
  report.verifyCoreOutput = run(pnpm, ['verify:core'], target).slice(-1500);
  report.verifyCore = 'passed';

  console.log('[scaffold-smoke] verifying generated app in browser');
  report.uiOutput = run(pnpm, ['test:ui'], target, { ...process.env, AINS_VERIFY_CUSTOMER: '1' }).slice(-1500);
  assert.match(report.uiOutput, /CUSTOMER_UI_PASS/);
  assert.match(report.uiOutput, /RECORD_UI_PASS .*"moduleId":"customer"/);
  report.recordsUX = run(process.execPath, ['tests/e2e/rd2-records-ux.mjs', target], repoRoot).trim();
  report.ui = 'passed';
  console.log('[scaffold-smoke] verifying independent app without examples');
  report.exampleConsole = run(process.execPath, [path.join(repoRoot, 'tests/e2e/console-check.mjs'), target, 'example'], repoRoot).trim();
  const blank = path.join(tempRoot, 'no-examples');
  run(process.execPath, [cli, blank, '--no-examples', '--no-install'], repoRoot);
  assert.deepEqual(fs.readdirSync(path.join(blank, 'modules')), ['.gitkeep']);
  run(pnpm, ['install', '--frozen-lockfile', '--prefer-offline'], blank);
  run(pnpm, ['create:module', 'contacts', '--title', '联系人'], blank);
  const contactsFile = path.join(blank, 'modules/contacts/contracts/schemas/contacts-input.v1.schema.json');
  const contacts = JSON.parse(fs.readFileSync(contactsFile, 'utf8'));
  contacts.properties.score = { type: 'integer', title: '评分' };
  fs.writeFileSync(contactsFile, JSON.stringify(contacts, null, 2));
  const blankVerify = run(pnpm, ['verify'], blank);
  assert.match(blankVerify, /APP_API_PASS/);
  assert.match(blankVerify, /APP_UI_PASS/);
  assert.match(blankVerify, /contacts: CRUD/);
  assert.match(blankVerify, /RECORD_UI_PASS .*"moduleId":"contacts"/);
  report.numeric = run(process.execPath, ['tests/e2e/rd2-numeric.mjs', blank], repoRoot).trim();
  report.blankConsole = run(process.execPath, [path.join(repoRoot, 'tests/e2e/console-check.mjs'), blank, 'blank'], repoRoot).trim();
  report.noExamples = 'passed';
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`✔ scaffold smoke passed: generated app installs, regenerates contracts, verifies core and browser UI (report: ${path.relative(repoRoot, reportFile)})`);
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  console.error('✖ scaffold smoke failed:', report.error);
  process.exitCode = 1;
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
