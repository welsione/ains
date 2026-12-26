import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const moduleCli = path.join(repoRoot, 'foundation/development/generators/module-cli.mjs');
const contractsCli = path.join(repoRoot, 'foundation/development/generators/contracts-cli.mjs');

function write(root: string, relative: string, content: unknown): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
  );
  return file;
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function run(script: string, args: string[], cwd: string) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

function runModuleCli(root: string, ...args: string[]) {
  return run(moduleCli, args, root);
}

function runContracts(root: string, command: 'generate' | 'check') {
  return run(contractsCli, [command], root);
}

function createFixture(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-rd2-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'modules'));
  write(root, 'ains.config.json', {
    appId: 'rd2-context',
    moduleRoots: ['modules'],
    modules: [],
  });
  return root;
}

function contextOutput(root: string, id: string) {
  const result = runModuleCli(root, 'context', id);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const output = result.stdout;
  const readmeAt = output.indexOf('\n# ');
  const jsonText = readmeAt >= 0 ? output.slice(0, readmeAt) : output;
  return { output, data: JSON.parse(jsonText) };
}

function snapshotTree(root: string): Record<string, { content: string; mtimeMs: number }> {
  const files: Record<string, { content: string; mtimeMs: number }> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const stat = fs.statSync(full);
        files[path.relative(root, full)] = {
          content: fs.readFileSync(full, 'utf8'),
          mtimeMs: stat.mtimeMs,
        };
      }
    }
  };
  walk(root);
  return files;
}

test('RD2/C 新建模块的上下文、字段与唯一标题：只读定位、修改字段、标题冲突拦截和旧标题兼容', (t) => {
  const root = createFixture(t);
  const created = runModuleCli(root, 'create', 'customer', '--title', '客户管理');
  assert.equal(created.status, 0, created.stderr || created.stdout);

  const moduleDir = path.join(root, 'modules/customer');
  const schemaRel = 'modules/customer/contracts/schemas/customer-input.v1.schema.json';
  const pageRel = 'modules/customer/frontend/pages/customer.page.v1.json';
  const schemaFile = path.join(root, schemaRel);
  const pageFile = path.join(root, pageRel);

  const model = readJson(schemaFile);
  assert.equal(model.title, 'CustomerInputV1');
  assert.equal(model['x-ains'].title, '客户管理');

  const page = readJson(pageFile);
  assert.equal(page.pageId, 'customer');
  assert.equal(Object.hasOwn(page.schema, 'title'), false, '新建模块不应重复写入 page.schema.title');
  assert.deepEqual(page.schema['x-ains'], { kind: 'record', id: 'customer' });
  assert.deepEqual(page.schema.body.map((node: { type: string }) => node.type), ['table2', 'crud']);
  assert.equal(page.schema.body[0].api.url, '/api/records/customer');
  assert.equal(page.schema.body[1].api, '/api/records/customer');

  const manifest = readJson(path.join(moduleDir, 'module.json'));
  assert.ok(manifest.page.allowedApiUrls.includes('/api/records/customer'));
  assert.ok(manifest.page.allowedTypes.includes('table2'));
  assert.deepEqual(
    manifest.extension.requestRules.map((rule: { method: string; pathPrefix: string }) => `${rule.method} ${rule.pathPrefix}`),
    ['GET /api/records/customer', 'POST /api/records/customer'],
  );

  const backendSource = fs.readFileSync(path.join(moduleDir, 'backend/public.ts'), 'utf8');
  const frontendSource = fs.readFileSync(path.join(moduleDir, 'frontend/public.ts'), 'utf8');
  assert.match(backendSource, /beforeSave/);
  assert.match(backendSource, /同步或异步/);
  assert.match(frontendSource, /导出名必须是 contribution/);
  assert.match(frontendSource, /export const contribution = recordsPage\(model\);/);

  const moduleReadme = fs.readFileSync(path.join(moduleDir, 'README.md'), 'utf8');
  assert.match(moduleReadme, /x-ains\.title/);
  assert.match(moduleReadme, /properties\.\*\.title/);
  assert.match(moduleReadme, /city/);
  assert.match(moduleReadme, /maxLength.*64|64.*maxLength/);
  assert.match(moduleReadme, /beforeSave/);
  assert.match(moduleReadme, /contribution/);
  assert.match(moduleReadme, /不会重排默认 React 列表/);
  assert.match(moduleReadme, /历史/);
  assert.match(moduleReadme, /pnpm generate:contracts/);
  assert.match(moduleReadme, /pnpm verify:module customer/);
  assert.match(moduleReadme, /重启 API/);

  // context 是只读定位入口，输出结构化字段摘要而不是源码正文。
  const beforeContext = snapshotTree(root);
  const initial = contextOutput(root, 'customer');
  assert.deepEqual(snapshotTree(root), beforeContext, 'pnpm context 不得写入项目文件');
  assert.equal(initial.data.id, 'customer');
  assert.equal(initial.data.root, 'modules/customer');
  assert.equal(initial.data.generated, '.ains/generated/modules/customer');
  assert.equal(initial.data.verify, 'pnpm verify:module customer');
  assert.ok(initial.data.resources.some((item: { file: string }) => item.file === schemaRel));
  assert.ok(initial.data.resources.some((item: { file: string }) => item.file === pageRel));

  const record = initial.data.standardRecord;
  assert.ok(record, '标准模块应输出 standardRecord 摘要');
  assert.equal(record.source, schemaRel);
  assert.equal(record.displayTitle, '客户管理');
  assert.equal(record.typeName, 'CustomerInputV1');
  assert.equal(record.titleSource, `${schemaRel}#/x-ains/title`);
  assert.match(record.labelSource, /properties\.\*\.title/);
  assert.deepEqual(
    record.fields.map((field: { name: string }) => field.name),
    ['name', 'status', 'notes'],
  );
  const nameField = record.fields.find((field: { name: string }) => field.name === 'name');
  assert.equal(nameField.label, '名称');
  assert.equal(nameField.type, 'string');
  assert.equal(nameField.required, true);
  assert.equal(nameField.constraints.minLength, 1);
  assert.equal(nameField.constraints.maxLength, 100);
  assert.equal(nameField.constraints.pattern, '\\S');
  const statusField = record.fields.find((field: { name: string }) => field.name === 'status');
  assert.equal(statusField.required, true);
  assert.deepEqual(statusField.constraints.enum, ['启用', '停用']);
  const notesField = record.fields.find((field: { name: string }) => field.name === 'notes');
  assert.equal(notesField.required, false);
  assert.equal(notesField.constraints.maxLength, 300);
  assert.ok(record.form.fieldsFrom.includes(`${schemaRel}#/properties`));
  assert.ok(record.list.columnsFrom.includes(`${schemaRel}#/properties`));
  assert.ok(record.list.page === pageRel);
  assert.match(record.list.note, /不会重排默认 React 列表/);
  assert.match(record.form.amisPage + record.list.amisPage, /crud/);
  assert.match(record.form.amisPage + record.list.amisPage, /table2/);
  assert.equal(record.api.base, '/api/records/customer');
  assert.ok(record.api.routes.includes('GET /api/records/customer'));
  assert.ok(record.api.routes.includes('POST /api/records/customer/:id/update'));
  assert.equal(record.api.validation.schema, schemaRel);
  assert.equal(record.extensions.backend.path, 'modules/customer/backend/public.ts');
  assert.match(record.extensions.backend.note, /beforeSave/);
  assert.match(record.extensions.backend.note, /同步或异步/);
  assert.equal(record.extensions.frontend.path, 'modules/customer/frontend/public.ts');
  assert.match(record.extensions.frontend.note, /contribution/);
  assert.deepEqual(record.tests, ['modules/customer/tests/records.test.ts']);
  assert.ok(Array.isArray(record.platformGuarantees) && record.platformGuarantees.length > 0);
  assert.equal(record.testHelper.symbol, 'assertRecordInvariants');
  assert.match(record.testHelper.importFrom, /foundation\/runtime\/server\/index\.js$/);
  assert.ok(record.immutable.includes('.ains/generated'));
  assert.ok(record.immutable.includes('.ains/manifests'));
  assert.match(record.restart, /重启 API/);
  assert.doesNotMatch(initial.output, /export const registerServer/, 'context 不应大段输出源码');
  assert.match(initial.output, /^# 客户管理/m, 'context 应保留模块说明');

  // 修改字段：新增可选城市，生成物与 context 都反映实际字段和约束。
  model.properties.city = { title: '城市', type: 'string', maxLength: 64 };
  write(root, schemaRel, model);
  const afterCity = runContracts(root, 'generate');
  assert.equal(afterCity.status, 0, afterCity.stderr || afterCity.stdout);
  const generatedType = fs.readFileSync(
    path.join(root, '.ains/generated/modules/customer/contracts/customer-input/v1.ts'),
    'utf8',
  );
  assert.match(generatedType, /city\?: string/);
  assert.equal(Object.hasOwn(readJson(pageFile).schema, 'title'), false);
  const withCity = contextOutput(root, 'customer');
  const cityField = withCity.data.standardRecord.fields.find((field: { name: string }) => field.name === 'city');
  assert.deepEqual(cityField, {
    name: 'city',
    label: '城市',
    type: 'string',
    required: false,
    constraints: { maxLength: 64 },
  });
  assert.match(withCity.output, /城市/);
  assert.equal(runContracts(root, 'check').status, 0);

  // 修改显示标题：只改 x-ains.title，不改类型名，也不改写手写扩展。
  const backendBefore = fs.readFileSync(path.join(moduleDir, 'backend/public.ts'), 'utf8');
  const frontendBefore = fs.readFileSync(path.join(moduleDir, 'frontend/public.ts'), 'utf8');
  model['x-ains'].title = '客户档案';
  write(root, schemaRel, model);
  assert.equal(runContracts(root, 'generate').status, 0);
  const renamed = contextOutput(root, 'customer');
  assert.equal(renamed.data.standardRecord.displayTitle, '客户档案');
  assert.equal(renamed.data.standardRecord.typeName, 'CustomerInputV1');
  assert.equal(renamed.data.standardRecord.source, schemaRel);
  assert.equal(fs.readFileSync(path.join(moduleDir, 'backend/public.ts'), 'utf8'), backendBefore);
  assert.equal(fs.readFileSync(path.join(moduleDir, 'frontend/public.ts'), 'utf8'), frontendBefore);
  assert.equal(Object.hasOwn(readJson(pageFile).schema, 'title'), false);

  // 旧记录页写有一致标题仍兼容。
  page.schema.title = '客户档案';
  write(root, pageRel, page);
  const consistent = runContracts(root, 'generate');
  assert.equal(consistent.status, 0, consistent.stderr || consistent.stdout);
  assert.equal(runContracts(root, 'check').status, 0);
  assert.equal(Object.hasOwn(contextOutput(root, 'customer').data, 'titleConflicts'), false);

  // 再次修改 x-ains.title 后，旧页面的重复标题与新标题冲突：生成与校验都拒绝并指出两个路径。
  model['x-ains'].title = '客户档案二';
  write(root, schemaRel, model);
  const conflictGenerate = runContracts(root, 'generate');
  assert.notEqual(conflictGenerate.status, 0);
  const conflictGenerateText = `${conflictGenerate.stdout}\n${conflictGenerate.stderr}`;
  assert.match(conflictGenerateText, /schema\.title/);
  assert.match(conflictGenerateText, /x-ains\.title/);
  assert.ok(conflictGenerateText.includes(schemaRel));
  assert.ok(conflictGenerateText.includes(pageRel));
  assert.match(conflictGenerateText, /删除/);
  assert.match(conflictGenerateText, /客户档案/);
  assert.match(conflictGenerateText, /客户档案二/);
  const conflictCheck = runContracts(root, 'check');
  assert.notEqual(conflictCheck.status, 0);
  const conflictCheckText = `${conflictCheck.stdout}\n${conflictCheck.stderr}`;
  assert.ok(conflictCheckText.includes(schemaRel));
  assert.ok(conflictCheckText.includes(pageRel));

  // 冲突时 context 仍可只读定位，并给出同样的路径与修正建议。
  const beforeConflictContext = snapshotTree(root);
  const conflicted = contextOutput(root, 'customer');
  assert.deepEqual(snapshotTree(root), beforeConflictContext, '冲突下 context 仍不得写入项目文件');
  assert.equal(conflicted.data.id, 'customer');
  assert.equal(conflicted.data.root, 'modules/customer');
  assert.equal(conflicted.data.titleConflicts.length, 1);
  const titleConflict = conflicted.data.titleConflicts[0];
  assert.equal(titleConflict.schema, schemaRel);
  assert.equal(titleConflict.page, pageRel);
  assert.equal(titleConflict.modelTitle, '客户档案二');
  assert.equal(titleConflict.pageTitle, '客户档案');
  assert.match(titleConflict.suggestion, /删除/);
  assert.match(titleConflict.suggestion, /schema\.title/);
  assert.ok(conflicted.output.includes(schemaRel));
  assert.ok(conflicted.output.includes(pageRel));

  // 删除旧页面冗余标题即可恢复。
  delete page.schema.title;
  write(root, pageRel, page);
  const recovered = runContracts(root, 'generate');
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout);
  const afterRecovery = contextOutput(root, 'customer');
  assert.equal(Object.hasOwn(afterRecovery.data, 'titleConflicts'), false);
  assert.equal(afterRecovery.data.standardRecord.displayTitle, '客户档案二');
  assert.equal(runContracts(root, 'check').status, 0);
});

test('RD2/C 非标准模块与自定义页面：不套用标准页标题规则，context 只说明已知资源', (t) => {
  const root = createFixture(t);
  const created = runModuleCli(root, 'create', 'customer', '--title', '客户管理');
  assert.equal(created.status, 0, created.stderr || created.stdout);

  // 同模块不同 pageId 的普通自定义页不套用标准记录页标题规则。
  write(root, 'modules/customer/frontend/pages/customer-custom.page.v1.json', {
    pageId: 'customer-custom',
    schemaVersion: 1,
    schema: {
      type: 'page',
      title: '完全自定义的页面标题',
      body: [{ type: 'text', text: '自定义内容' }],
    },
  });
  assert.equal(runContracts(root, 'generate').status, 0);
  assert.equal(runContracts(root, 'check').status, 0);

  // 非标准模块：只有自定义资源，没有标准记录模型。
  write(root, 'modules/notes/module.json', {
    id: 'notes',
    entries: {
      backend: './backend/public.ts',
      frontend: './frontend/public.ts',
    },
    requires: [],
    page: { allowedTypes: ['text'], allowedApiUrls: [] },
    extension: { requestRules: [] },
  });
  write(root, 'modules/notes/backend/public.ts', 'export {};\n');
  write(root, 'modules/notes/frontend/public.ts', 'export {};\n');
  write(root, 'modules/notes/frontend/pages/notes.page.v1.json', {
    pageId: 'notes',
    schemaVersion: 1,
    schema: {
      type: 'page',
      title: '备注说明',
      body: [{ type: 'text', text: '仅自定义页面' }],
    },
  });
  write(root, 'modules/notes/contracts/api.json', {
    routes: [{ method: 'GET', path: '/api/notes' }],
  });
  const config = readJson(path.join(root, 'ains.config.json'));
  config.modules.push('notes');
  write(root, 'ains.config.json', config);

  const generated = runContracts(root, 'generate');
  assert.equal(generated.status, 0, generated.stderr || generated.stdout);
  assert.equal(runContracts(root, 'check').status, 0);

  const notes = contextOutput(root, 'notes');
  assert.equal(notes.data.id, 'notes');
  assert.equal(notes.data.root, 'modules/notes');
  assert.equal(notes.data.verify, 'pnpm verify:module notes');
  assert.equal(Object.hasOwn(notes.data, 'standardRecord'), false);
  assert.equal(Object.hasOwn(notes.data, 'titleConflicts'), false);
  assert.equal(Object.hasOwn(notes.data, 'platformGuarantees'), false);
  assert.equal(Object.hasOwn(notes.data, 'testHelper'), false);
  assert.ok(notes.data.resources.some((item: { kind: string; file: string }) => item.kind === 'page' && item.file === 'modules/notes/frontend/pages/notes.page.v1.json'));
  assert.ok(notes.data.resources.some((item: { kind: string; key: string }) => item.kind === 'route' && item.key === 'GET /api/notes'));
  assert.doesNotMatch(notes.output, /\/api\/records\/notes/);
  assert.doesNotMatch(notes.output, /x-ains\.title/);
  assert.doesNotMatch(notes.output, /beforeSave/);
  assert.doesNotMatch(notes.output, /recordsPage/);
  assert.doesNotMatch(notes.output, /contribution/);

  const before = snapshotTree(root);
  contextOutput(root, 'notes');
  assert.deepEqual(snapshotTree(root), before);
});

test('RD2/C 同 pageId 自定义 v2：仅标准记录页校验标题，context 使用生效版本与实际组件', (t) => {
  const root = createFixture(t);
  const created = runModuleCli(root, 'create', 'customer', '--title', '客户管理');
  assert.equal(created.status, 0, created.stderr || created.stdout);

  const v1Rel = 'modules/customer/frontend/pages/customer.page.v1.json';
  const v2Rel = 'modules/customer/frontend/pages/customer.page.v2.json';
  const schemaRel = 'modules/customer/contracts/schemas/customer-input.v1.schema.json';
  const v1 = readJson(path.join(root, v1Rel));
  assert.deepEqual(v1.schema['x-ains'], { kind: 'record', id: 'customer' });

  // 同 pageId 的自定义 v2 页面只有 text 组件和自定义标题，不是标准记录页面。
  write(root, v2Rel, {
    pageId: 'customer',
    schemaVersion: 2,
    schema: {
      type: 'page',
      title: '自定义概览',
      body: [{ type: 'text', text: '自定义概览' }],
    },
  });
  const generated = runContracts(root, 'generate');
  assert.equal(generated.status, 0, generated.stderr || generated.stdout);
  assert.equal(runContracts(root, 'check').status, 0);

  const active = contextOutput(root, 'customer');
  const record = active.data.standardRecord;
  assert.equal(record.list.page, v2Rel);
  assert.equal(record.list.pageVersion, 2);
  assert.deepEqual(record.list.components, ['text']);
  assert.equal(record.form.amisPage, null);
  assert.equal(record.list.amisPage, null);
  assert.doesNotMatch(active.output, /crud|table2/);

  // 仍带标记的新生成标准记录页修改 schema.title 必须报错。
  v1.schema.title = '错误标题';
  write(root, v1Rel, v1);
  const markedConflict = runContracts(root, 'generate');
  assert.notEqual(markedConflict.status, 0);
  const markedText = `${markedConflict.stdout}\n${markedConflict.stderr}`;
  assert.ok(markedText.includes(v1Rel));
  assert.ok(markedText.includes(schemaRel));
  assert.match(markedText, /schema\.title/);
  delete v1.schema.title;
  write(root, v1Rel, v1);
  assert.equal(runContracts(root, 'generate').status, 0);

  // 去掉显式标记后，旧标准页仍按 table2/crud 指向记录接口的结构识别。
  delete v1.schema['x-ains'];
  v1.schema.title = '客户管理';
  write(root, v1Rel, v1);
  assert.equal(runContracts(root, 'generate').status, 0);
  assert.equal(Object.hasOwn(contextOutput(root, 'customer').data, 'titleConflicts'), false);

  const model = readJson(path.join(root, schemaRel));
  model['x-ains'].title = '客户管理二';
  write(root, schemaRel, model);
  const legacyConflict = runContracts(root, 'generate');
  assert.notEqual(legacyConflict.status, 0);
  assert.match(`${legacyConflict.stdout}\n${legacyConflict.stderr}`, /schema\.title/);
  assert.ok(`${legacyConflict.stdout}\n${legacyConflict.stderr}`.includes(v1Rel));
  delete v1.schema.title;
  write(root, v1Rel, v1);
  const recovered = runContracts(root, 'generate');
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout);
});
