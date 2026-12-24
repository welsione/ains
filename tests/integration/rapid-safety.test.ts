import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import test from 'node:test';

function project(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-safety-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'project');
  fs.mkdirSync(path.join(root, 'modules/a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'modules/a/module.json'), '{"id":"a"}');
  return root;
}

function run(root: string, script: string) {
  return spawnSync(process.execPath, [path.resolve('foundation/development', script)], { cwd: root, encoding: 'utf8' });
}

test('generation rejects unsafe output roots before touching a sibling or project sources', t => {
  const root = project(t);
  const outside = path.resolve(root, '../outside');
  fs.mkdirSync(path.join(outside, 'modules'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'modules/keep'), 'keep');
  for (const generatedDir of ['../outside', '.', outside]) {
    fs.writeFileSync(path.join(root, 'ains.config.json'), JSON.stringify({ generatedDir }));
    assert.notEqual(run(root, 'generators/contracts-cli.mjs').status, 0);
    assert.equal(fs.readFileSync(path.join(outside, 'modules/keep'), 'utf8'), 'keep');
    assert.ok(fs.existsSync(path.join(root, 'modules/a/module.json')));
  }
  fs.writeFileSync(path.join(root, 'ains.config.json'), '{}');
  fs.symlinkSync(outside, path.join(root, '.ains'), 'dir');
  assert.notEqual(run(root, 'generators/contracts-cli.mjs').status, 0);
  assert.deepEqual(fs.readdirSync(outside), ['modules']);
});

test('clean protects previously deployed databases and linked parent paths', t => {
  for (const linked of [false, true]) {
    const root = project(t);
    const dist = path.resolve(root, linked ? '../outside' : 'dist');
    const file = path.join(dist, 'server/app/data/demo.sqlite');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'stored');
    if (linked) fs.symlinkSync(dist, path.join(root, 'dist'), 'dir');
    assert.notEqual(run(root, 'checks/clean.mjs').status, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), 'stored');
  }
});

test('generation rollback restores the last good types on a failed directory swap', t => {
  const root = project(t);
  const schemaDir = path.join(root, 'modules/a/contracts/schemas');
  fs.mkdirSync(schemaDir, { recursive: true });
  const schema = path.join(schemaDir, 'item.schema.json');
  fs.writeFileSync(schema, '{"title":"Item","type":"string"}');
  assert.equal(run(root, 'generators/contracts-cli.mjs').status, 0);
  const generated = path.join(root, '.ains/generated/modules/a/contracts/item.ts');
  const before = fs.readFileSync(generated, 'utf8');
  fs.writeFileSync(schema, '{"title":"Item","type":"number"}');
  const cli = new URL('../../foundation/development/generators/contracts-cli.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    const rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (src.includes('/next/generated/modules')) throw Error('simulated swap failure');
      return rename(src, dst);
    };
    await import(${JSON.stringify(cli)});
  `], { cwd: root, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /simulated swap failure/);
  assert.equal(fs.readFileSync(generated, 'utf8'), before);
  assert.equal(run(root, 'generators/contracts-cli.mjs').status, 0);
  assert.match(fs.readFileSync(generated, 'utf8'), /number/);
});

test('invalid capability example prevents publishing new outputs', t => {
  const root = project(t);
  const dir = path.join(root, 'modules/a/contracts/capabilities');
  fs.mkdirSync(dir, { recursive: true });
  const example = JSON.parse(fs.readFileSync('examples/order-analysis/modules/orders/contracts/capabilities/crawler.fetch.v1.json', 'utf8'));
  example.examples.input.sourceUrl = 42;
  fs.writeFileSync(path.join(dir, 'fetch.json'), JSON.stringify(example));
  const result = run(root, 'generators/contracts-cli.mjs');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /fetch.json examples.input/);
  assert.equal(fs.existsSync(path.join(root, '.ains/generated')), false);
});

test('E2E refuses an occupied port even if another server reports healthy', async t => {
  const requests: string[] = [];
  const listener = http.createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    res.writeHead(req.url === '/api/health' ? 200 : 409).end('{}');
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => listener.close());
  const address = listener.address();
  assert.ok(address && typeof address === 'object');
  for (const name of ['run-e2e', 'run-ui']) {
    const child: ChildProcess = spawn(process.execPath, ['tests/e2e/' + name + '.mjs'], {
      env: { ...process.env, E2E_PORT: String(address.port) }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let log = '';
    child.stderr!.on('data', (chunk: Buffer) => { log += chunk; });
    const [status] = await once(child, 'exit');
    assert.equal(status, 1);
    assert.match(log, /EADDRINUSE/);
    assert.deepEqual(requests, []);
  }
});
