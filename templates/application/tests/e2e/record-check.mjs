import fs from 'node:fs';
import path from 'node:path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadProjectConfig } from '../../vendor/ains/tools/project-config.mjs';
import { validateModuleSelection } from '../../vendor/ains/tools/modules.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function fail(message) {
  throw new Error(message);
}

export function isSafeLocalWriteTarget(baseUrl, localTestUrl, expectedPort = process.env.E2E_PORT) {
  if (!baseUrl || !localTestUrl || baseUrl !== localTestUrl) return false;
  let target;
  try {
    target = new URL(localTestUrl);
  } catch {
    return false;
  }
  if (target.protocol !== 'http:') return false;
  if (!LOOPBACK_HOSTS.has(target.hostname)) return false;
  if (target.pathname !== '/' && target.pathname !== '') return false;
  const port = target.port || '80';
  if (!expectedPort || !/^\d+$/.test(String(expectedPort)) || String(Number(expectedPort)) !== port) {
    return false;
  }
  if (Number(port) <= 0) return false;
  return true;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function labelPattern(title) {
  return new RegExp(`^\\s*${escapeRegExp(title)}(?:\\s|\\*|$)`);
}

function loadStandardModels() {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const config = loadProjectConfig(root);
  const selection = validateModuleSelection({
    rootDir: config.rootDir,
    moduleRoots: config.moduleRoots,
    enabled: config.enabled,
    includeResources: true,
  });
  const models = [];
  for (const module of selection.modules) {
    for (const resource of module.resources ?? []) {
      if (resource.kind !== 'schema') continue;
      const file = path.resolve(root, resource.file);
      let schema;
      try {
        schema = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        fail(
          `模块 ${module.id} 的模型文件无法解析: ${resource.file}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (schema?.['x-ains'] === undefined) continue;
      const marker = schema['x-ains'];
      if (
        !marker ||
        typeof marker !== 'object' ||
        Array.isArray(marker) ||
        typeof marker.id !== 'string' ||
        !marker.id.trim() ||
        typeof marker.title !== 'string' ||
        !marker.title.trim()
      ) {
        fail(
          `模块 ${module.id} 的 x-ains 模型无效（${resource.file}）：需要非空 id 和 title`,
        );
      }
      if (schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
        fail(`模块 ${module.id} 的 x-ains 模型无效（${resource.file}）：type 必须为 object 且需要 properties`);
      }
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      const fields = Object.entries(schema.properties).map(([key, definition]) => {
        if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
          fail(`模块 ${module.id} 的字段 ${key} 定义无效（${resource.file}）`);
        }
        if (typeof definition.title !== 'string' || !definition.title.trim()) {
          fail(`模块 ${module.id} 的字段 ${key} 缺少中文标题 title（${resource.file}）`);
        }
        if (!['string', 'number', 'integer'].includes(definition.type)) {
          fail(
            `模块 ${module.id} 的字段 ${key} 类型 ${JSON.stringify(definition.type)} 暂不支持（${resource.file}），支持 string/enum/integer/number`,
          );
        }
        return {
          key,
          title: definition.title,
          schema: definition,
          required: required.has(key),
        };
      });
      if (fields.length === 0) {
        fail(`模块 ${module.id} 的 x-ains 模型 ${marker.id} 没有可验收字段（${resource.file}）`);
      }
      let fixture = null;
      const fixtureFile = path.join(module.dir, 'tests', 'ui-fixtures.json');
      if (fs.existsSync(fixtureFile)) {
        try {
          fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
        } catch (error) {
          fail(
            `模块 ${module.id} 的测试样例无法解析: ${path.relative(root, fixtureFile)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const modelSchema = { ...schema };
      delete modelSchema['x-ains'];
      let validateModel;
      try {
        validateModel = ajv.compile(modelSchema);
      } catch (error) {
        fail(
          `模块 ${module.id} 的模型 Schema 无法编译（${resource.file}）: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      for (const field of fields) {
        try {
          field.validate = ajv.compile({ ...field.schema });
        } catch (error) {
          fail(
            invalidFieldMessage(
              { moduleId: module.id, schemaFile: resource.file, fixtureFile: path.relative(root, fixtureFile) },
              field,
              `字段 Schema 无法编译: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        }
      }
      models.push({
        moduleId: module.id,
        modelId: marker.id,
        title: marker.title,
        fields,
        schemaFile: resource.file,
        fixture,
        fixtureFile: path.relative(root, fixtureFile),
        apiPath: `/api/records/${encodeURIComponent(marker.id)}`,
        validateModel,
      });
    }
  }
  return models;
}

function fixtureForModel(model) {
  const fixture = model.fixture;
  if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) return {};
  if (fixture.models && typeof fixture.models === 'object' && fixture.models[model.modelId]) {
    return fixture.models[model.modelId];
  }
  if (fixture[model.modelId] && typeof fixture[model.modelId] === 'object') {
    const candidate = fixture[model.modelId];
    if ('create' in candidate || 'update' in candidate) return candidate;
  }
  return fixture;
}

function validateFixtureFields(model, values, label) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return;
  const known = new Set(model.fields.map((field) => field.key));
  for (const key of Object.keys(values)) {
    if (!known.has(key)) {
      fail(
        `模块 ${model.moduleId} 的测试样例 ${model.fixtureFile} 中 ${label}.${key} 不是模型字段（${model.schemaFile}）`,
      );
    }
  }
}

function invalidFieldMessage(model, field, detail) {
  return (
    `模块 ${model.moduleId} 字段 ${field.key}「${field.title}」无法生成有效测试数据（${model.schemaFile}）：${detail}。` +
    `请在 ${model.fixtureFile} 提供 { "create": { ... }, "update": { ... } } 明确样例。`
  );
}

function matchesField(model, field, value) {
  if (value === undefined) return false;
  return Boolean(field.validate(value));
}

function synthesizeString(model, field, token, variant) {
  const schema = field.schema;
  const min = Number.isInteger(schema.minLength) ? schema.minLength : 0;
  const max = Number.isInteger(schema.maxLength) ? schema.maxLength : Math.max(100, min);
  if (min < 0 || max < 0 || max < min) {
    fail(invalidFieldMessage(model, field, `minLength=${String(schema.minLength)} maxLength=${String(schema.maxLength)} 不合法`));
  }
  const marker = variant === 'create' ? 'c' : 'u';
  const base = `${marker}${token}`;
  const candidates = [
    base,
    `sample-${base}`,
    `样例${base}`,
    base.toUpperCase(),
    base.toLowerCase(),
    token,
    'x',
    'A1',
    '测试',
    '启用',
    '1',
    'a'.repeat(Math.max(1, min)),
  ];
  if (schema.format === 'email') candidates.unshift(`u${base}@example.com`);
  if (schema.format === 'date') candidates.unshift('2026-01-02');
  if (schema.format === 'date-time') candidates.unshift('2026-01-02T03:04:05Z');
  if (schema.format === 'uri' || schema.format === 'url') candidates.unshift(`https://example.com/${base}`);
  for (const candidate of candidates) {
    let value = candidate;
    if (value.length > max) value = value.slice(0, max);
    if (value.length < min) value = `${value}${'a'.repeat(min - value.length)}`;
    if (value.length > max) continue;
    if (matchesField(model, field, value)) return value;
  }
  fail(
    invalidFieldMessage(
      model,
      field,
      `无法满足 pattern=${JSON.stringify(schema.pattern ?? null)} minLength=${min} maxLength=${max} format=${JSON.stringify(schema.format ?? null)}`,
    ),
  );
}

function synthesizeNumber(model, field, variant) {
  const schema = field.schema;
  const integer = schema.type === 'integer';
  let min = typeof schema.minimum === 'number' ? schema.minimum : null;
  let max = typeof schema.maximum === 'number' ? schema.maximum : null;
  if (typeof schema.exclusiveMinimum === 'number') {
    min = min === null ? schema.exclusiveMinimum + (integer ? 1 : 0.5) : Math.max(min, schema.exclusiveMinimum + (integer ? 1 : 1e-6));
  }
  if (typeof schema.exclusiveMaximum === 'number') {
    max = max === null ? schema.exclusiveMaximum - (integer ? 1 : 0.5) : Math.min(max, schema.exclusiveMaximum - (integer ? 1 : 1e-6));
  }
  if (min !== null && max !== null && min > max) {
    fail(invalidFieldMessage(model, field, `minimum=${String(min)} 大于 maximum=${String(max)}`));
  }
  let value = variant === 'create' ? 1 : 2;
  if (min !== null) value = Math.max(value, min);
  if (max !== null) value = Math.min(value, max);
  if (integer) value = Math.round(value);
  if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
    const multiple = schema.multipleOf;
    value = Math.ceil(value / multiple) * multiple;
    if (max !== null && value > max) value = Math.floor(max / multiple) * multiple;
    if (min !== null && value < min) value = Math.ceil(min / multiple) * multiple;
  }
  if (!matchesField(model, field, value)) {
    fail(
      invalidFieldMessage(
        model,
        field,
        `无法满足数字约束 minimum=${JSON.stringify(schema.minimum ?? null)} maximum=${JSON.stringify(schema.maximum ?? null)} multipleOf=${JSON.stringify(schema.multipleOf ?? null)}`,
      ),
    );
  }
  return value;
}

function synthesizeValue(model, field, token, variant) {
  const schema = field.schema;
  if (schema.enum) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      fail(invalidFieldMessage(model, field, 'enum 不能为空或非数组'));
    }
    const value = variant === 'create'
      ? schema.enum[0]
      : schema.enum.length > 1
        ? schema.enum[schema.enum.length - 1]
        : schema.enum[0];
    if (!matchesField(model, field, value)) {
      fail(invalidFieldMessage(model, field, `enum 值 ${JSON.stringify(value)} 不符合字段约束`));
    }
    return value;
  }
  const type = schema.type ?? 'string';
  if (type === 'string') return synthesizeString(model, field, token, variant);
  if (type === 'number' || type === 'integer') return synthesizeNumber(model, field, variant);
  fail(invalidFieldMessage(model, field, `暂不支持的字段类型 ${JSON.stringify(type)}（支持 string/enum/integer/number）`));
}

function buildValues(model, variant, token, fixtureValues) {
  validateFixtureFields(model, fixtureValues, variant);
  const values = {};
  const fillAll = variant === 'update' || !model.fields.some((field) => field.required);
  for (const field of model.fields) {
    if (variant === 'create' && !field.required && !fillAll) continue;
    if (fixtureValues && Object.prototype.hasOwnProperty.call(fixtureValues, field.key)) {
      const value = fixtureValues[field.key];
      if (!matchesField(model, field, value)) {
        fail(invalidFieldMessage(model, field, `测试样例 ${variant}.${field.key} 不满足 Schema 约束`));
      }
      values[field.key] = value;
    } else {
      values[field.key] = synthesizeValue(model, field, token, variant);
    }
  }
  if (Object.keys(values).length === 0) {
    fail(`模块 ${model.moduleId} 模型 ${model.modelId} 没有可提交字段（${model.schemaFile}）`);
  }
  if (!model.validateModel(values)) {
    const first = model.validateModel.errors?.[0];
    const detail = first
      ? `${first.instancePath || '/'} ${first.message ?? 'Schema 校验失败'}`
      : 'Schema 校验失败';
    fail(
      `模块 ${model.moduleId} 的测试数据不满足模型 ${model.modelId}（${model.schemaFile}）：${detail}。` +
      `请在 ${model.fixtureFile} 提供 { "create": { ... }, "update": { ... } } 明确样例。`,
    );
  }
  return values;
}

function normalizeExpectedValue(field, value) {
  if (field.schema.type === 'string') return String(value);
  if (field.schema.type === 'number' || field.schema.type === 'integer') return Number(value);
  return value;
}

function normalizeExpectedValues(model, values) {
  const normalized = {};
  for (const field of model.fields) {
    if (!Object.prototype.hasOwnProperty.call(values, field.key)) continue;
    normalized[field.key] = normalizeExpectedValue(field, values[field.key]);
  }
  return normalized;
}

function assertJsonEqual(model, label, actual, expected) {
  if (!isDeepStrictEqual(actual, expected)) {
    fail(
      `模块 ${model.moduleId} ${label}不一致: 实际 ${JSON.stringify(actual)}，预期 ${JSON.stringify(expected)}（${model.schemaFile}）`,
    );
  }
}

function pickSearchValue(model, values) {
  const field = model.fields.find((candidate) => typeof values[candidate.key] === 'string')
    ?? model.fields.find((candidate) => Object.prototype.hasOwnProperty.call(values, candidate.key));
  if (!field) fail(`模块 ${model.moduleId} 模型 ${model.modelId} 没有可用于查询的字段（${model.schemaFile}）`);
  let text = String(values[field.key]);
  if (!text) fail(`模块 ${model.moduleId} 模型 ${model.modelId} 的查询字段为空（${model.schemaFile}）`);
  if (text.length > 100) text = text.slice(0, 100);
  return { field, text };
}

const authTokensByOrigin = new Map();
async function authTokenFor(apiBase) {
  const origin = new URL(apiBase).origin;
  if (authTokensByOrigin.has(origin)) return authTokensByOrigin.get(origin);
  const response = await fetch(`${origin}/config.js`, { signal: AbortSignal.timeout(15000) });
  const text = await response.text();
  const match = /window\.__AINS_CONFIG__\s*=\s*(\{[\s\S]*?\});/.exec(text);
  const token = match && JSON.parse(match[1]).authToken ? JSON.parse(match[1]).authToken : '';
  authTokensByOrigin.set(origin, token);
  return token;
}

async function apiRequest(apiBase, method, pathname, payload) {
  const authToken = await authTokenFor(apiBase);
  const headers = {
    ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
    ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
  };
  const response = await fetch(apiBase + pathname, {
    method,
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body };
}

async function requireApiData(apiBase, method, pathname, payload) {
  const result = await apiRequest(apiBase, method, pathname, payload);
  if (result.status < 200 || result.status >= 300 || result.body?.status !== 0) {
    fail(`API ${method} ${pathname} 失败: HTTP ${result.status} ${JSON.stringify(result.body)}`);
  }
  return result.body.data;
}

async function assertEmptyCollection(apiBase, model) {
  const list = await requireApiData(apiBase, 'GET', `${model.apiPath}?page=1&q=`);
  const items = Array.isArray(list.items) ? list.items : [];
  if (list.total !== 0 || items.length !== 0) {
    fail(
      `模块 ${model.moduleId} 的目标记录集合非空（${list.total ?? items.length} 条预存记录），拒绝写入，以免误改或误删已有数据；请在独立空数据库上运行（${model.schemaFile}）`,
    );
  }
}

async function setSearchInput(searchInput, value) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt === 0) {
      await searchInput.fill(value);
    } else {
      console.warn(
        `[record-check] setSearchInput retry attempt=${attempt} expected=${JSON.stringify(value)} actual=${JSON.stringify(await searchInput.inputValue())}`,
      );
      await searchInput.evaluate((element, nextValue) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) {
          setter.call(element, nextValue);
        } else {
          element.value = nextValue;
        }
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
      }, value);
    }
    if ((await searchInput.inputValue()) === value) return;
  }
  const finalValue = await searchInput.inputValue();
  fail(`搜索框赋值失败：期望 ${JSON.stringify(value)}，实际 ${JSON.stringify(finalValue)}`);
}

async function runAndWaitGet(page, model, expectedQuery, action, label) {
  const observed = [];
  const onResponse = (response) => {
    if (response.request().method() !== 'GET') return;
    let url;
    try {
      url = new URL(response.url());
    } catch {
      return;
    }
    if (url.origin === model.origin && url.pathname === model.apiPath) {
      observed.push(url.searchParams.get('q'));
    }
  };
  page.on('response', onResponse);
  const responsePromise = page.waitForResponse((response) => {
    if (response.request().method() !== 'GET') return false;
    let url;
    try {
      url = new URL(response.url());
    } catch {
      return false;
    }
    return url.origin === model.origin && url.pathname === model.apiPath && url.searchParams.get('q') === expectedQuery;
  }, { timeout: 15000 });
  let response;
  try {
    [response] = await Promise.all([responsePromise, action()]);
  } catch (error) {
    fail(
      `模块 ${model.moduleId} ${label} 未收到预期请求 GET ${model.apiPath}?q=${JSON.stringify(expectedQuery)}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}（期间收到 GET q=${JSON.stringify(observed)}）`,
    );
  } finally {
    page.off('response', onResponse);
  }
  if (response.status() !== 200) {
    fail(`模块 ${model.moduleId} ${label} 返回 HTTP ${response.status()}（GET ${model.apiPath}）`);
  }
  let body;
  try {
    body = await response.json();
  } catch (error) {
    fail(
      `模块 ${model.moduleId} ${label} 响应不是有效 JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (body?.status !== 0 || !body.data) {
    fail(`模块 ${model.moduleId} ${label} 响应格式异常: ${JSON.stringify(body)}`);
  }
  return body.data;
}

async function waitForHash(page, key) {
  try {
    await page.waitForFunction((expected) => {
      const raw = window.location.hash.replace(/^#\/?/, '');
      let decoded = raw;
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        decoded = raw;
      }
      return decoded === expected;
    }, key, { timeout: 10000 });
  } catch (error) {
    fail(`页面哈希未定位到 ${key}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  }
}

function fieldControl(dialog, field) {
  return dialog.getByLabel(labelPattern(field.title));
}

async function assertDialogFields(dialog, model, stage) {
  for (const field of model.fields) {
    const control = fieldControl(dialog, field);
    const count = await control.count();
    if (count !== 1) {
      fail(
        `模块 ${model.moduleId} 的标准页面在${stage}缺少字段「${field.title}」(${field.key}) 的输入控件、存在重复可访问名称或名称不匹配（模型 ${model.schemaFile}）`,
      );
    }
    const tag = await control.evaluate((element) => element.tagName.toLowerCase());
    if (field.schema.enum) {
      if (tag !== 'select') {
        fail(`模块 ${model.moduleId} 字段 ${field.key}「${field.title}」应渲染为下拉选择，实际为 <${tag}>`);
      }
    } else if (tag !== 'input') {
      fail(`模块 ${model.moduleId} 字段 ${field.key}「${field.title}」应渲染为输入框，实际为 <${tag}>`);
    }
  }
}

async function fillField(model, field, control, value) {
  if (field.schema.enum) {
    const target = String(value);
    const options = await control.locator('option').evaluateAll((nodes) =>
      nodes.map((node) => ({
        value: node.value,
        text: (node.textContent ?? '').trim(),
      })),
    );
    const option = options.find((item) => item.value === target || item.text === target);
    if (!option) {
      fail(
        `模块 ${model.moduleId} 字段 ${field.key}「${field.title}」的下拉选项缺少 ${JSON.stringify(target)}（模型 ${model.schemaFile}）`,
      );
    }
    await control.selectOption(option.value);
    return;
  }
  await control.fill(String(value));
}

async function fillDialog(dialog, model, values, stage) {
  await assertDialogFields(dialog, model, stage);
  for (const field of model.fields) {
    if (!Object.prototype.hasOwnProperty.call(values, field.key)) continue;
    await fillField(model, field, fieldControl(dialog, field), values[field.key]);
  }
}

async function submitDialog(dialog, model, actionName) {
  const button = dialog.getByRole('button', { name: actionName, exact: true });
  if ((await button.count()) !== 1) {
    fail(`模块 ${model.moduleId} 的弹窗缺少唯一的「${actionName}」按钮`);
  }
  await button.click();
  let outcome;
  try {
    outcome = await Promise.race([
      dialog.waitFor({ state: 'hidden', timeout: 15000 }).then(() => 'closed'),
      dialog.getByRole('alert').first().waitFor({ state: 'visible', timeout: 15000 }).then(() => 'alert'),
    ]);
  } catch (error) {
    fail(
      `模块 ${model.moduleId} 点击「${actionName}」后弹窗未关闭: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
    );
  }
  if (outcome === 'alert') {
    const text = (await dialog.getByRole('alert').first().innerText()).trim();
    fail(`模块 ${model.moduleId} 保存/删除失败，${text}。请核对业务规则和 ${model.fixtureFile} 中的样例`);
  }
}

async function runMutation(page, model, expected, action, label) {
  const responses = [];
  const listener = (response) => {
    let url;
    try {
      url = new URL(response.url());
    } catch {
      return;
    }
    if (!url.pathname.startsWith('/api/records/')) return;
    if (response.request().method() === 'GET') return;
    responses.push(response);
  };
  // Block a misrouted or duplicate mutation before the test can change the wrong record.
  let attempted = 0;
  const guard = route => {
    const req = route.request();
    if (req.method() === 'GET') return route.continue();
    const url = new URL(req.url());
    if (++attempted !== 1 || url.origin !== model.origin || req.method() !== expected.method || url.pathname !== expected.path) {
      return route.abort();
    }
    return route.continue();
  };
  const records = '**/api/records/**';
  await page.route(records, guard);
  page.on('response', listener);
  try {
    await action();
  } finally {
    page.off('response', listener);
    await page.unroute(records, guard);
  }
  if (attempted !== 1 || responses.length !== 1) {
    fail(
      `模块 ${model.moduleId} ${label}预期恰好 1 个写请求，实际发起 ${attempted} 个，收到 ${responses.length} 个响应`,
    );
  }
  const response = responses[0];
  const url = new URL(response.url());
  if (url.origin !== model.origin) {
    fail(`模块 ${model.moduleId} ${label}请求发往非本轮回环服务: ${response.url()}`);
  }
  if (response.request().method() !== expected.method || url.pathname !== expected.path) {
    fail(
      `模块 ${model.moduleId} ${label}实际请求目标不符: ${response.request().method()} ${url.pathname}，预期 ${expected.method} ${expected.path}`,
    );
  }
  if (response.status() !== expected.status) {
    fail(
      `模块 ${model.moduleId} ${label}返回 HTTP ${response.status()}，预期 ${expected.status}（${expected.path}）`,
    );
  }
  let requestBody;
  try {
    requestBody = response.request().postDataJSON();
  } catch (error) {
    fail(
      `模块 ${model.moduleId} ${label}请求体不是有效 JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let body;
  try {
    body = await response.json();
  } catch (error) {
    fail(
      `模块 ${model.moduleId} ${label}响应不是有效 JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (body?.status !== 0 || !body.data) {
    fail(`模块 ${model.moduleId} ${label}响应格式异常: ${JSON.stringify(body)}`);
  }
  return { requestBody, responseBody: body.data, url };
}

async function assertTableFields(panel, model) {
  const table = panel.getByRole('table');
  await table.waitFor({ state: 'visible', timeout: 15000 });
  const headers = table.getByRole('columnheader');
  if ((await headers.count()) !== model.fields.length + 1) {
    fail(
      `模块 ${model.moduleId} 的标准页面表格应有 ${model.fields.length + 1} 列，实际 ${await headers.count()} 列（模型 ${model.schemaFile}）`,
    );
  }
  for (const field of model.fields) {
    const count = await table.getByRole('columnheader', { name: field.title, exact: true }).count();
    if (count !== 1) {
      fail(
        `模块 ${model.moduleId} 的标准页面表格缺少字段列「${field.title}」(${field.key}) 或列名重复（模型 ${model.schemaFile}）`,
      );
    }
  }
}

async function uniqueDataRow(panel, model, stage) {
  const rows = panel.locator('tbody tr');
  const count = await rows.count();
  if (count !== 1) {
    fail(
      `模块 ${model.moduleId} 在${stage}时表格中应有恰好 1 行本次创建的记录，实际 ${count} 行（模型 ${model.schemaFile}）`,
    );
  }
  return rows;
}

async function assertRowValues(row, model, values, stage) {
  const cells = row.getByRole('cell');
  const count = await cells.count();
  if (count !== model.fields.length + 1) {
    fail(
      `模块 ${model.moduleId} 在${stage}时表格行应有 ${model.fields.length + 1} 个单元格，实际 ${count} 个`,
    );
  }
  for (let index = 0; index < model.fields.length; index += 1) {
    const field = model.fields[index];
    const expected = Object.prototype.hasOwnProperty.call(values, field.key)
      ? String(normalizeExpectedValue(field, values[field.key]))
      : '—';
    const text = (await cells.nth(index).innerText()).trim();
    if (text !== expected) {
      fail(
        `模块 ${model.moduleId} 在${stage}时字段「${field.title}」显示为 ${JSON.stringify(text)}，预期 ${JSON.stringify(expected)}（模型 ${model.schemaFile}）`,
      );
    }
  }
}

async function openModelPage(page, model, artifactDir) {
  const navigation = page.getByRole('navigation');
  const buttons = navigation.getByRole('button', { name: model.title, exact: true });
  const buttonCount = await buttons.count();
  if (buttonCount < model.expectedButtonCount) {
    const available = await navigation.getByRole('button').allInnerTexts();
    const sameTitleModels = model.sameTitleModels ?? [{ moduleId: model.moduleId, schemaFile: model.schemaFile }];
    const subject = sameTitleModels.length === 1
      ? `模块 ${model.moduleId}`
      : `同标题模块 ${sameTitleModels.map((candidate) => candidate.moduleId).join(', ')}`;
    fail(
      `${subject} 的标准页面「${model.title}」缺失或同标题页面数量不足（导航 ${buttonCount} 个，预期 ${sameTitleModels.length} 个；模型 ${sameTitleModels.map((candidate) => candidate.schemaFile).join(', ')}）；当前导航: ${JSON.stringify(available)}`,
    );
  }
  const pageKey = `page:${model.moduleId}:${model.modelId}`;
  // Exercise the actual navigation buttons even when multiple modules share a title.
  for (let index = 0; index < buttonCount; index++) {
    await buttons.nth(index).click();
    if (new URL(page.url()).hash === '#' + pageKey) break;
  }
  await waitForHash(page, pageKey);
  const panels = page.getByRole('region', { name: model.title, exact: true });
  await panels.first().waitFor({ state: 'visible', timeout: 15000 });
  const panelCount = await panels.count();
  if (panelCount !== 1) {
    fail(
      `模块 ${model.moduleId} 的标准页面区域「${model.title}」数量异常: ${panelCount}（模型 ${model.schemaFile}）`,
    );
  }
  const panel = panels;
  try {
    await panel.waitFor({ state: 'visible', timeout: 15000 });
    const headings = panel.getByRole('heading', { name: model.title, exact: true });
    if ((await headings.count()) !== 1) {
      fail(`模块 ${model.moduleId} 页面标题「${model.title}」数量异常`);
    }
    await headings.waitFor({ state: 'visible', timeout: 5000 });
  } catch (error) {
    fail(
      `模块 ${model.moduleId} 的标准页面「${model.title}」无法打开或标题不匹配（模型 ${model.schemaFile}）: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
    );
  }
  const searchInput = panel.getByLabel('搜索记录');
  if ((await searchInput.count()) !== 1) {
    fail(`模块 ${model.moduleId} 的标准页面「${model.title}」缺少搜索输入框（模型 ${model.schemaFile}）`);
  }
  const initial = await runAndWaitGet(
    page,
    model,
    '',
    async () => {
      await searchInput.fill('');
      await panel.getByRole('button', { name: '查询', exact: true }).click();
    },
    '页面加载',
  );
  if (initial.total !== 0 || (initial.items ?? []).length !== 0) {
    fail(
      `模块 ${model.moduleId} 页面目标记录集合非空，拒绝写入（${model.schemaFile}）`,
    );
  }
  await panel.getByText('暂无记录', { exact: false }).waitFor({ state: 'visible', timeout: 15000 });
  await page.screenshot({
    path: path.join(artifactDir, `record-${model.moduleId}-page.png`),
    fullPage: true,
  });
  return panel;
}

async function cleanupCreated(apiBase, tracked) {
  for (const item of tracked) {
    const pathname = `/api/records/${encodeURIComponent(item.moduleId)}/${encodeURIComponent(item.id)}`;
    try {
      const current = await apiRequest(apiBase, 'GET', pathname);
      if (current.status === 404) continue;
      if (current.status !== 200 || current.body?.status !== 0 || current.body?.data?.id !== item.id) {
        console.error(`清理失败: 无法确认本次创建记录 ${item.moduleId}/${item.id}: HTTP ${current.status}`);
        continue;
      }
      const deleted = await apiRequest(
        apiBase,
        'POST',
        `${pathname}/delete`,
        { revision: current.body.data.revision },
      );
      if (deleted.status !== 200 || deleted.body?.status !== 0 || deleted.body?.data?.deleted !== true) {
        console.error(`清理失败: 删除本次创建记录 ${item.moduleId}/${item.id} 返回 HTTP ${deleted.status}`);
      }
    } catch (error) {
      console.error(
        `清理失败: 删除本次创建记录 ${item.moduleId}/${item.id} 出错: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export async function runRecordChecks({ page, baseUrl, artifactDir, localTestUrl, expectedPort = process.env.E2E_PORT }) {
  const models = loadStandardModels();
  if (models.length === 0) {
    console.log('RECORD_UI_NO_STANDARD_MODELS');
    return { models: [] };
  }
  if (!localTestUrl) {
    console.log('RECORD_UI_SKIPPED_UNSAFE_TARGET 未由 run-ui.mjs 传递本轮回环临时服务 URL，跳过通用写验收');
    return { models: [], skipped: true };
  }
  if (!isSafeLocalWriteTarget(baseUrl, localTestUrl, expectedPort)) {
    fail(
      `拒绝在非本轮回环临时服务上执行通用写验收: DEMO_URL=${baseUrl} AINS_UI_LOCAL_URL=${localTestUrl} E2E_PORT=${expectedPort ?? ''}`,
    );
  }
  const apiBase = baseUrl.replace(/\/$/, '');
  const origin = new URL(apiBase).origin;
  const stamp = Date.now().toString(36).slice(-7);
  let sequence = 0;

  for (const model of models) {
    model.origin = origin;
    const sameTitleModels = models.filter((candidate) => candidate.title === model.title);
    model.expectedButtonCount = sameTitleModels.length;
    model.sameTitleModels = sameTitleModels.map((candidate) => ({
      moduleId: candidate.moduleId,
      schemaFile: candidate.schemaFile,
    }));
    await assertEmptyCollection(apiBase, model);
  }

  const tracked = new Set();
  const results = [];
  try {
    for (const model of models) {
      const token = `${stamp}${(sequence++).toString(36)}`;
      const fixture = fixtureForModel(model);
      validateFixtureFields(model, fixture.create, 'create');
      validateFixtureFields(model, fixture.update, 'update');
      const createValues = buildValues(model, 'create', token, fixture.create);
      const updateValues = buildValues(model, 'update', token, fixture.update);
      const normalizedCreate = normalizeExpectedValues(model, createValues);
      const normalizedUpdate = normalizeExpectedValues(model, updateValues);
      const updateSearch = pickSearchValue(model, updateValues);
      const changedField = model.fields.find(
        (field) =>
          JSON.stringify(normalizedUpdate[field.key]) !== JSON.stringify(normalizedCreate[field.key]),
      );
      if (!changedField) {
        fail(
          `模块 ${model.moduleId} 的测试样例没有改变任何字段值（${model.fixtureFile}），无法验证修改`,
        );
      }
      const createMarker = Object.prototype.hasOwnProperty.call(normalizedCreate, changedField.key)
        ? String(normalizedCreate[changedField.key])
        : '—';
      const updateMarker = String(normalizedUpdate[changedField.key]);

      const panel = await openModelPage(page, model, artifactDir);

      // Create through the real UI and take the exact ID from this POST response.
      await panel.getByRole('button', { name: '新增', exact: true }).click();
      let dialog = panel.getByRole('dialog');
      await dialog.waitFor({ state: 'visible', timeout: 10000 });
      await fillDialog(dialog, model, createValues, '“新增记录”弹窗');
      const createMutation = await runMutation(
        page,
        model,
        { method: 'POST', path: model.apiPath, status: 201 },
        () => submitDialog(dialog, model, '保存'),
        '新增记录',
      );
      assertJsonEqual(model, '新增请求体', createMutation.requestBody, normalizedCreate);
      const createdRecord = createMutation.responseBody;
      if (typeof createdRecord.id !== 'string' || !createdRecord.id) {
        fail(`模块 ${model.moduleId} 新增响应缺少确切记录 ID: ${JSON.stringify(createdRecord)}`);
      }
      if (createdRecord.revision !== 1) {
        fail(`模块 ${model.moduleId} 新增响应版本异常: ${JSON.stringify(createdRecord.revision)}`);
      }
      assertJsonEqual(model, '新增响应记录值', createdRecord.values, normalizedCreate);
      const createdId = createdRecord.id;
      const trackedRecord = { moduleId: model.modelId, id: createdId };
      tracked.add(trackedRecord);

      const createdById = await requireApiData(
        apiBase,
        'GET',
        `${model.apiPath}/${encodeURIComponent(createdId)}`,
      );
      if (createdById.id !== createdId || createdById.revision !== createdRecord.revision) {
        fail(`模块 ${model.moduleId} 按确切 ID 读回的新增记录不匹配: ${JSON.stringify(createdById)}`);
      }
      assertJsonEqual(model, '按确切 ID 读回的新增记录值', createdById.values, normalizedCreate);
      const listAfterCreate = await requireApiData(apiBase, 'GET', `${model.apiPath}?page=1&q=`);
      if (
        listAfterCreate.total !== 1
        || (listAfterCreate.items ?? []).length !== 1
        || listAfterCreate.items[0].id !== createdId
      ) {
        fail(
          `模块 ${model.moduleId} 新增后目标集合应仅包含本次记录 ${createdId}: ${JSON.stringify(listAfterCreate)}`,
        );
      }

      await panel.locator('tbody tr').filter({ hasText: createMarker.slice(0, 100) }).waitFor({ state: 'visible', timeout: 15000 });
      await assertTableFields(panel, model);
      const createdRow = await uniqueDataRow(panel, model, '新增后');
      await assertRowValues(createdRow, model, createValues, '新增后');
      await page.screenshot({
        path: path.join(artifactDir, `record-${model.moduleId}-created.png`),
        fullPage: true,
      });

      // Refresh and confirm the same record ID is rendered from the API.
      const reloadData = await runAndWaitGet(
        page,
        model,
        '',
        () => page.reload({ waitUntil: 'domcontentloaded' }),
        '刷新页面',
      );
      if (reloadData.total !== 1 || reloadData.items?.[0]?.id !== createdId) {
        fail(`模块 ${model.moduleId} 刷新后未加载本次创建记录 ${createdId}: ${JSON.stringify(reloadData)}`);
      }
      const reloadedPanels = page.getByRole('region', { name: model.title, exact: true });
      if ((await reloadedPanels.count()) !== 1) {
        fail(`模块 ${model.moduleId} 刷新后页面区域不唯一（${model.title}）`);
      }
      const reloadedPanel = reloadedPanels;
      await reloadedPanel.locator('tbody tr').filter({ hasText: createMarker.slice(0, 100) }).waitFor({ state: 'visible', timeout: 15000 });
      await assertTableFields(reloadedPanel, model);
      const reloadedRow = await uniqueDataRow(reloadedPanel, model, '刷新后');
      await assertRowValues(reloadedRow, model, createValues, '刷新后');

      // Edit exactly the record created above and verify target path plus revision.
      const editButtons = reloadedRow.getByRole('button', { name: '编辑', exact: true });
      if ((await editButtons.count()) !== 1) {
        fail(`模块 ${model.moduleId} 刷新后的唯一行缺少唯一的编辑按钮`);
      }
      await editButtons.click();
      dialog = reloadedPanel.getByRole('dialog');
      await dialog.waitFor({ state: 'visible', timeout: 10000 });
      await fillDialog(dialog, model, updateValues, '“编辑记录”弹窗');
      const updatePath = `${model.apiPath}/${encodeURIComponent(createdId)}/update`;
      const updateMutation = await runMutation(
        page,
        model,
        { method: 'POST', path: updatePath, status: 200 },
        () => submitDialog(dialog, model, '保存'),
        '修改记录',
      );
      assertJsonEqual(model, '修改请求体', updateMutation.requestBody, {
        revision: createdRecord.revision,
        values: normalizedUpdate,
      });
      const updatedRecord = updateMutation.responseBody;
      if (
        updatedRecord.id !== createdId
        || updatedRecord.revision !== createdRecord.revision + 1
      ) {
        fail(
          `模块 ${model.moduleId} 修改响应目标或版本不符: ${JSON.stringify({ id: updatedRecord.id, revision: updatedRecord.revision })}`,
        );
      }
      assertJsonEqual(model, '修改响应记录值', updatedRecord.values, normalizedUpdate);
      const fetchedUpdated = await requireApiData(
        apiBase,
        'GET',
        `${model.apiPath}/${encodeURIComponent(createdId)}`,
      );
      if (fetchedUpdated.id !== createdId || fetchedUpdated.revision !== updatedRecord.revision) {
        fail(`模块 ${model.moduleId} 修改后 API 读回版本不符: ${JSON.stringify(fetchedUpdated)}`);
      }
      assertJsonEqual(model, '修改后 API 读回记录值', fetchedUpdated.values, normalizedUpdate);

      await reloadedPanel.locator('tbody tr').filter({ hasText: updateMarker.slice(0, 100) }).waitFor({ state: 'visible', timeout: 15000 });
      const updatedRow = await uniqueDataRow(reloadedPanel, model, '修改后');
      await assertRowValues(updatedRow, model, updateValues, '修改后');
      await assertTableFields(reloadedPanel, model);

      // Query matching and non-matching terms through the UI; verify exact response.
      const searchInput = reloadedPanel.getByLabel('搜索记录');
      const noMatch = `__rd2_nomatch_${stamp}_${sequence}__`;
      const noMatchData = await runAndWaitGet(
        page,
        model,
        noMatch,
        async () => {
          await setSearchInput(searchInput, noMatch);
          await reloadedPanel.getByRole('button', { name: '查询', exact: true }).click();
        },
        '查询无匹配记录',
      );
      if (noMatchData.total !== 0 || (noMatchData.items ?? []).length !== 0) {
        fail(`模块 ${model.moduleId} 查询无匹配词仍返回记录: ${JSON.stringify(noMatchData)}`);
      }
      await reloadedPanel.getByText('没有匹配记录', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });

      const matchData = await runAndWaitGet(
        page,
        model,
        updateSearch.text,
        async () => {
          await setSearchInput(searchInput, updateSearch.text);
          await reloadedPanel.getByRole('button', { name: '查询', exact: true }).click();
        },
        '查询本次记录',
      );
      if (
        matchData.total !== 1
        || (matchData.items ?? []).length !== 1
        || matchData.items[0].id !== createdId
      ) {
        fail(
          `模块 ${model.moduleId} 查询结果不唯一或不是本次创建记录 ${createdId}: ${JSON.stringify(matchData)}`,
        );
      }
      await reloadedPanel.locator('tbody tr').filter({ hasText: updateMarker.slice(0, 100) }).waitFor({ state: 'visible', timeout: 15000 });
      const searchedRow = await uniqueDataRow(reloadedPanel, model, '查询后');
      await assertRowValues(searchedRow, model, updateValues, '查询后');
      await page.screenshot({
        path: path.join(artifactDir, `record-${model.moduleId}-updated.png`),
        fullPage: true,
      });

      // Delete exactly the created ID and verify target, revision and final API state.
      const deleteButtons = searchedRow.getByRole('button', { name: '删除', exact: true });
      if ((await deleteButtons.count()) !== 1) {
        fail(`模块 ${model.moduleId} 查询后的唯一行缺少唯一的删除按钮`);
      }
      await deleteButtons.click();
      dialog = reloadedPanel.getByRole('dialog');
      await dialog.waitFor({ state: 'visible', timeout: 10000 });
      const deletePath = `${model.apiPath}/${encodeURIComponent(createdId)}/delete`;
      const deleteMutation = await runMutation(
        page,
        model,
        { method: 'POST', path: deletePath, status: 200 },
        () => submitDialog(dialog, model, '确认删除'),
        '删除记录',
      );
      assertJsonEqual(model, '删除请求体', deleteMutation.requestBody, {
        revision: updatedRecord.revision,
      });
      if (deleteMutation.responseBody.deleted !== true) {
        fail(`模块 ${model.moduleId} 删除响应异常: ${JSON.stringify(deleteMutation.responseBody)}`);
      }
      tracked.delete(trackedRecord);

      await reloadedPanel.getByText('没有匹配记录', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
      const finalGet = await apiRequest(
        apiBase,
        'GET',
        `${model.apiPath}/${encodeURIComponent(createdId)}`,
      );
      if (finalGet.status !== 404) {
        fail(`模块 ${model.moduleId} 删除后按确切 ID 查询应返回 404，实际 ${finalGet.status}`);
      }
      const finalList = await requireApiData(apiBase, 'GET', `${model.apiPath}?page=1&q=`);
      if (finalList.total !== 0 || (finalList.items ?? []).length !== 0) {
        fail(`模块 ${model.moduleId} 删除后目标集合未恢复为空: ${JSON.stringify(finalList)}`);
      }
      const clearedList = await runAndWaitGet(
        page,
        model,
        '',
        async () => {
          await setSearchInput(searchInput, '');
          await reloadedPanel.getByRole('button', { name: '查询', exact: true }).click();
        },
        '清空搜索恢复空列表',
      );
      if (clearedList.total !== 0 || (clearedList.items ?? []).length !== 0) {
        fail(`模块 ${model.moduleId} 清空搜索后目标集合未恢复为空: ${JSON.stringify(clearedList)}`);
      }
      await reloadedPanel.getByText('暂无记录', { exact: false }).waitFor({ state: 'visible', timeout: 15000 });
      results.push({ moduleId: model.moduleId, modelId: model.modelId, title: model.title });
    }
  } finally {
    await cleanupCreated(apiBase, tracked);
  }
  console.log(`RECORD_UI_PASS ${JSON.stringify(results)}`);
  return { models: results };
}
