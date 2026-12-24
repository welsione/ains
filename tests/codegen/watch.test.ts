import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkContracts } from '../../foundation/development/generators/contracts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../../foundation/development/generators/contracts-cli.mjs');

function writeJson(root: string, relative: string, value: unknown): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function waitFor(label: string, predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`timeout waiting for ${label}`);
}

test('watch mode regenerates on valid contract edits, reports located errors and recovers without losing last good output', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-watch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeJson(root, 'modules/alpha/module.json', { id: 'alpha', requires: [] });
  writeJson(root, 'modules/alpha/contracts/schemas/widget.v1.schema.json', {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'https://watch.local/schemas/widget.v1.json',
    title: 'WidgetV1',
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string' } },
  });
  writeJson(root, 'modules/alpha/contracts/capabilities/demo.ping.v1.json', {
    key: 'demo.ping',
    version: 1,
    inputSchema: { type: 'object', properties: { x: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { y: { type: 'string' } } },
  });

  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, [cli, 'watch'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(resolve, 1500);
      });
    }
  });

  const generatedFile = path.join(root, '.ains/generated/modules/alpha/contracts/widget/v1.ts');
  await waitFor('initial generation', () => fs.existsSync(generatedFile));
  assert.ok(fs.readFileSync(generatedFile, 'utf8').includes('id: string;'));

  // Edit a valid field: generated types update.
  writeJson(root, 'modules/alpha/contracts/schemas/widget.v1.schema.json', {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'https://watch.local/schemas/widget.v1.json',
    title: 'WidgetV1',
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string' }, label: { type: 'string' } },
  });
  await waitFor('type update after valid edit', () =>
    fs.readFileSync(generatedFile, 'utf8').includes('label?: string;'),
  );
  const goodContent = fs.readFileSync(generatedFile, 'utf8');

  // Break a capability definition: error is located and previous output stays intact.
  const broken = path.join(root, 'modules/alpha/contracts/capabilities/broken.v1.json');
  fs.writeFileSync(broken, '{ not valid json');
  await waitFor('located generation error', () =>
    stderr.includes('generation failed') &&
    stderr.includes('modules/alpha/contracts/capabilities/broken.v1.json'),
  );
  assert.equal(fs.readFileSync(generatedFile, 'utf8'), goodContent);
  assert.throws(
    () =>
      checkContracts({
        rootDir: root,
        moduleRoots: ['modules'],
        enabled: ['alpha'],
        outDir: '.ains/generated',
        manifestFile: '.ains/manifests/contracts.json',
      }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes('modules/alpha/contracts/capabilities/broken.v1.json'),
  );

  // Fix the invalid definition: watcher regenerates and a clean check succeeds.
  fs.rmSync(broken);
  await waitFor('recovery generation', () =>
    (stdout.match(/Generated \d+ contract files/g) ?? []).length >= 3,
  );
  const clean = checkContracts({
    rootDir: root,
    moduleRoots: ['modules'],
    enabled: ['alpha'],
    outDir: '.ains/generated',
    manifestFile: '.ains/manifests/contracts.json',
  });
  assert.equal(clean.ok, true, JSON.stringify(clean.issues));
  assert.equal(fs.readFileSync(generatedFile, 'utf8'), goodContent);
});
