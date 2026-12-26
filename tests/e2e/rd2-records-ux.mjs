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
assert.ok(appArg, '用法: node tests/e2e/rd2-records-ux.mjs <已安装依赖并构建的应用绝对路径>');
const appRoot = path.resolve(appArg);
assert.ok(fs.existsSync(path.join(appRoot, 'apps/server/src/main.ts')), `缺少服务入口: ${appRoot}`);
assert.ok(fs.existsSync(path.join(appRoot, 'dist/web/index.html')), `应用尚未构建 Web: ${appRoot}`);

const { artifactDir, report, check, shot, writeReport } = createRecorder(appRoot, {
  envVar: 'RD2_ARTIFACT_DIR',
  defaultSubdir: 'rd2-records-ux',
});
let failure;
let child;
let browser;
let activePage;
let tempDir;

async function waitForActive(page, locator) {
  const handle = await locator.elementHandle();
  assert.ok(handle, '焦点目标不存在');
  try {
    await page.waitForFunction((element) => document.activeElement === element, handle);
  } finally {
    await handle.dispose();
  }
}

const model = loadRecordModel(appRoot, 'customer');
const title = model['x-ains'].title;
const fieldEntries = Object.entries(model.properties);
const required = new Set(model.required ?? []);
const nameEntry = fieldEntries.find(
  ([key, field]) =>
    required.has(key) &&
    field.type === 'string' &&
    !field.enum &&
    (field.pattern || field.minLength),
);
assert.ok(nameEntry, '模型需要必填名称字段');
const statusEntry = fieldEntries.find(
  ([key, field]) => required.has(key) && Array.isArray(field.enum),
);
assert.ok(statusEntry, '模型需要必填枚举字段');
const cityEntry = fieldEntries.find(
  ([key, field]) =>
    key !== nameEntry[0] &&
    key !== statusEntry[0] &&
    field.type === 'string' &&
    !field.enum &&
    field.maxLength === 64,
);
assert.ok(cityEntry, '模型需要可选 city 字符串字段（maxLength=64）');
const notesEntry = fieldEntries.find(
  ([key, field]) =>
    !required.has(key) &&
    key !== cityEntry[0] &&
    field.type === 'string' &&
    !field.enum,
);
const [nameKey, nameField] = nameEntry;
const [statusKey, statusField] = statusEntry;
const [cityKey, cityField] = cityEntry;
const [notesKey, notesField] = notesEntry ?? [];
const nameLabel = nameField.title;
const statusLabel = statusField.title;
const cityLabel = cityField.title;
const notesLabel = notesField?.title;
const statusValue = statusField.enum.includes('启用') ? '启用' : statusField.enum[0];

report.evidence.model = {
  title,
  fields: fieldEntries.map(([key, field]) => ({ key, title: field.title, type: field.type })),
  nameKey,
  statusKey,
  cityKey,
  notesKey: notesKey ?? null,
};

function customerValues({ name, city, notes }) {
  const values = {
    [nameKey]: name,
    [statusKey]: statusValue,
    [cityKey]: city,
  };
  if (notesKey) values[notesKey] = notes;
  return values;
}

function technicalErrorPattern() {
  return /violates schema|contract_violation|customer-input|must NOT|required property|instancePath|additionalProperties|stack|at\s+\S+\s*\(|Error:/i;
}

function blankErrorPattern() {
  return new RegExp(`(${nameLabel}.*(请填写|不能为空|必填)|(请填写|不能为空|必填).*${nameLabel})`);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countPosts(posts, predicate) {
  return posts.filter(predicate).length;
}

try {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-rd2-records-ux-'));
  const started = await startTempServer(appRoot, tempDir);
  child = started.child;
  const address = started.address;
  report.evidence.address = address;
  const authHeaders = await fetchAuthHeaders(address);
  const apiBase = address + '/api/records/customer';

  const apiList = async (q = '') => {
    const response = await fetch(`${apiBase}?page=1&q=${encodeURIComponent(q)}`, { headers: authHeaders });
    assert.equal(response.status, 200, '列表 API 应成功');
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

  const launched = await launchChrome();
  browser = launched.browser;
  report.evidence.browser = {
    executablePath: launched.executablePath,
    version: launched.version,
  };

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  activePage = page;
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const posts = [];
  page.on('request', (request) => {
    if (request.method() === 'POST') {
      posts.push({ url: request.url(), body: request.postData() ?? '' });
    }
  });

  await page.goto(address, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: title, exact: true }).click();
  const panel = page.getByRole('region', { name: title });
  const addButton = panel.getByRole('button', { name: '新增', exact: true });
  await addButton.waitFor({ timeout: 15000 });
  await shot(page, 'desktop-1440-empty');

  // 1. 表单错误、键盘和输入保留：打开新增，右键头 Tab/Shift+Tab 循环不应离开模态。
  await addButton.click();
  let dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  const nameInput = dialog.getByLabel(nameLabel);
  const statusSelect = dialog.getByLabel(statusLabel);
  const cityInput = dialog.getByLabel(cityLabel);
  const notesInput = notesLabel ? dialog.getByLabel(notesLabel) : null;
  check(
    '新增弹窗初始焦点在首个字段',
    await nameInput.evaluate((element) => document.activeElement === element),
    `active=${await page.evaluate(() => document.activeElement?.outerHTML?.slice(0, 120))}`,
  );

  const tabTrail = [];
  for (let index = 0; index < 8; index += 1) {
    await page.keyboard.press('Tab');
    tabTrail.push(
      await page.evaluate(() => {
        const active = document.activeElement;
        const openDialog = document.querySelector('dialog[open]');
        return {
          inDialog: Boolean(openDialog && active && openDialog.contains(active)),
          tag: active?.tagName ?? '',
          name: active?.getAttribute('name') || active?.textContent?.trim().slice(0, 20) || '',
        };
      }),
    );
  }
  check(
    'Tab 焦点被限制在弹窗内',
    tabTrail.every((item) => item.inDialog),
    JSON.stringify(tabTrail),
  );
  await page.keyboard.press('Shift+Tab');
  check(
    'Shift+Tab 焦点仍在弹窗内',
    await page.evaluate(() => {
      const active = document.activeElement;
      const openDialog = document.querySelector('dialog[open]');
      return Boolean(openDialog && active && openDialog.contains(active));
    }),
  );

  if (notesInput) await notesInput.fill('保留备注');
  await cityInput.fill('上海');
  await statusSelect.selectOption(statusValue);
  await nameInput.fill('   ');
  await nameInput.focus();
  // Enter 在字段中提交；全空白必填名称应由界面拦截，不发送请求。
  await page.keyboard.press('Enter');
  await dialog.getByRole('alert').first().waitFor();
  const blankDialogText = await dialog.innerText();
  check(
    '全空白必填名称显示可操作中文字段错误',
    blankErrorPattern().test(blankDialogText) && !technicalErrorPattern().test(blankDialogText),
    blankDialogText,
  );
  check(
    '必填错误字段标记并聚焦',
    (await nameInput.getAttribute('aria-invalid')) === 'true' &&
      Boolean(await nameInput.getAttribute('aria-describedby')) &&
      (await nameInput.evaluate((element) => document.activeElement === element)),
  );
  const blankErrorId = await nameInput.getAttribute('aria-describedby');
  if (blankErrorId) {
    const described = await dialog.locator(`#${blankErrorId}`).innerText();
    check('字段错误通过 aria-describedby 关联', blankErrorPattern().test(described), described);
  }
  check('空白错误保留城市与状态输入', (await cityInput.inputValue()) === '上海' && (await statusSelect.inputValue()) === statusValue);
  if (notesInput) {
    check('空白错误保留其他已填字段', (await notesInput.inputValue()) === '保留备注');
  }
  check(
    '空白校验拦截时不发送创建请求',
    countPosts(posts, (item) => item.url === apiBase) === 0,
    JSON.stringify(posts),
  );

  // 2. 服务端契约失败：绕过浏览器 maxLength 到达服务端，界面显示中文字段错误。
  await nameInput.fill('青山');
  await cityInput.evaluate((element, value) => {
    element.value = value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }, '城'.repeat(65));
  const [contractResponse] = await Promise.all([
    page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url() === apiBase,
    ),
    dialog.getByRole('button', { name: '保存', exact: true }).click(),
  ]);
  check('超长城市触发真实服务端 422', contractResponse.status() === 422, String(contractResponse.status()));
  await dialog.getByText(new RegExp(`(${escapeRegExp(cityLabel)}|${escapeRegExp(String(cityField.maxLength))})`)).first().waitFor();
  const contractDialogText = await dialog.innerText();
  check(
    '服务端契约失败不展示英文 Schema 或内部标识',
    !technicalErrorPattern().test(contractDialogText),
    contractDialogText,
  );
  check(
    '服务端字段错误使用中文字段名并可操作',
    contractDialogText.includes(cityLabel) &&
      contractDialogText.includes(String(cityField.maxLength)) &&
      (await cityInput.getAttribute('aria-invalid')) === 'true' &&
      (await cityInput.evaluate((element) => document.activeElement === element)),
    contractDialogText,
  );
  if (notesInput) {
    check('服务端错误保留名称及其他输入', (await nameInput.inputValue()) === '青山' && (await notesInput.inputValue()) === '保留备注');
  } else {
    check('服务端错误保留名称输入', (await nameInput.inputValue()) === '青山');
  }
  check('服务端拒绝创建后列表仍为空', (await apiList()).total === 0);
  await shot(page, 'desktop-1440-server-contract-error');

  // 3. 修正后保存，连续两次提交只发送一次请求。
  await cityInput.fill('上海');
  const createPostsBefore = countPosts(posts, (item) => item.url === apiBase);
  await dialog.locator('form').evaluate((form) => {
    form.requestSubmit();
    form.requestSubmit();
  });
  await dialog.waitFor({ state: 'hidden' });
  await panel.getByRole('cell', { name: '上海', exact: true }).waitFor();
  await waitForActive(page, addButton);
  check(
    '修正后保存只发送一次创建请求',
    countPosts(posts, (item) => item.url === apiBase) - createPostsBefore === 1,
    JSON.stringify(posts.filter((item) => item.url === apiBase)),
  );
  const createdList = await apiList();
  check('创建后 API 记录为 1 条', createdList.total === 1);
  const firstRecord = createdList.items[0];
  check(
    '创建后 API 值正确',
    firstRecord.values[nameKey] === '青山' &&
      firstRecord.values[cityKey] === '上海' &&
      (!notesKey || firstRecord.values[notesKey] === '保留备注'),
    JSON.stringify(firstRecord.values),
  );
  check(
    '保存关闭后焦点回到新增按钮',
    await addButton.evaluate((element) => document.activeElement === element),
  );
  await shot(page, 'desktop-1440-after-create');

  // 4. 第二位同名不同城市客户：复核区必须不同，取消/ Esc 不写入，确认只删目标。
  const secondRecord = await apiCreate(
    customerValues({ name: '青山', city: '苏州', notes: '第二位客户' }),
  );
  await panel.getByRole('button', { name: '查询', exact: true }).click();
  await panel.getByRole('cell', { name: '苏州', exact: true }).waitFor();
  const rowByCell = (cellText) =>
    panel
      .locator('tbody tr')
      .filter({ has: page.getByRole('cell', { name: cellText, exact: true }) });
  const rowA = rowByCell('上海');
  const rowB = rowByCell('苏州');
  const deleteButtonA = rowA.getByRole('button', { name: '删除', exact: true });
  const deleteButtonB = rowB.getByRole('button', { name: '删除', exact: true });
  await shot(page, 'desktop-1440-two-same-name');

  await deleteButtonA.click();
  dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  const reviewA = dialog.getByRole('group', { name: '待删除记录' });
  await reviewA.waitFor();
  const reviewTextA = await reviewA.innerText();
  report.evidence.deleteReviewA = reviewTextA;
  check(
    '删除复核区展示名称和城市差异',
    reviewTextA.includes('青山') && reviewTextA.includes(cityLabel) && reviewTextA.includes('上海'),
    reviewTextA,
  );
  check('删除复核区不展示内部 ID', !reviewTextA.includes(firstRecord.id), reviewTextA);
  await shot(page, 'desktop-1440-delete-review-a');

  const cancelButton = dialog.getByRole('button', { name: '取消', exact: true });
  const confirmButton = dialog.getByRole('button', { name: '确认删除', exact: true });
  check(
    '删除弹窗初始焦点避开危险按钮',
    await cancelButton.evaluate((element) => document.activeElement === element),
  );
  await page.keyboard.press('Tab');
  check(
    '删除弹窗 Tab 到确认按钮',
    await confirmButton.evaluate((element) => document.activeElement === element),
  );
  await page.keyboard.press('Tab');
  check(
    '删除弹窗 Tab 循环回取消按钮',
    await cancelButton.evaluate((element) => document.activeElement === element),
  );
  await page.keyboard.press('Shift+Tab');
  check(
    '删除弹窗 Shift+Tab 回到确认按钮',
    await confirmButton.evaluate((element) => document.activeElement === element),
  );
  const focusRing = await confirmButton.evaluate((element) => {
    const style = getComputedStyle(element);
    return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth };
  });
  check(
    '键盘焦点有可见轮廓',
    focusRing.outlineStyle !== 'none' && Number.parseFloat(focusRing.outlineWidth) > 0,
    JSON.stringify(focusRing),
  );

  const deleteCountBefore = countPosts(posts, (item) => item.url.includes('/delete'));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await waitForActive(page, deleteButtonA);
  check('Esc 关闭删除弹窗且不写入', countPosts(posts, (item) => item.url.includes('/delete')) === deleteCountBefore);
  check(
    'Esc 关闭后焦点回到删除按钮',
    await deleteButtonA.evaluate((element) => document.activeElement === element),
  );

  await deleteButtonA.click();
  dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  const reopenedReviewA = await dialog.getByRole('group', { name: '待删除记录' }).innerText();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await waitForActive(page, deleteButtonA);
  check(
    '取消删除不写入且焦点归位',
    countPosts(posts, (item) => item.url.includes('/delete')) === deleteCountBefore &&
      (await deleteButtonA.evaluate((element) => document.activeElement === element)),
  );

  await deleteButtonB.click();
  dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  const reviewB = dialog.getByRole('group', { name: '待删除记录' });
  const reviewTextB = await reviewB.innerText();
  report.evidence.deleteReviewB = reviewTextB;
  check(
    '两位同名客户的复核区确实不同',
    reopenedReviewA !== reviewTextB && reviewTextA !== reviewTextB,
    `A=${reviewTextA}\nB=${reviewTextB}`,
  );
  check(
    '第二位复核区包含苏州且不含内部 ID',
    reviewTextB.includes('苏州') &&
      reviewTextB.includes(cityLabel) &&
      !reviewTextB.includes(secondRecord.id),
    reviewTextB,
  );
  await shot(page, 'desktop-1440-delete-review-b');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });

  await deleteButtonA.click();
  dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  const deletePostsBeforeConfirm = countPosts(posts, (item) => item.url.includes('/delete'));
  await dialog.getByRole('button', { name: '确认删除', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await panel.getByRole('cell', { name: '上海', exact: true }).waitFor({ state: 'detached' });
  check(
    '确认删除只发送一次删除请求',
    countPosts(posts, (item) => item.url.includes('/delete')) - deletePostsBeforeConfirm === 1,
    JSON.stringify(posts.filter((item) => item.url.includes('/delete'))),
  );
  const deleteRequests = posts.filter(
    (item) => item.url === `${apiBase}/${firstRecord.id}/delete`,
  );
  report.evidence.deleteRequests = deleteRequests;
  report.evidence.allDeleteRequests = posts.filter((item) => item.url.includes('/delete'));
  check(
    '删除请求针对目标记录及版本',
    deleteRequests.length === 1 &&
      documentRevisionMatches(deleteRequests[0].body, firstRecord.revision),
    JSON.stringify(deleteRequests),
  );
  function documentRevisionMatches(body, revision) {
    try {
      return JSON.parse(body).revision === revision;
    } catch {
      return false;
    }
  }
  const afterDelete = await apiList();
  check(
    '确认后 API 只删除目标记录',
    afterDelete.total === 1 &&
      afterDelete.items.length === 1 &&
      afterDelete.items[0].id === secondRecord.id &&
      afterDelete.items[0].values[cityKey] === '苏州',
    JSON.stringify(afterDelete),
  );
  check('目标记录 API 返回 404', (await fetch(`${apiBase}/${firstRecord.id}`, { headers: authHeaders })).status === 404);
  const remainingResponse = await fetch(`${apiBase}/${secondRecord.id}`, { headers: authHeaders });
  const remaining = (await remainingResponse.json()).data;
  check(
    '未删除的同名记录保持原值',
    remainingResponse.status === 200 && remaining.values[cityKey] === '苏州' && remaining.values[nameKey] === '青山',
    JSON.stringify(remaining),
  );
  check(
    '删除后列表只保留正确记录',
    (await panel.getByRole('cell', { name: '上海', exact: true }).count()) === 0 &&
      (await panel.getByRole('cell', { name: '苏州', exact: true }).count()) === 1,
  );
  await page.waitForFunction(() => {
    const region = document.querySelector('.ains-records');
    return Boolean(region && region.contains(document.activeElement));
  });
  check(
    '删除完成后焦点仍在记录区域',
    await panel.evaluate((element) => element.contains(document.activeElement)),
    await page.evaluate(() => document.activeElement?.outerHTML?.slice(0, 120)),
  );
  await shot(page, 'desktop-1440-after-delete');

  // 5. 业务冲突提示可行的恢复路径，并在刷新后拿到最新数据。
  const updatedRemotely = await apiUpdate(
    secondRecord.id,
    secondRecord.revision,
    customerValues({ name: '青山', city: '苏州', notes: '外部更新' }),
  );
  check('外部更新产生新版本', updatedRemotely.revision === secondRecord.revision + 1);
  const rowBStale = rowByCell('苏州');
  await rowBStale.getByRole('button', { name: '编辑', exact: true }).click();
  dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  if (notesKey) await dialog.getByLabel(notesLabel).fill('本地修改');
  const [conflictResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && response.url().includes('/update'),
    ),
    dialog.getByRole('button', { name: '保存', exact: true }).click(),
  ]);
  check('过期版本保存触发 409', conflictResponse.status() === 409, String(conflictResponse.status()));
  await dialog.getByText(/已被.*修改|记录已更新|刷新列表/).first().waitFor();
  const conflictText = await dialog.innerText();
  check(
    '冲突提示为中文且不泄露内部错误码',
    !/STALE_RECORD|CONTRACT_|violates schema|Error:/i.test(conflictText),
    conflictText,
  );
  const recoverButton = dialog.getByRole('button', { name: /刷新列表/ });
  await recoverButton.waitFor();
  await shot(page, 'desktop-1440-conflict');
  await recoverButton.click();
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => {
    const region = document.querySelector('.ains-records');
    return Boolean(region && region.contains(document.activeElement));
  });
  check(
    '冲突恢复关闭后焦点仍在记录区域',
    await panel.evaluate((element) => element.contains(document.activeElement)),
  );
  await rowByCell('苏州').getByRole('button', { name: '编辑', exact: true }).click();
  dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  if (notesKey) {
    check(
      '冲突恢复刷新后编辑表单读取最新值',
      (await dialog.getByLabel(notesLabel).inputValue()) === '外部更新',
      await dialog.getByLabel(notesLabel).inputValue(),
    );
  }
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });

  // 6. 窄屏 375x812：列表与操作区不横向滚动，操作可见可点。
  const longCity = '长'.repeat(64);
  const narrowRecord = await apiCreate(
    customerValues({ name: '窄屏客户', city: longCity, notes: '用于窄屏检查的长文本' }),
  );
  const narrowContext = await browser.newContext({
    viewport: { width: 375, height: 812 },
    locale: 'zh-CN',
  });
  const narrowPage = await narrowContext.newPage();
  const narrowErrors = [];
  narrowPage.on('pageerror', (error) => narrowErrors.push(error.message));
  await narrowPage.goto(address, { waitUntil: 'domcontentloaded' });
  await narrowPage.getByRole('button', { name: title, exact: true }).click();
  const narrowPanel = narrowPage.getByRole('region', { name: title });
  await narrowPanel.getByRole('button', { name: '新增', exact: true }).waitFor();
  const narrowLongRow = narrowPanel.locator('tbody tr').filter({ hasText: longCity });
  await narrowLongRow.waitFor();
  await shot(narrowPage, 'narrow-375-list');

  const narrowLayout = await narrowPage.evaluate(() => {
    const panel = document.querySelector('.ains-records');
    const table = panel?.querySelector('table');
    const scroller = table?.parentElement;
    const panelRect = panel?.getBoundingClientRect();
    return {
      innerWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      panelLeft: panelRect?.left ?? -1,
      panelRight: panelRect?.right ?? -1,
      panelScrollWidth: panel?.scrollWidth ?? -1,
      panelClientWidth: panel?.clientWidth ?? -1,
      tableScrollWidth: table?.scrollWidth ?? -1,
      scrollerScrollWidth: scroller?.scrollWidth ?? -1,
      scrollerClientWidth: scroller?.clientWidth ?? -1,
    };
  });
  report.evidence.narrowLayout = narrowLayout;
  check(
    '窄屏页面无横向溢出',
    narrowLayout.docScrollWidth <= narrowLayout.innerWidth + 1 &&
      narrowLayout.panelLeft >= 0 &&
      narrowLayout.panelRight <= narrowLayout.innerWidth + 1 &&
      narrowLayout.panelScrollWidth <= narrowLayout.panelClientWidth + 1,
    JSON.stringify(narrowLayout),
  );
  check(
    '窄屏列表滚动容器无横向溢出',
    narrowLayout.scrollerScrollWidth <= narrowLayout.scrollerClientWidth + 1,
    JSON.stringify(narrowLayout),
  );

  const actionButtons = narrowPanel.locator('tbody button');
  const actionButtonCount = await actionButtons.count();
  const actionChecks = [];
  for (let index = 0; index < actionButtonCount; index += 1) {
    const button = actionButtons.nth(index);
    await button.scrollIntoViewIfNeeded();
    actionChecks.push(
      await button.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(centerX, centerY);
        return {
          name: element.textContent?.trim() ?? '',
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
          inViewport:
            rect.left >= 0 &&
            rect.right <= window.innerWidth + 1 &&
            rect.top >= 0 &&
            rect.bottom <= window.innerHeight + 1,
          hittable: Boolean(hit && (hit === element || element.contains(hit))),
        };
      }),
    );
  }
  check(
    '窄屏每行编辑和删除按钮完整可点',
    actionChecks.length >= 4 &&
      actionChecks.every((item) => item.inViewport && item.hittable && item.width >= 24 && item.height >= 24),
    JSON.stringify(actionChecks),
  );

  await narrowLongRow.getByRole('button', { name: '删除', exact: true }).click();
  let narrowDialog = narrowPage.getByRole('dialog');
  await narrowDialog.waitFor({ state: 'visible' });
  await narrowDialog.getByRole('group', { name: '待删除记录' }).waitFor();
  const narrowDialogCheck = await narrowDialog.evaluate((dialog) => {
    const rect = dialog.getBoundingClientRect();
    const buttons = [...dialog.querySelectorAll('button')].map((button) => {
      const buttonRect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(
        buttonRect.left + buttonRect.width / 2,
        buttonRect.top + buttonRect.height / 2,
      );
      return {
        text: button.textContent?.trim() ?? '',
        left: buttonRect.left,
        right: buttonRect.right,
        width: buttonRect.width,
        height: buttonRect.height,
        hittable: Boolean(hit && (hit === button || button.contains(hit))),
      };
    });
    const review = dialog.querySelector('[role="group"]');
    return {
      viewport: window.innerWidth,
      left: rect.left,
      right: rect.right,
      width: rect.width,
      scrollWidth: dialog.scrollWidth,
      clientWidth: dialog.clientWidth,
      buttons,
      reviewRight: review?.getBoundingClientRect().right ?? -1,
      reviewScrollWidth: review?.scrollWidth ?? -1,
      reviewClientWidth: review?.clientWidth ?? -1,
    };
  });
  report.evidence.narrowDeleteDialog = narrowDialogCheck;
  check(
    '窄屏删除复核区与按钮不遮挡不溢出',
    narrowDialogCheck.left >= 0 &&
      narrowDialogCheck.right <= narrowDialogCheck.viewport + 1 &&
      narrowDialogCheck.scrollWidth <= narrowDialogCheck.clientWidth + 1 &&
      narrowDialogCheck.reviewRight <= narrowDialogCheck.viewport + 1 &&
      narrowDialogCheck.reviewScrollWidth <= narrowDialogCheck.reviewClientWidth + 1 &&
      narrowDialogCheck.buttons.length >= 2 &&
      narrowDialogCheck.buttons.every((item) => item.left >= 0 && item.right <= narrowDialogCheck.viewport + 1 && item.hittable),
    JSON.stringify(narrowDialogCheck),
  );
  await shot(narrowPage, 'narrow-375-delete-review');
  await narrowDialog.getByRole('button', { name: '取消', exact: true }).click();
  await narrowDialog.waitFor({ state: 'hidden' });

  await narrowPanel.getByRole('button', { name: '新增', exact: true }).click();
  narrowDialog = narrowPage.getByRole('dialog');
  await narrowDialog.waitFor({ state: 'visible' });
  const narrowNameInput = narrowDialog.getByLabel(nameLabel);
  const narrowCityInput = narrowDialog.getByLabel(cityLabel);
  await narrowCityInput.fill('上海');
  await narrowNameInput.fill('   ');
  await narrowNameInput.press('Enter');
  await narrowDialog.getByRole('alert').first().waitFor();
  const narrowErrorText = await narrowDialog.innerText();
  check(
    '窄屏表单显示中文字段错误并保留输入',
    blankErrorPattern().test(narrowErrorText) &&
      !technicalErrorPattern().test(narrowErrorText) &&
      (await narrowCityInput.inputValue()) === '上海' &&
      (await narrowNameInput.evaluate((element) => document.activeElement === element)),
    narrowErrorText,
  );
  const narrowFormCheck = await narrowDialog.evaluate((dialog) => {
    const rect = dialog.getBoundingClientRect();
    const controls = [...dialog.querySelectorAll('input,select,button')].map((control) => {
      const controlRect = control.getBoundingClientRect();
      return {
        tag: control.tagName,
        name: control.getAttribute('name') || control.textContent?.trim().slice(0, 20) || '',
        left: controlRect.left,
        right: controlRect.right,
        width: controlRect.width,
      };
    });
    return {
      viewport: window.innerWidth,
      left: rect.left,
      right: rect.right,
      scrollWidth: dialog.scrollWidth,
      clientWidth: dialog.clientWidth,
      controls,
    };
  });
  report.evidence.narrowForm = narrowFormCheck;
  check(
    '窄屏表单控件和错误区不横向溢出',
    narrowFormCheck.left >= 0 &&
      narrowFormCheck.right <= narrowFormCheck.viewport + 1 &&
      narrowFormCheck.scrollWidth <= narrowFormCheck.clientWidth + 1 &&
      narrowFormCheck.controls.every(
        (control) => control.left >= 0 && control.right <= narrowFormCheck.viewport + 1 && control.width > 0,
      ),
    JSON.stringify(narrowFormCheck),
  );
  await shot(narrowPage, 'narrow-375-form-error');
  await narrowDialog.getByRole('button', { name: '取消', exact: true }).click();
  await narrowDialog.waitFor({ state: 'hidden' });

  check('桌面与窄屏无页面脚本错误', pageErrors.length === 0 && narrowErrors.length === 0, JSON.stringify({ pageErrors, narrowErrors }));

  const finalList = await apiList();
  report.evidence.finalApi = {
    total: finalList.total,
    items: finalList.items.map((item) => ({ id: item.id, revision: item.revision, values: item.values })),
  };
  check(
    '最终 API 保留非目标记录',
    finalList.items.some((item) => item.id === secondRecord.id) &&
      finalList.items.some((item) => item.id === narrowRecord.id) &&
      !finalList.items.some((item) => item.id === firstRecord.id),
    JSON.stringify(finalList.items.map((item) => item.id)),
  );

  report.status = 'passed';
} catch (error) {
  failure = error;
  report.status = 'failed';
  report.error = error instanceof Error ? error.stack ?? error.message : String(error);
  if (activePage) {
    try {
      await shot(activePage, 'failure');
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
  console.error('RD2 RECORDS UX FAILED:', failure instanceof Error ? failure.stack ?? failure.message : failure);
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ status: report.status, checks: report.checks.length, screenshots: report.screenshots, artifactDir }, null, 2));
  console.log('RD2_RECORDS_UX_PASS');
}
