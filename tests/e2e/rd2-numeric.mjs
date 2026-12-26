import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRecorder,
  fetchAuthHeaders,
  launchChrome,
  loadRecordModel,
  startTempServer,
  stopChild,
} from './rd2-browser.mjs';

const [, , appArg] = process.argv;
assert.ok(appArg, '用法: node tests/e2e/rd2-numeric.mjs <已安装依赖并构建的应用绝对路径>');
const appRoot = path.resolve(appArg);
assert.ok(fs.existsSync(path.join(appRoot, 'apps/server/src/main.ts')), `缺少服务入口: ${appRoot}`);
assert.ok(fs.existsSync(path.join(appRoot, 'dist/web/index.html')), `应用尚未构建 Web: ${appRoot}`);

const { artifactDir, report, check, shot, writeReport } = createRecorder(appRoot, {
  envVar: 'RD2_NUMERIC_ARTIFACT_DIR',
  defaultSubdir: 'rd2-numeric',
});
let failure;
let child;
let browser;
let page;
let tempDir;

const model = loadRecordModel(appRoot, 'contacts');
const title = model['x-ains'].title;
const entries = Object.entries(model.properties);
const required = new Set(model.required ?? []);
const nameEntry = entries.find(
  ([key, field]) =>
    required.has(key) &&
    field.type === 'string' &&
    !field.enum &&
    (field.pattern || field.minLength),
);
assert.ok(nameEntry, 'contacts 模型需要必填名称字段');
const statusEntry = entries.find(
  ([key, field]) => required.has(key) && Array.isArray(field.enum),
);
assert.ok(statusEntry, 'contacts 模型需要必填枚举字段');
const scoreEntry =
  entries.find(([, field]) => field.type === 'integer' && field.title === '评分') ??
  entries.find(([key, field]) => key === 'score' && field.type === 'integer');
assert.ok(scoreEntry, 'contacts 模型需要可选整数 score（标题评分）');
const [nameKey, nameField] = nameEntry;
const [statusKey, statusField] = statusEntry;
const [scoreKey, scoreField] = scoreEntry;
assert.equal(required.has(scoreKey), false, 'score 应为可选字段');
const nameLabel = nameField.title;
const statusLabel = statusField.title;
const scoreLabel = scoreField.title;
const statusValue = statusField.enum.includes('启用') ? '启用' : statusField.enum[0];

report.evidence.model = {
  title,
  fields: entries.map(([key, field]) => ({ key, title: field.title, type: field.type })),
  scoreKey,
};

function tryParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

try {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-rd2-numeric-'));
  const started = await startTempServer(appRoot, tempDir);
  child = started.child;
  const address = started.address;
  report.evidence.address = address;
  const authHeaders = await fetchAuthHeaders(address);
  const apiBase = address + '/api/records/contacts';

  const apiGetRecord = async (id) => {
    const response = await fetch(`${apiBase}/${id}`, { headers: authHeaders });
    assert.equal(response.status, 200, '读取记录 API 应成功');
    return (await response.json()).data;
  };
  const apiCreate = async (values) => {
    const response = await fetch(apiBase, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify(values),
    });
    const body = await response.json();
    assert.equal(response.status, 201, `创建 API 应成功: ${JSON.stringify(body)}`);
    return body.data;
  };
  const apiUpdate = async (id, revision, values) => {
    const response = await fetch(`${apiBase}/${id}/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ revision, values }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, `更新 API 应成功: ${JSON.stringify(body)}`);
    return body.data;
  };

  const initial = await apiCreate({
    [nameKey]: '数字示例',
    [statusKey]: statusValue,
    [scoreKey]: 12,
  });
  check('初始记录评分 12 且版本为 1', initial.revision === 1 && initial.values[scoreKey] === 12);

  const launched = await launchChrome();
  browser = launched.browser;
  report.evidence.browser = { executablePath: launched.executablePath, version: launched.version };
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
  });
  page = await context.newPage();
  page.setDefaultTimeout(6000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const posts = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().startsWith(apiBase)) {
      posts.push({ url: request.url(), body: request.postData() ?? '' });
    }
  });

  await page.goto(address, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: title, exact: true }).click();
  const panel = page.getByRole('region', { name: title });
  const initialRow = panel
    .locator('tbody tr')
    .filter({ has: page.getByRole('cell', { name: '数字示例', exact: true }) });
  await initialRow.getByRole('button', { name: '编辑', exact: true }).waitFor();
  await initialRow.getByRole('button', { name: '编辑', exact: true }).click();
  let dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  const nameInput = dialog.getByLabel(nameLabel);
  const statusSelect = dialog.getByLabel(statusLabel);
  const scoreInput = dialog.getByLabel(scoreLabel);
  check('编辑弹窗读取原评分 12', (await scoreInput.inputValue()) === '12');

  // 1. 整数字段使用 type="text" + inputMode="numeric"，单独负号保留在输入框内且不能提交。
  const scoreAttrs = await scoreInput.evaluate((element) => ({
    type: element.getAttribute('type'),
    inputMode: element.getAttribute('inputmode'),
  }));
  check(
    '整数控件使用 text + numeric inputMode',
    scoreAttrs.type === 'text' && scoreAttrs.inputMode === 'numeric',
    JSON.stringify(scoreAttrs),
  );
  await nameInput.fill('待保存名称');
  await scoreInput.fill('');
  await scoreInput.pressSequentially('-');
  const minusState = await scoreInput.evaluate((element) => ({
    value: element.value,
    badInput: element.validity.badInput,
  }));
  check('单独负号保留输入且不依赖浏览器 badInput', minusState.value === '-' && minusState.badInput === false, JSON.stringify(minusState));
  const postsBeforeMinus = posts.length;
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  const minusOutcome = await page
    .waitForFunction(
      (key) => {
        const openDialog = document.querySelector('dialog[open]');
        if (!openDialog) return 'closed';
        const control = openDialog.querySelector(`input[name="${key}"]`);
        return control?.getAttribute('aria-invalid') === 'true' ? 'error' : false;
      },
      scoreKey,
      { timeout: 5000 },
    )
    .then((handle) => handle.jsonValue());
  check('单独负号被拦在弹窗内', minusOutcome === 'error', String(minusOutcome));
  await dialog.getByRole('alert').first().waitFor();
  const minusAlerts = (await dialog.getByRole('alert').allInnerTexts()).join('\n');
  check(
    '单独负号显示中文整数字段错误',
    minusAlerts.includes(scoreLabel) &&
      minusAlerts.includes('整数') &&
      !/badInput|invalid|schema|CONTRACT_|STALE_|Error:/i.test(minusAlerts),
    minusAlerts,
  );
  check(
    '单独负号保留其他输入、聚焦评分且未提交',
    (await nameInput.inputValue()) === '待保存名称' &&
      (await statusSelect.inputValue()) === statusValue &&
      (await scoreInput.inputValue()) === '-' &&
      (await scoreInput.evaluate((element) => document.activeElement === element)) &&
      posts.length === postsBeforeMinus,
    JSON.stringify(posts.slice(postsBeforeMinus)),
  );
  const afterMinus = await apiGetRecord(initial.id);
  check(
    '单独负号后 API 值与版本保持',
    afterMinus.revision === 1 &&
      afterMinus.values[scoreKey] === 12 &&
      afterMinus.values[nameKey] === '数字示例',
    JSON.stringify(afterMinus),
  );
  // 标准 Playwright fill('-') 也可直接写入并被同样拦截。
  await scoreInput.fill('');
  await page.waitForFunction(
    (key) => {
      const openDialog = document.querySelector('dialog[open]');
      return Boolean(openDialog && openDialog.querySelector(`input[name="${key}"]`)?.getAttribute('aria-invalid') !== 'true');
    },
    scoreKey,
  );
  await scoreInput.fill('-');
  const postsBeforeFillMinus = posts.length;
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  const fillMinusOutcome = await page
    .waitForFunction(
      (key) => {
        const openDialog = document.querySelector('dialog[open]');
        if (!openDialog) return 'closed';
        const control = openDialog.querySelector(`input[name="${key}"]`);
        return control?.getAttribute('aria-invalid') === 'true' ? 'error' : false;
      },
      scoreKey,
      { timeout: 5000 },
    )
    .then((handle) => handle.jsonValue());
  check(
    'fill("-") 同样保留输入并被拦截且未提交',
    fillMinusOutcome === 'error' &&
      (await scoreInput.inputValue()) === '-' &&
      (await scoreInput.evaluate((element) => document.activeElement === element)) &&
      posts.length === postsBeforeFillMinus,
    JSON.stringify({ fillMinusOutcome, value: await scoreInput.inputValue(), posts: posts.slice(postsBeforeFillMinus) }),
  );
  await shot(page, 'numeric-minus-error');

  // 2. 小数 12.5 对整数字段应拒绝且不提交。
  await scoreInput.fill('12.5');
  await page.waitForFunction(
    (key) => {
      const openDialog = document.querySelector('dialog[open]');
      return Boolean(openDialog && openDialog.querySelector(`input[name="${key}"]`)?.getAttribute('aria-invalid') !== 'true');
    },
    scoreKey,
  );
  const decimalState = await scoreInput.evaluate((element) => ({
    value: element.value,
    badInput: element.validity.badInput,
  }));
  check('小数输入不是 badInput', decimalState.value === '12.5' && decimalState.badInput === false, JSON.stringify(decimalState));
  const postsBeforeDecimal = posts.length;
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  const decimalOutcome = await page
    .waitForFunction(
      (key) => {
        const openDialog = document.querySelector('dialog[open]');
        if (!openDialog) return 'closed';
        const control = openDialog.querySelector(`input[name="${key}"]`);
        return control?.getAttribute('aria-invalid') === 'true' ? 'error' : false;
      },
      scoreKey,
      { timeout: 5000 },
    )
    .then((handle) => handle.jsonValue());
  check('小数评分被拦在弹窗内', decimalOutcome === 'error', String(decimalOutcome));
  await dialog.getByRole('alert').first().waitFor();
  const decimalAlerts = (await dialog.getByRole('alert').allInnerTexts()).join('\n');
  check(
    '小数评分显示中文整数错误',
    decimalAlerts.includes(scoreLabel) && decimalAlerts.includes('整数') && !/schema|CONTRACT_|Error:/i.test(decimalAlerts),
    decimalAlerts,
  );
  check(
    '小数评分保留其他输入、聚焦评分且未提交',
    (await nameInput.inputValue()) === '待保存名称' &&
      (await scoreInput.inputValue()) === '12.5' &&
      (await scoreInput.evaluate((element) => document.activeElement === element)) &&
      posts.length === postsBeforeDecimal,
    JSON.stringify(posts.slice(postsBeforeDecimal)),
  );
  const afterDecimal = await apiGetRecord(initial.id);
  check(
    '小数评分后 API 值与版本保持',
    afterDecimal.revision === 1 &&
      afterDecimal.values[scoreKey] === 12 &&
      afterDecimal.values[nameKey] === '数字示例',
    JSON.stringify(afterDecimal),
  );
  await shot(page, 'numeric-decimal-error');

  // 3. 修正为整数后可正常保存，且一次只提交一次。
  await scoreInput.fill('13');
  const postsBeforeFix = posts.length;
  const [fixResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url() === `${apiBase}/${initial.id}/update`,
    ),
    dialog.getByRole('button', { name: '保存', exact: true }).click(),
  ]);
  check('修正整数保存返回成功', fixResponse.status() === 200, String(fixResponse.status()));
  await dialog.waitFor({ state: 'hidden' });
  await panel.getByRole('cell', { name: '13', exact: true }).waitFor();
  const fixPosts = posts.slice(postsBeforeFix);
  check(
    '修正整数只发送一次更新请求',
    fixPosts.length === 1 && fixPosts[0].url === `${apiBase}/${initial.id}/update`,
    JSON.stringify(fixPosts),
  );
  const fixBody = tryParseJson(fixPosts[0]?.body ?? '');
  check(
    '修正请求包含原修订号与整数评分',
    fixBody?.revision === 1 &&
      fixBody?.values?.[scoreKey] === 13 &&
      fixBody?.values?.[nameKey] === '待保存名称',
    JSON.stringify(fixBody),
  );
  const afterFix = await apiGetRecord(initial.id);
  check(
    '修正后 API 版本为 2 且值正确',
    afterFix.revision === 2 &&
      afterFix.values[scoreKey] === 13 &&
      afterFix.values[nameKey] === '待保存名称',
    JSON.stringify(afterFix),
  );

  // 4. 真正清空可选整数应正常提交并从记录中省略该值。
  const fixedRow = panel
    .locator('tbody tr')
    .filter({ hasText: '待保存名称' })
    .first();
  await fixedRow.getByRole('button', { name: '编辑', exact: true }).click();
  dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  const clearScoreInput = dialog.getByLabel(scoreLabel);
  check('再次编辑显示已保存评分 13', (await clearScoreInput.inputValue()) === '13');
  await clearScoreInput.fill('');
  const clearState = await clearScoreInput.evaluate((element) => ({
    value: element.value,
    badInput: element.validity.badInput,
  }));
  check('主动清空是空值且不是 badInput', clearState.value === '' && clearState.badInput === false, JSON.stringify(clearState));
  const postsBeforeClear = posts.length;
  const [clearResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url() === `${apiBase}/${initial.id}/update`,
    ),
    dialog.getByRole('button', { name: '保存', exact: true }).click(),
  ]);
  check('主动清空保存返回成功', clearResponse.status() === 200, String(clearResponse.status()));
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(
    () => !Array.from(document.querySelectorAll('.ains-records tbody td')).some((cell) => cell.textContent?.trim() === '13'),
  );
  const clearPosts = posts.slice(postsBeforeClear);
  const clearBody = tryParseJson(clearPosts[0]?.body ?? '');
  check(
    '主动清空请求省略评分并保留其他字段',
    clearPosts.length === 1 &&
      clearBody?.revision === 2 &&
      !Object.prototype.hasOwnProperty.call(clearBody?.values ?? {}, scoreKey) &&
      clearBody?.values?.[nameKey] === '待保存名称',
    JSON.stringify(clearBody),
  );
  const afterClear = await apiGetRecord(initial.id);
  check(
    '主动清空后 API 版本为 3 且评分已移除',
    afterClear.revision === 3 &&
      !Object.prototype.hasOwnProperty.call(afterClear.values, scoreKey) &&
      afterClear.values[nameKey] === '待保存名称',
    JSON.stringify(afterClear),
  );
  await shot(page, 'numeric-cleared-saved');

  // 5. 异步等待时锁定控件，失败后恢复草稿并聚焦错误提示。
  const latestRow = panel
    .locator('tbody tr')
    .filter({ hasText: '待保存名称' })
    .first();
  await latestRow.getByRole('button', { name: '编辑', exact: true }).click();
  dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  const pendingNameInput = dialog.getByLabel(nameLabel);
  const pendingScoreInput = dialog.getByLabel(scoreLabel);
  await pendingNameInput.fill('等待期间名称');
  await pendingScoreInput.fill('7');
  const external = await apiUpdate(initial.id, 3, {
    [nameKey]: '外部版本',
    [statusKey]: statusValue,
    [scoreKey]: 21,
  });
  check('外部更新产生版本 4', external.revision === 4);

  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const updateUrl = `${apiBase}/${initial.id}/update`;
  await page.route(updateUrl, async (route) => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.waitForFunction(() => {
    const openDialog = document.querySelector('dialog[open]');
    const submit = openDialog?.querySelector('button[type="submit"]');
    return Boolean(openDialog && submit && submit.disabled);
  });
  const pendingState = await dialog.evaluate((openDialog) => ({
    controls: [...openDialog.querySelectorAll('input, select, button')].map((element) => ({
      tag: element.tagName,
      label: element.getAttribute('name') || element.textContent?.trim().slice(0, 20) || '',
      disabled: element.disabled,
    })),
  }));
  check(
    '等待响应时弹窗控件全部锁定',
    pendingState.controls.length >= 5 && pendingState.controls.every((item) => item.disabled),
    JSON.stringify(pendingState),
  );
  check(
    '等待响应时草稿输入保持不变',
    (await pendingNameInput.inputValue()) === '等待期间名称' && (await pendingScoreInput.inputValue()) === '7',
  );
  releaseGate();
  await dialog.getByText(/刷新列表|已被.*修改/).first().waitFor({ timeout: 6000 });
  await page.waitForFunction(() => {
    const openDialog = document.querySelector('dialog[open]');
    const submit = openDialog?.querySelector('button[type="submit"]');
    return Boolean(openDialog && submit && !submit.disabled);
  });
  const afterConflictState = await dialog.evaluate((openDialog) => ({
    controls: [...openDialog.querySelectorAll('input, select, button')].map((element) => ({
      tag: element.tagName,
      disabled: element.disabled,
    })),
    activeRole: document.activeElement?.getAttribute('role') ?? '',
    activeText: document.activeElement?.textContent?.trim() ?? '',
  }));
  check(
    '失败后控件恢复可用且保留草稿',
    afterConflictState.controls.every((item) => !item.disabled) &&
      (await pendingNameInput.inputValue()) === '等待期间名称' &&
      (await pendingScoreInput.inputValue()) === '7',
    JSON.stringify(afterConflictState),
  );
  check(
    '失败后焦点落在恢复提示',
    afterConflictState.activeRole === 'alert' && /刷新列表|已被.*修改/.test(afterConflictState.activeText),
    JSON.stringify(afterConflictState),
  );
  await page.unroute(updateUrl);
  const afterConflict = await apiGetRecord(initial.id);
  check(
    '冲突失败未覆盖服务端新版本',
    afterConflict.revision === 4 &&
      afterConflict.values[nameKey] === '外部版本' &&
      afterConflict.values[scoreKey] === 21,
    JSON.stringify(afterConflict),
  );
  await shot(page, 'numeric-pending-conflict');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  check('全部步骤无页面脚本错误', pageErrors.length === 0, JSON.stringify(pageErrors));

  report.status = 'passed';
} catch (error) {
  failure = error;
  report.status = 'failed';
  report.error = error instanceof Error ? error.stack ?? error.message : String(error);
  if (page) {
    try {
      await shot(page, 'failure');
    } catch {
      // ignore screenshot failure
    }
  }
} finally {
  writeReport();
  if (browser) {
    try {
      await browser.close();
    } catch {
      // ignore
    }
  }
  await stopChild(child);
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
}

if (failure) {
  console.error('RD2 NUMERIC FAILED:', failure instanceof Error ? failure.stack ?? failure.message : failure);
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ status: report.status, checks: report.checks.length, screenshots: report.screenshots, artifactDir }, null, 2));
  console.log('RD2_NUMERIC_PASS');
}
