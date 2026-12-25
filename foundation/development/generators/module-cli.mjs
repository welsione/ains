import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadProjectConfig } from './project-config.mjs';
import { validateModuleSelection } from './modules.mjs';
import { findStandardRecordTitleConflicts } from './contracts.mjs';

const root = process.cwd();
const tools = path.dirname(fileURLToPath(import.meta.url));
const json = value => JSON.stringify(value, null, 2) + '\n';
const [command, id, ...args] = process.argv.slice(2);

function run(executable, argv, env = process.env) {
  const result = spawnSync(executable, argv, { cwd: root, env, stdio: 'inherit' });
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
      'x-ains': { kind: 'record', id },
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

// 可向 recordRoutes 传入第二个参数 beforeSave。同步或异步校验失败时请抛错。
export const registerServer = recordRoutes<${type}>('${schema}');
`,
    'frontend/public.ts': `import { recordsPage } from '${imports}/web/RecordsPage.js';
import model from '../contracts/schemas/${schema}.schema.json';

// 前端扩展入口的导出名必须是 contribution。
export const contribution = recordsPage(model);
`,
    ['frontend/pages/' + id + '.page.v1.json']: json(page),
    'tests/records.test.ts': `import test from 'node:test';
import { buildRootApp } from '../../../${runtime.startsWith('vendor/') ? 'vendor/ains/' : ''}apps/server/src/app.js';
import { modules } from '../../../.ains/generated/registry/server.js';
import { assertRecordInvariants } from '../../../${runtime}/server/index.js';

test('${id}: CRUD, version conflicts and scope isolation', async t => {
  const { app } = await buildRootApp({ modules, dbPath: ':memory:', serveStatic: false });
  t.after(() => app.close());
  await assertRecordInvariants({
    app,
    url: '${base}',
    create: { name: '示例', status: '启用' },
    update: { name: 'Updated', status: '启用' },
    optionalKeys: ['notes'],
    searchTerm: 'updated',
  });
});
`,
    'README.md': `# ${title}

先运行 pnpm context ${id} 查看字段、入口与测试。接口前缀为 ${base}，路由见 contracts/api.json。记录存入 ains_records，按租户、应用和模块隔离。不要编辑 .ains 或 vendor/ains。历史数据迁移需要单独设计。

## 改字段
在 contracts/schemas/${schema}.schema.json 的 properties 中加入所需字段。例如城市允许省略，最多 64 个字符。

    { "city": { "title": "城市", "type": "string", "maxLength": 64 } }

字段标签来自 properties.*.title，必填项来自 required。默认 React 表格和表单按 properties 顺序呈现，无需复制重写 RecordsPage。修改 frontend/pages/${id}.page.v1.json 只影响 AMIS 页面，不会重排默认 React 列表。

## 改显示标题
修改同一模型的 x-ains.title，保留作为 TypeScript 类型名的顶层 title。旧标准页的 schema.title 与模型一致时仍可用。如出现标题冲突，按提示删除旧页面中重复的 schema.title。

## 增加保存规则
在 backend/public.ts 的 registerServer 中把 beforeSave 作为 recordRoutes 的第二个参数。同步抛错或返回被拒绝的 Promise 都会阻止写入。异步校验要等待所有检查完成。修改页面时保留 frontend/public.ts 的 contribution 导出。

## 验收
在 tests/records.test.ts 中复用 assertRecordInvariants 覆盖通用隔离、422、409 与省略行为，并补上新增字段边界与业务规则断言。修改模型后用 pnpm generate:contracts 刷新生成物，并重启 API。运行 pnpm verify:module ${id} 快速反馈。在独立应用中再运行 pnpm verify 验收浏览器流程。若自动生成的输入不满足业务规则，可在本模块 tests/ui-fixtures.json 中指定 create 和 update 样例。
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

function relativePath(file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function modulePath(module, relative) {
  return (module.relativeDir ? module.relativeDir + '/' : '') + relative;
}

function effectivePage(module, pageId) {
  const candidates = [];
  for (const relative of ['frontend/pages', 'contracts/pages']) {
    const dir = path.join(module.dir, relative);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      const match = /^(.+)\.page\.v(\d+)\.json$/.exec(name);
      if (!match || match[1] !== pageId) continue;
      const file = path.join(dir, name);
      candidates.push({ rel: relativePath(file), version: Number(match[2]) });
    }
  }
  candidates.sort((a, b) => b.version - a.version || a.rel.localeCompare(b.rel));
  return candidates[0] ?? null;
}

function listModuleTests(module) {
  const files = [];
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.test.ts')) files.push(relativePath(full));
    }
  };
  walk(path.join(module.dir, 'tests'));
  return files;
}

function standardRecordContext(module) {
  const schemaDir = path.join(module.dir, 'contracts', 'schemas');
  if (!fs.existsSync(schemaDir)) return null;
  const models = [];
  for (const name of fs.readdirSync(schemaDir).sort()) {
    if (!name.endsWith('.schema.json')) continue;
    const file = path.join(schemaDir, name);
    const raw = readJsonFile(file);
    const info = raw && typeof raw === 'object' ? raw['x-ains'] : null;
    if (!info || typeof info !== 'object' || typeof info.id !== 'string' || !info.id ||
        typeof info.title !== 'string' || !info.title.trim()) continue;
    models.push({ file, raw, info });
  }
  if (models.length === 0) return null;
  const selected = models.find(item => item.info.id === module.id) ?? models[0];
  const schemaRel = relativePath(selected.file);
  const raw = selected.raw;
  const required = new Set(Array.isArray(raw.required) ? raw.required : []);
  const fields = Object.entries(raw.properties && typeof raw.properties === 'object' ? raw.properties : {}).map(([name, field]) => {
    const constraints = {};
    for (const [key, value] of Object.entries(field && typeof field === 'object' ? field : {})) {
      if (key === 'title' || key === 'type') continue;
      constraints[key] = value;
    }
    return {
      name,
      label: typeof field?.title === 'string' ? field.title : '',
      type: typeof field?.type === 'string' ? field.type : 'unknown',
      required: required.has(name),
      constraints,
    };
  });
  const effective = effectivePage(module, selected.info.id);
  const pageRel = effective?.rel ?? null;
  const pageVersion = effective?.version ?? null;
  const pageRaw = pageRel ? readJsonFile(path.join(root, pageRel)) : null;
  const components = [];
  const collectTypes = node => {
    if (Array.isArray(node)) {
      node.forEach(collectTypes);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (typeof node.type === 'string' && !components.includes(node.type)) components.push(node.type);
    for (const child of Object.values(node)) collectTypes(child);
  };
  if (pageRaw?.schema) collectTypes(pageRaw.schema.body);
  const hasCrud = components.includes('crud');
  const hasTable2 = components.includes('table2');
  const routes = (module.resources ?? []).filter(resource => resource.kind === 'route').map(resource => resource.key);
  const requestRules = module.extension?.requestRules ?? [];
  const backendEntry = module.entries?.backend?.relative;
  const frontendEntry = module.entries?.frontend?.relative;
  const immutable = ['.ains/generated', '.ains/manifests'];
  const hasVendor = fs.existsSync(path.join(root, 'vendor/ains'));
  if (hasVendor) immutable.push('vendor/ains');
  const runtimePrefix = hasVendor ? 'vendor/ains/foundation/runtime' : 'foundation/runtime';
  return {
    source: schemaRel,
    modelId: selected.info.id,
    displayTitle: selected.info.title,
    typeName: typeof raw.title === 'string' && raw.title ? raw.title : null,
    titleSource: schemaRel + '#/x-ains/title',
    labelSource: schemaRel + '#/properties.*.title',
    fields,
    form: {
      fieldsFrom: schemaRel + '#/properties',
      labelsFrom: schemaRel + '#/properties.*.title',
      page: pageRel,
      pageVersion,
      amisPage: pageRel && hasCrud ? pageRel + '#/schema/body (crud)' : null,
      note: '默认 React 表单按 properties 顺序和 title 渲染。改页面 JSON 只影响 AMIS 页面',
    },
    list: {
      columnsFrom: schemaRel + '#/properties',
      labelsFrom: schemaRel + '#/properties.*.title',
      page: pageRel,
      pageVersion,
      components,
      amisPage: pageRel && hasTable2 ? pageRel + '#/schema/body (table2)' : null,
      note: '默认 React 列表按 properties 顺序和 title 渲染，改页面 JSON 不会重排默认 React 列表',
    },
    api: {
      base: '/api/records/' + selected.info.id,
      routes,
      validation: {
        schema: schemaRel,
        note: '新增与更新写入前按该 JSON Schema 校验。未知字段等返回 422，旧版本 409，缺失或跨租户 404',
      },
      requestRules,
    },
    extensions: {
      backend: backendEntry ? {
        path: modulePath(module, backendEntry),
        note: '导出 registerServer。recordRoutes(contract, beforeSave) 的 beforeSave 支持同步或异步抛错拒绝保存',
      } : null,
      frontend: frontendEntry ? {
        path: modulePath(module, frontendEntry),
        note: '导出名必须是 contribution。默认记录页由 recordsPage(model) 提供',
      } : null,
    },
    platformGuarantees: [
      'recordRoutes 已内置 /api/records/<id> 增删改查、响应信封、x-tenant-id/x-app-id 隔离、Schema 422 拒写、可选字段省略不落库、乐观锁 409 与 q 搜索',
      'recordsPage(model) 已内置按 Schema 顺序渲染的列表/新增/编辑/查询弹窗、中文 role=alert 报错与草稿保留、整数与数字输入（含非法符号/小数/范围）客户端拦截、删除全字段复核与 375px 窄屏适配',
      'pnpm verify 已内置 tests/e2e/record-check.mjs 按已启用模块 Schema 执行真实浏览器验收；若业务规则限制自动样例，在 modules/<id>/tests/ui-fixtures.json 指定 create/update',
    ],
    testHelper: {
      importFrom: runtimePrefix + '/server/index.js',
      symbol: 'assertRecordInvariants',
      note: '复用通用增删改查/422/409/隔离/可选字段省略断言，手写测试聚焦新增字段边界与业务规则',
    },
    tests: listModuleTests(module),
    immutable,
    restart: '修改模型、契约或后端扩展后需重启 API（已启动的 pnpm dev 或 pnpm start 服务）。pnpm generate:contracts 只重建派生文件',
  };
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
    const standardRecord = standardRecordContext(module);
    const titleConflicts = findStandardRecordTitleConflicts({ rootDir: root, modules: [module] });
    const output = {
      id, root: module.relativeDir, requires: module.requires,
      entries: Object.fromEntries(Object.entries(module.entries).map(([k, v]) => [k, v.relative])),
      resources: module.resources, generated: '.ains/generated/modules/' + id,
      verify: 'pnpm verify:module ' + id,
    };
    if (standardRecord) output.standardRecord = standardRecord;
    if (titleConflicts.length > 0) output.titleConflicts = titleConflicts;
    console.log(json(output));
    const readme = path.join(module.dir, 'README.md');
    if (fs.existsSync(readme)) console.log(fs.readFileSync(readme, 'utf8'));
    return;
  }
  if (command !== 'verify') throw new Error('Unknown command');
  generate();
  run(process.execPath, [path.join(tools, 'contracts-cli.mjs'), 'check']);
  const typecheckScript = fs.existsSync(path.join(tools, 'typecheck.mjs'))
    ? path.join(tools, 'typecheck.mjs')
    : path.join(tools, '../checks/typecheck.mjs');
  run(process.execPath, [typecheckScript]);
  const moduleRunner = fs.existsSync(path.join(tools, 'module-test-runner.mjs'))
    ? path.join(tools, 'module-test-runner.mjs')
    : path.join(tools, '../checks/module-test-runner.mjs');
  run(process.execPath, [moduleRunner, id], { ...process.env, AINS_SKIP_GENERATE: '1' });
}

try { main(); } catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
