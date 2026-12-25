import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadProjectConfig } from './project-config.mjs';
import { validateModuleSelection } from './modules.mjs';

const root = process.cwd();
const tools = path.dirname(fileURLToPath(import.meta.url));
const json = value => JSON.stringify(value, null, 2) + '\n';
const [command, id, ...args] = process.argv.slice(2);

function run(executable, argv) {
  const result = spawnSync(executable, argv, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(result.error?.message ?? argv.join(' ') + ' failed');
}

function generate() {
  run(process.execPath, [path.join(tools, 'contracts-cli.mjs'), 'generate']);
}

function sourceFiles(runtime, title) {
  const type = id.split('-').map(part => part[0].toUpperCase() + part.slice(1)).join('') + 'InputV1';
  const schema = id + '-input.v1';
  const base = '/api/records/' + id;
  const model = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'https://ains.local/records/' + schema + '.json',
    title: type,
    'x-ains': { id, title },
    type: 'object', additionalProperties: false,
    required: ['name', 'status'],
    properties: {
      name: { title: '名称', type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' },
      status: { title: '状态', type: 'string', enum: ['启用', '停用'] },
      notes: { title: '备注', type: 'string', maxLength: 300 },
    },
  };
  const routes = [['GET', ''], ['GET','/:id'], ['POST',''], ['POST','/:id/update'], ['POST','/:id/delete']]
    .map(([method, suffix]) => ({ method, path: base + suffix }));
  const imports = '../../../' + runtime;
  const requestRules = [
    { method: 'GET', pathPrefix: base, permission: 'records:read' },
    { method: 'POST', pathPrefix: base, permission: 'records:write' },
  ];
  const page = {
    pageId: id,
    schemaVersion: 1,
    schema: {
      type: 'page',
      body: [
        { type: 'table2', api: { method: 'get', url: base } },
        { type: 'crud', api: base },
      ],
    },
  };
  return {
    'module.json': json({
      id,
      entries: { backend: './backend/public.ts', frontend: './frontend/public.ts' },
      requires: [],
      page: { allowedApiUrls: [base], allowedTypes: ['table2'] },
      extension: { requestRules },
    }),
    'contracts/api.json': json({ routes }),
    ['contracts/schemas/' + schema + '.schema.json']: json(model),
    'backend/public.ts': `import { recordRoutes } from '${imports}/server/records.js';
import type { ${type} } from '../../../.ains/generated/modules/${id}/contracts/${id}-input/v1.js';

// 可把业务校验函数作为第二个参数传给 recordRoutes。
export const registerServer = recordRoutes<${type}>('${schema}');
`,
    'frontend/public.ts': `import { recordsPage } from '${imports}/web/RecordsPage.js';
import model from '../contracts/schemas/${schema}.schema.json';

export const contribution = recordsPage(model);
`,
    ['frontend/pages/' + id + '.page.v1.json']: json(page),
    'tests/records.test.ts': `import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRootApp } from '../../../${runtime.startsWith('vendor/') ? 'vendor/ains/' : ''}apps/server/src/app.js';
import { modules } from '../../../.ains/generated/registry/server.js';

test('${id}: CRUD, version conflicts and scope isolation', async t => {
  const { app } = await buildRootApp({ modules, dbPath: ':memory:', serveStatic: false });
  t.after(() => app.close());
  const url = '${base}';
  const values = { name: '示例', status: '启用' };
  const create = await app.inject({ method: 'POST', url, payload: values });
  assert.equal(create.statusCode, 201, create.body);
  const item = url + '/' + create.json().data.id;
  assert.equal((await app.inject({ method: 'POST', url, payload: { ...values, unknown: 1 } })).statusCode, 422);
  assert.equal((await app.inject({ method: 'GET', url: item, headers: { 'x-tenant-id': 'other' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url, headers: { 'x-app-id': 'other' } })).json().data.total, 0);
  const update = await app.inject({ method: 'POST', url: item + '/update', payload: { revision: 1, values: { ...values, name: 'Updated' } } });
  assert.equal(update.json().data.revision, 2);
  assert.equal((await app.inject({ method: 'GET', url: url + '?q=updated' })).json().data.total, 1);
  assert.equal((await app.inject({ method: 'POST', url: item + '/delete', payload: { revision: 1 } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: item + '/delete', payload: { revision: 2 } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: item })).statusCode, 404);
});
`,
    'README.md': `# ${title}

编辑 contracts/schemas/${schema}.schema.json 定义表单字段和校验，运行 pnpm generate:contracts。
业务扩展放在 backend/public.ts 与 frontend/public.ts。不要编辑 .ains。
记录保存在 ains_records，按租户、应用和模块隔离。旧数据的字段迁移需单独设计。
接口见 contracts/api.json。修改必填项时同步维护 tests/records.test.ts 中的样例。
运行 pnpm verify:module ${id} 验收。
`,
  };
}

function create(config) {
  if (args.length && (args.length !== 2 || args[0] !== '--title')) throw new Error('用法: pnpm create:module <id> [--title 名称]');
  const title = (args[1] ?? id).trim();
  if (!title || title.length > 64 || /[\r\n<>]/.test(title)) throw new Error('模块名称无效');
  const configFile = path.join(root, 'ains.config.json');
  const parent = path.join(root, 'modules');
  const target = path.join(parent, id);
  if (!config.moduleRoots.includes('modules') || !fs.lstatSync(parent).isDirectory() ||
      !fs.lstatSync(configFile).isFile()) throw new Error('需要项目根配置和本地 modules 目录');
  const all = validateModuleSelection({ ...config, enabled: undefined, includeResources: false }).modules;
  if (all.some(m => m.id === id) || fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error('模块已存在: ' + id);
  const before = fs.readFileSync(configFile, 'utf8');
  const next = JSON.parse(before);
  if (next.modules) next.modules.push(id);
  const runtime = config.moduleRoots.includes('vendor/ains/modules') ? 'vendor/ains/foundation/runtime' : 'foundation/runtime';
  const stage = fs.mkdtempSync(path.join(root, '.ains-module-'));
  const staged = path.join(stage, 'module');
  let created = false;
  let changed = false;
  try {
    for (const [file, content] of Object.entries(sourceFiles(runtime, title))) {
      const dest = path.join(staged, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, { flag: 'wx' });
    }
    if (fs.readFileSync(configFile, 'utf8') !== before) throw new Error('配置已变化，请重试');
    fs.renameSync(staged, target);
    created = true;
    if (next.modules) {
      fs.writeFileSync(path.join(stage, 'config'), json(next));
      fs.renameSync(path.join(stage, 'config'), configFile);
      changed = true;
    }
    generate();
  } catch (error) {
    if (changed && fs.readFileSync(configFile, 'utf8') === json(next)) fs.writeFileSync(configFile, before);
    if (created) {
      // Only roll back untouched files created by this invocation.
      for (const [file, content] of Object.entries(sourceFiles(runtime, title))) {
        const dest = path.join(target, file);
        if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(dest, 'utf8') === content) fs.unlinkSync(dest);
      }
      for (const dir of ['contracts/schemas', 'contracts', 'backend', 'frontend/pages', 'frontend', 'tests', '.']) {
        const dest = path.join(target, dir);
        if (fs.existsSync(dest) && !fs.readdirSync(dest).length) fs.rmdirSync(dest);
      }
    }
    throw error;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  console.log('已创建 modules/' + id + '。运行 pnpm verify:module ' + id + ' 或 pnpm dev');
}

function main() {
  if (!id || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 48 || id === 'foundation') {
    throw new Error('请输入小写短横线模块 ID，例如 customer');
  }
  const config = loadProjectConfig(root);
  if (command === 'plan') {
    if (args.length && (args.length !== 2 || args[0] !== '--title')) throw new Error('用法: pnpm create:module plan <id> [--title 名称]');
    const title = (args[1] ?? id).trim();
    if (!title || title.length > 64 || /[\r\n<>]/.test(title)) throw new Error('模块名称无效');
    const runtime = config.moduleRoots.includes('vendor/ains/modules') ? 'vendor/ains/foundation/runtime' : 'foundation/runtime';
    console.log(json({ moduleId: id, title, files: Object.keys(sourceFiles(runtime, title)) }));
    return;
  }
  if (command === 'create') return create(config);
  const module = validateModuleSelection(config).modules.find(m => m.id === id);
  if (!module) throw new Error('模块未启用: ' + id);
  if (command === 'context') {
    console.log(json({
      id, root: module.relativeDir, requires: module.requires,
      entries: Object.fromEntries(Object.entries(module.entries).map(([k, v]) => [k, v.relative])),
      resources: module.resources, generated: '.ains/generated/modules/' + id,
      verify: 'pnpm verify:module ' + id,
    }));
    const readme = path.join(module.dir, 'README.md');
    if (fs.existsSync(readme)) console.log(fs.readFileSync(readme, 'utf8'));
    return;
  }
  if (command !== 'verify') throw new Error('Unknown command');
  generate();
  for (const script of ['check:contracts', 'typecheck', 'test:module']) {
    run(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', script === 'test:module' ? [script, id] : [script]);
  }
}

try { main(); } catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
