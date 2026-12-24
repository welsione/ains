const $ = selector => document.querySelector(selector);
const pages = ['总览', '架构拓扑', '模块', '服务与实例', '能力', '工作流', '任务与执行'];
const icons = [
  'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  'M9 3h6v5H9zM3 16h6v5H3zM15 16h6v5h-6zM12 8v4M6 16v-4h12v4',
  'M12 2 2 7l10 5 10-5zM2 12l10 5 10-5M2 17l10 5 10-5',
  'M3 3h18v7H3zM3 14h18v7H3zM6 6.5h2M6 17.5h2',
  'M13 2 4 14h7l-1 8 10-13h-8z',
  'M3 3h6v6H3zM15 15h6v6h-6zM9 6h6a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h6',
  'M3 6l2 2 3-4M12 6h9M3 13l2 2 3-4M12 13h9M3 20h5M12 20h9',
];
const labels = {
  ONLINE: '在线', PARTIAL: '部分在线', OFFLINE: '离线', QUEUED: '排队中', LEASED: '已租用',
  RUNNING: '执行中', COMPLETED: '已完成', SUCCEEDED: '成功', CANCELLED: '已取消',
  FAILED: '失败', TIMED_OUT: '已超时', CURRENT: '当前版本', HISTORY: '历史版本',
};
const taskStates = ['QUEUED', 'LEASED', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'CANCELLED'];
const emptyFilters = () => ({
  module: { id: '' },
  service: { serviceId: '' },
  capability: { service: '', ref: '', consumer: '' },
  workflow: { ref: '' },
  tasks: { state: '', capability: '', workerId: '' },
});
let token = '', data, detail, selected, page = 0, pending, taskPage;
let metricsData, metricsWindow = '15m';
let filters = emptyFilters();
let trail = [];
let session;
let mState = { action: '', targetId: '', reason: '', preview: null, previewIdempotencyKey: '', result: null, error: null, busy: false, commands: [], audit: [], commandsError: null };

function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children);
  return node;
}
function icon(index) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', icons[index]);
  svg.append(path);
  return svg;
}
function button(text, click, cls = 'link') {
  const b = el('button', cls, text);
  b.onclick = click;
  return b;
}
function linkNode(node, click) {
  const b = el('button', 'link');
  b.append(node);
  b.onclick = click;
  return b;
}
const muted = text => el('small', '', text);
const code = text => el('code', '', text);
const pair = (a, b) => el('div', 'pair', a, muted(b));
const badge = state => el('span', 'pill ' + state, Object.hasOwn(labels, state) ? labels[state] : state);
const date = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '暂无记录';
const list = values => values.length ? values.join(' · ') : '—';
const limit = result => result.truncated ? '仅显示最近 ' + result.items.length + ' 条' : '';
const empty = text => el('p', 'empty', text);
function panel(title, content, extra = '') {
  return el('section', 'panel', el('div', 'row', el('h2', '', title), extra), content);
}
function table(heads, rows, fallback = '暂无记录') {
  if (!rows.length) return empty(fallback);
  return el('div', 'scroll', el('table', '',
    el('thead', '', el('tr', '', ...heads.map(h => el('th', '', h)))),
    el('tbody', '', ...rows.map(row => el('tr', '', ...row.map((v, i) => {
      const cell = el('td', '', v ?? '—');
      cell.dataset.label = heads[i];
      return cell;
    }))))));
}
function linkList(values, make, fallback = '—') {
  if (!values?.length) return fallback;
  const wrap = el('span', 'links');
  values.forEach((value, index) => {
    if (index) wrap.append(' · ');
    wrap.append(make(value));
  });
  return wrap;
}
function snapshotFilters() {
  return JSON.parse(JSON.stringify(filters));
}
function jump(index, key, value) {
  trail.push({ page, filters: snapshotFilters(), label: pages[page] });
  if (trail.length > 20) trail.shift();
  if (key) filters[key] = { ...filters[key], ...value };
  page = index;
  selected = detail = undefined;
  if (index === 6) taskPage = undefined;
  render(true);
  if (index === 6 && token) refresh(true);
}
function goBack() {
  const previous = trail.pop();
  if (!previous) return;
  filters = previous.filters;
  page = previous.page;
  selected = detail = undefined;
  if (page === 6) taskPage = undefined;
  render(true);
  if (page === 6 && token) refresh(true);
}
const jumpModule = id => linkNode(code(id), () => jump(2, 'module', { id }));
const jumpService = id => linkNode(code(id), () => jump(3, 'service', { serviceId: id }));
const jumpCapability = ref => linkNode(code(ref), () => jump(4, 'capability', { service: '', ref, consumer: '' }));
const jumpWorkflow = ref => linkNode(code(ref), () => jump(5, 'workflow', { ref }));

function servicesTable(items = data.services) {
  return table(['逻辑服务', '模块', '能力版本', '关联工作流', '心跳状态', '在线实例', '活跃任务', '最近心跳'], items.map(s =>
    [pair(linkNode(s.title, () => jump(3, 'service', { serviceId: s.serviceId })), s.serviceId),
      linkList(s.modules ?? [], jumpModule), linkList(s.capabilities ?? [], jumpCapability),
      linkList(s.workflows ?? [], jumpWorkflow), badge(s.status),
      s.onlineCapabilityCount + ' / ' + s.capabilityCount, s.activeTasks, date(s.lastSeenAt)]),
  '当前应用没有声明服务能力');
}
function filterBar(fields, onApply, onClear) {
  const inputs = fields.map(({ label, value, placeholder, options, onInput }) => {
    let input;
    if (options) {
      input = el('select', '', ...options.map(({ value: optionValue, text }) => {
        const option = el('option', '', text);
        option.value = optionValue;
        option.selected = optionValue === value;
        return option;
      }));
    } else {
      input = el('input', '');
      input.value = value;
      input.placeholder = placeholder;
    }
    input.setAttribute('aria-label', label);
    if (onInput) input.oninput = () => onInput(input.value);
    return input;
  });
  return el('div', 'filters', ...inputs,
    button('查询', () => onApply(inputs), 'primary'), button('清除筛选', onClear));
}
function openRun(id) {
  return button(id, () => { selected = id; detail = undefined; render(true); refresh(true); });
}
function runs(recent) {
  const runs = data.processes.items;
  return table(['流程实例', '工作流版本', '当前步骤', '状态', '更新时间'],
    (recent ? runs.slice(0, 5) : runs).map(p =>
      [openRun(p.id), code(p.workflowId + '@' + p.workflowVersion), p.currentStep, badge(p.state), date(p.updatedAt)]),
    '还没有流程实例。业务应用发起流程后，执行记录会显示在这里。');
}
function taskRows(result) {
  return table(['步骤与能力', '状态', '尝试次数', 'Worker', '租约截止', selected ? '任务 ID' : '所属实例'],
    result.items.map(t => [
      el('div', 'pair', el('span', '', t.stepId),
        t.capabilityRef ? jumpCapability(t.capabilityRef) : muted('未绑定 · ' + t.taskType)),
      badge(t.state), t.attempt, t.workerId ?? '—', t.deadlineAt ? date(t.deadlineAt) : '—',
      selected ? code(t.id) : openRun(t.processId)]));
}
function tasks(result) {
  return panel('任务', taskRows(result), muted(limit(result)));
}
function taskParams(cursor = '') {
  const params = new URLSearchParams();
  const current = filters.tasks;
  if (current.state) params.set('state', current.state);
  if (current.capability) params.set('capability', current.capability);
  if (current.workerId) params.set('workerId', current.workerId);
  if (cursor) params.set('cursor', cursor);
  const value = params.toString();
  return value ? '?' + value : '';
}
function taskFilterBar() {
  return filterBar([
    { label: '任务状态', value: filters.tasks.state,
      options: ['', ...taskStates].map(state => ({ value: state,
        text: state ? (labels[state] ?? state) + ' · ' + state : '全部状态' })) },
    { label: '精确能力版本', value: filters.tasks.capability, placeholder: '精确能力版本 key@version' },
    { label: 'Worker ID', value: filters.tasks.workerId, placeholder: 'Worker ID' },
  ], inputs => {
    filters.tasks = { state: inputs[0].value, capability: inputs[1].value.trim(), workerId: inputs[2].value.trim() };
    render(true);
    refresh(true);
  }, () => {
    filters.tasks = { state: '', capability: '', workerId: '' };
    render(true);
    refresh(true);
  });
}
function taskPanel() {
  if (!taskPage) return panel('最近任务', taskFilterBar(), empty('正在读取任务…'));
  const result = taskPage;
  const footer = el('div', 'taskfoot',
    muted('本页 ' + result.items.length + ' 条' + (result.nextCursor ? ' · 还有更多' : '')),
    result.nextCursor ? button('加载下一页', () => loadMoreTasks(), 'link') : '');
  return panel('最近任务', el('div', '', taskFilterBar(), taskRows(result), footer));
}
async function loadMoreTasks() {
  if (!taskPage?.nextCursor || !token) return;
  const cursor = taskPage.nextCursor;
  try {
    const next = await apiGet('tasks' + taskParams(cursor), AbortSignal.timeout(8000));
    if (!taskPage || taskPage.nextCursor !== cursor) return;
    taskPage = { ...next, items: [...taskPage.items, ...next.items] };
    $('#warning').textContent = '';
    render();
  } catch (status) {
    if (status === 401 || status === 403) logout('访问被拒绝，请检查令牌和访问地址。');
    else $('#warning').textContent = '加载下一页失败，请稍后重试。';
  }
}
const metricWindows = ['5m', '15m', '1h', '6h', '24h'];
function rateLabel(metric) {
  return metric.rate === null
    ? '未知（' + (metric.unknownReason ?? 'NO_SAMPLES') + '）'
    : (metric.rate * 100).toFixed(1) + '%';
}
function metricsPanel() {
  if (!metricsData) return panel('运行指标', empty('正在读取时间窗指标…'));
  const m = metricsData;
  const selector = el('select', '', ...metricWindows.map(key => {
    const option = el('option', '', '时间窗 ' + key);
    option.value = key;
    option.selected = key === metricsWindow;
    return option;
  }));
  selector.setAttribute('aria-label', '指标时间窗');
  selector.onchange = () => { metricsWindow = selector.value; refresh(true); };
  const attemptsLabel = metric => rateLabel(metric) + '（' + metric.numerator + '/' + metric.denominator + '）';
  return panel('运行指标', el('div', 'flow',
    el('p', 'metrics-window',
      muted('窗口 ' + m.window.key + ' · ' + date(m.window.from) + ' 至 ' + date(m.window.to) +
        ' · 更新时间 ' + date(m.updatedAt)),
      muted('吞吐 ' + m.throughput.finished + ' 次 / ' + m.throughput.perMinute + ' 每分钟')),
    el('div', 'metrics metrics-four',
      ...[
        ['待领取', m.queue.waiting, '已到可领时间'],
        ['退避中', m.queue.backoff, '尚未到可领时间'],
        ['已租用', m.queue.leased, '租约未到期'],
        ['过期待扫描', m.queue.expired, '租约已到期未清理'],
      ].map(([name, value, note]) => el('div', 'metric static',
        el('div', 'row', name), el('b', '', value), muted(note)))),
    el('div', 'metrics metrics-four',
      el('div', 'metric static', el('div', 'row', '尝试成功率'), el('b', '', rateLabel(m.attempts)),
        muted('分子 ' + m.attempts.numerator + ' / 分母 ' + m.attempts.denominator + ' · 取消 ' + m.attempts.cancelled)),
      el('div', 'metric static', el('div', 'row', '流程成功率'), el('b', '', rateLabel(m.workflow)),
        muted('分子 ' + m.workflow.numerator + ' / 分母 ' + m.workflow.denominator + ' · 取消 ' + m.workflow.cancelled)),
      el('div', 'metric static', el('div', 'row', '在线 Worker'), el('b', '', m.workers.online + ' / ' + m.workers.total),
        muted('15 秒有效 · 离线 ' + m.workers.offline)),
      el('div', 'metric static', el('div', 'row', 'P95 延迟'), el('b', '', '未知'),
        muted(m.latency.unknownReason))),
    el('div', 'scroll', el('table', '',
      el('thead', '', el('tr', '', ...['能力版本', '提供者', '待领取', '退避', '过期待扫描', '租用中', '尝试成功率'].map(h => el('th', '', h)))),
      el('tbody', '', ...m.capabilities.map(c => el('tr', '',
        el('td', '', code(c.ref)), el('td', '', c.serviceId), el('td', '', c.queue.waiting),
        el('td', '', c.queue.backoff), el('td', '', c.queue.expired), el('td', '', c.queue.leased),
        el('td', '', attemptsLabel(c.attempts))))))),
    el('div', 'scroll', el('table', '',
      el('thead', '', el('tr', '', ...['逻辑服务', '状态', '待领取', '退避', '过期待扫描', '租用中', '尝试成功率'].map(h => el('th', '', h)))),
      el('tbody', '', ...m.services.map(s => el('tr', '',
        el('td', '', code(s.serviceId)), el('td', '', labels[s.status] ?? s.status),
        el('td', '', s.queue.waiting), el('td', '', s.queue.backoff),
        el('td', '', s.queue.expired), el('td', '', s.queue.leased),
        el('td', '', attemptsLabel(s.attempts))))))),
    el('p', 'metrics-window', muted('未知项：' + m.unknown.map(item => item.metric + '（' + item.unknownReason + '）').join(' · ')))),
    selector);
}
function summary() {
  const { services: nodes, workers, modules, workflows, taskCounts: t, processCounts: p } = data;
  const live = nodes.filter(s => s.status === 'ONLINE').length;
  const partial = nodes.filter(s => s.status === 'PARTIAL').length;
  const metrics = [
    [2, '已装配模块', modules.length, workflows.length + ' 个工作流版本'],
    [3, '在线服务', live + ' / ' + nodes.length, partial + ' 部分在线 · ' + (nodes.length - live - partial) + ' 离线'],
    [3, '在线 Worker', workers.filter(w => w.online).length, '最近 15 秒内有心跳'],
    [6, '排队任务', t.QUEUED ?? 0, (t.LEASED ?? 0) + ' 个任务已租用'],
    [6, '失败流程', p.FAILED ?? 0, (p.RUNNING ?? 0) + ' 个流程执行中'],
  ];
  return [el('div', 'metrics', ...metrics.map(([i, name, value, note]) =>
    button(el('div', '', el('div', 'row', name, icon(i)), el('b', '', value), muted(note)), () => go(i), 'metric'))),
    metricsPanel(),
    panel('服务状态', servicesTable(), button('查看实例 →', () => go(3))),
    panel('最近执行', runs(true), button('查看任务 →', () => go(6)))];
}
function workflowGraph(w) {
  const { total, running, completed, failed, cancelled } = w.instances;
  return panel(pair(w.title, w.ref), el('div', 'flow',
    el('div', 'relations',
      muted('模块 '), linkList(w.modules ?? [], jumpModule),
      muted(' · 服务 '), linkList(w.services ?? [], jumpService),
      muted(' · 能力 '), linkList(w.capabilities ?? [], jumpCapability)),
    el('div', 'steps', ...w.steps.map(s => el('article', '',
      el('div', 'row', el('strong', '', s.title), badge(s.serviceStatus)),
      code(s.id), jumpService(s.serviceId),
      s.capabilityRef ? jumpCapability(s.capabilityRef) : muted('未绑定 · ' + s.taskType),
      el('div', 'next', s.next ? '下一步 → ' + s.next : '流程结束')))),
    muted('实例 ' + total + '　执行中 ' + running + '　完成 ' + completed + '　失败 ' + failed + '　取消 ' + cancelled)),
    badge(w.lifecycle));
}
function inventory() {
  const types = { schema: '模型', route: '接口', workflow: '流程', page: '页面', capability: '能力', extension: '扩展' };
  const modules = data.modules.filter(m => m.id.includes(filters.module.id));
  return [
    panel('模块筛选', filterBar([
      { label: '模块 ID', value: filters.module.id, placeholder: '模块 ID' },
    ], inputs => {
      filters.module = { id: inputs[0].value.trim() };
      render();
    }, () => { filters.module = { id: '' }; render(); })),
    ...(modules.length ? modules.map(m => panel(pair(m.id, '依赖 ' + list(m.requires)),
      el('div', '', el('div', 'relations inset',
        muted('服务 '), linkList(m.services ?? [], jumpService),
        muted(' · 能力 '), linkList(m.capabilities ?? [], jumpCapability),
        muted(' · 工作流 '), linkList(m.workflows ?? [], jumpWorkflow)),
        table(['资源', '声明', '模型字段'], m.resources.map(r => [
          types[r.kind] ?? r.kind,
          r.kind === 'capability' ? jumpCapability(r.key) : r.kind === 'workflow' ? jumpWorkflow(r.key) : code(r.key),
          list(r.fields ?? [])])), '该模块未声明资源'),
      muted(list(m.entries)))) : empty('没有匹配的模块')),
  ];
}
function capabilityPage() {
  const cf = filters.capability;
  const rows = data.capabilities.filter(c =>
    (!cf.service || c.owner === cf.service) &&
    (!cf.ref || c.ref.includes(cf.ref)) &&
    (!cf.consumer || (c.consumers ?? []).some(w => w.includes(cf.consumer))));
  return [
    panel('能力筛选', filterBar([
      { label: '服务 ID', value: cf.service, placeholder: '服务 ID' },
      { label: '能力版本', value: cf.ref, placeholder: '能力版本 key@version' },
      { label: '消费工作流', value: cf.consumer, placeholder: '消费工作流 ref' },
    ], inputs => {
      filters.capability = { service: inputs[0].value.trim(), ref: inputs[1].value.trim(), consumer: inputs[2].value.trim() };
      render();
    }, () => { filters.capability = { service: '', ref: '', consumer: '' }; render(); })),
    panel('能力契约', table(['能力版本', '提供者', '模块', '按任务类型推断', '输入字段', '输出字段', '消费工作流', '操作'],
      rows.map(c => [pair(c.title, c.ref + ' · ' + c.status), jumpService(c.owner),
        linkList(c.modules ?? [], jumpModule), badge(c.online ? 'ONLINE' : 'OFFLINE'),
        list(c.inputs), list(c.outputs), linkList(c.consumers ?? [], jumpWorkflow),
        button('查看任务', () => jump(6, 'tasks', { state: '', capability: c.ref, workerId: '' }))]),
      '没有匹配的能力契约')),
    muted('心跳仅申报任务类型，无法确认具体版本可派发。'),
  ];
}
function workflowPage() {
  const fw = filters.workflow;
  const items = data.workflows.filter(w => w.ref.includes(fw.ref));
  return [
    panel('工作流筛选', filterBar([
      { label: '工作流版本', value: fw.ref, placeholder: '工作流 id@version' },
    ], inputs => { filters.workflow = { ref: inputs[0].value.trim() }; render(); },
    () => { filters.workflow = { ref: '' }; render(); })),
    ...(items.length ? items.map(workflowGraph) : [empty('没有匹配的工作流')]),
  ];
}
function servicePage() {
  const fs = filters.service;
  const items = data.services.filter(s => s.serviceId.includes(fs.serviceId));
  return [
    panel('服务筛选', filterBar([
      { label: '逻辑服务 ID', value: fs.serviceId, placeholder: '服务 ID' },
    ], inputs => { filters.service = { serviceId: inputs[0].value.trim() }; render(); },
    () => { filters.service = { serviceId: '' }; render(); })),
    panel('逻辑服务', servicesTable(items)),
    panel('Worker 实例', table(['实例 ID', '心跳', '任务类型', '最后上报', '操作'],
      data.workers.map(w => [code(w.workerId), badge(w.online ? 'ONLINE' : 'OFFLINE'), list(w.taskTypes),
        date(w.lastSeenAt), button('查看任务', () => jump(6, 'tasks', { state: '', capability: '', workerId: w.workerId }))]),
      '尚未收到 Worker 心跳'), muted('按实例去重 · 15 秒有效')),
  ];
}
function historyPanel(history) {
  if (!history?.available) {
    return panel('历史流程定义', empty('历史流程定义不可用，仅显示已记录事件。'),
      history?.reason ? muted(history.reason) : '');
  }
  const stepBadge = step => step.current
    ? el('span', 'pill QUEUED', '当前步骤')
    : step.executed
      ? el('span', 'pill SUCCEEDED', '已执行')
      : step.attempted
        ? el('span', 'pill PARTIAL', '已尝试')
        : el('span', 'pill OFFLINE', '未执行');
  const capabilityNode = ref => data.capabilities.some(c => c.ref === ref)
    ? jumpCapability(ref) : code(ref);
  const edges = history.edges?.length
    ? el('div', 'edges', ...history.edges.map(edge => el('div', 'edge',
      code(edge.from), '→', code(edge.to), muted('按 next 连接'))))
    : empty('没有记录后续步骤');
  return panel('历史流程定义（实例固定版本）', el('div', 'flow',
    el('div', 'steps', ...history.steps.map(step => el('article', '',
      el('div', 'row', el('strong', '', step.title), stepBadge(step)),
      code(step.id),
      step.serviceId ? jumpService(step.serviceId) : muted('服务未记录'),
      step.capabilityRef ? capabilityNode(step.capabilityRef) : muted('未绑定 · ' + (step.taskType ?? '—')),
      el('div', 'next', step.next ? '下一步 → ' + step.next : '流程结束')))),
    muted('按实例创建时固定的定义与 next 连接绘制'),
    edges));
}
function content() {
  if (selected) {
    const back = button('← 返回' + pages[page], () => go(page, true));
    if (!detail) return [back, empty('正在读取执行记录…')];
    const { process: p, events } = detail;
    return [back, panel(pair(p.workflowId + '@' + p.workflowVersion, p.id),
      el('p', 'inset', '当前步骤 ' + (p.currentStep ?? '—') + '　更新于 ' + date(p.updatedAt)), badge(p.state)),
      historyPanel(detail.history), tasks(detail.tasks), panel('事件时间线', table(['序号', '事件', '发生时间'],
        events.items.map(e => [e.id, code(e.type), date(e.occurredAt)])), muted(limit(events)))];
  }
  const flows = () => data.workflows.length ? data.workflows.map(workflowGraph) : [empty('尚未定义工作流')];
  const back = () => trail.length
    ? [button('← 返回' + trail.at(-1).label + '（保留筛选）', goBack)] : [];
  let items;
  switch (page) {
    case 0: items = summary(); break;
    case 1: items = [panel('模块依赖', el('div', 'edges', ...data.modules.map(m =>
      el('div', 'edge', jumpModule(m.id), muted('包含 ' + m.resources.length + ' 项资源'),
        m.requires.length ? '依赖 → ' + list(m.requires) : '无模块依赖'))), button('查看资源 →', () => go(2))),
      ...flows()]; break;
    case 2: items = inventory(); break;
    case 3: items = servicePage(); break;
    case 4: items = capabilityPage(); break;
    case 5: items = workflowPage(); break;
    case 6: items = [panel('流程实例', runs(false), muted(limit(data.processes))), taskPanel()]; break;
    case 7: items = managementContent(); break;
  }
  return [...back(), ...items];
}
function render(moveFocus = false) {
  $('#scope').textContent = data.scope.tenantId + '  /  ' + data.scope.appId;
  const sampling = data.sampling;
  const sampledAt = new Date(sampling ? sampling.sampledAt : data.sampledAt).toLocaleTimeString('zh-CN');
  $('#time').textContent = '每 10 秒刷新 · ' + (sampling
    ? '采样 ' + sampledAt + ' · ' + Math.round(sampling.durationMs) + ' ms · ' + sampling.bytes + ' B'
    : sampledAt);
  $('#title').textContent = selected ? '执行详情' : pages[page];
  document.querySelectorAll('nav button').forEach((b, i) => b.setAttribute('aria-current', i === page ? 'page' : 'false'));
  const view = $('#view');
  const prior = document.activeElement;
  const position = [...view.querySelectorAll('button')].indexOf(prior);
  view.replaceChildren(...content());
  if (moveFocus) {
    $('nav [aria-current=page]').scrollIntoView({ block: 'nearest', inline: 'nearest' });
    $('#title').focus({ preventScroll: true });
    window.scrollTo(0, 0);
  } else if (position >= 0) {
    const next = view.querySelectorAll('button')[position];
    if (next?.textContent === prior.textContent) next.focus({ preventScroll: true });
  }
}
function go(index, keepTrail = false) {
  if (!keepTrail) trail = [];
  page = index;
  selected = detail = undefined;
  if (index === 6) taskPage = undefined;
  render(true);
  if ((index === 0 || index === 6) && token) refresh(true);
  if (index === 7 && token) loadManagement();
}
function logout(message = '') {
  pending?.abort();
  pending = data = selected = detail = taskPage = metricsData = undefined;
  session = undefined; mState = { action: '', targetId: '', reason: '', preview: null, previewIdempotencyKey: '', result: null, error: null, busy: false, commands: [], audit: [], commandsError: null };
  page = 0;
  metricsWindow = '15m';
  filters = emptyFilters();
  trail = [];
  token = $('#token').value = '';
  $('#workspace').hidden = true;
  $('#login').hidden = false;
  for (const id of ['#scope', '#time', '#title', '#view', '#warning']) $(id).replaceChildren();
  $('#error').textContent = message;
  $('#token').focus();
}
async function apiGet(route, signal) {
  const r = await fetch('./api/v1/' + route, { signal, redirect: 'error', headers: { Authorization: 'Bearer ' + token } });
  if (!r.ok) throw r.status;
  return r.json();
}
async function refresh(force = false) {
  if (!token || (pending && !force)) return;
  pending?.abort();
  const request = pending = new AbortController();
  const id = selected;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const snapshot = await apiGet('snapshot', signal);
    const sessionView = await apiGet('session', signal);
    const run = id ? await apiGet('processes/' + encodeURIComponent(id), signal) : undefined;
    const taskResult = !id && page === 6 ? await apiGet('tasks' + taskParams(), signal) : undefined;
    const metricsResult = !id && page === 0
      ? await apiGet('metrics?window=' + encodeURIComponent(metricsWindow), signal) : undefined;
    if (pending !== request) return;
    const initial = !data;
    data = snapshot;
    applySession(sessionView);
    if (selected === id) detail = run;
    if (taskResult) taskPage = taskResult;
    if (metricsResult) metricsData = metricsResult;
    $('#warning').textContent = snapshot.sampling?.stale
      ? '数据已过期，当前显示上次成功采样的结果。' : '';
    $('#login').hidden = true;
    $('#workspace').hidden = false;
    render(initial);
  } catch (status) {
    if (pending !== request) return;
    if (status === 401 || status === 403) logout('访问被拒绝，请检查令牌和访问地址。');
    else if (status === 400) $('#warning').textContent = '查询条件无效或游标已失效，请重新查询。';
    else if (!data) logout('暂时无法连接应用，请稍后重试。');
    else {
      if (selected && !detail) go(page);
      $('#warning').textContent = '刷新失败，当前显示上次成功采样的数据，可能已过期。';
    }
  } finally {
    if (pending === request) pending = undefined;
  }
}
function renderNav() {
  const nav = $('nav');
  const current = page;
  nav.replaceChildren();
  pages.forEach((name, i) => {
    const item = button(name, () => go(i), 'nav');
    if (i < icons.length) item.prepend(icon(i));
    if (i === current) item.setAttribute('aria-current', 'page');
    nav.append(item);
  });
}
renderNav();
$('form').onsubmit = event => {
  event.preventDefault();
  token = $('#token').value.trim();
  $('#token').value = '';
  $('#error').textContent = token ? '连接中…' : '请输入访问令牌';
  refresh(true);
};
$('#logout').onclick = () => logout();
$('#refresh').onclick = () => refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 10000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
window.addEventListener('pagehide', () => logout());


function applySession(view) {
  const hadManagement = pages.length > 7;
  session = view;
  const canManage = Boolean(view && view.mode === 'management' && view.canManage);
  if (canManage) pages[7] = '管理操作';
  else if (hadManagement) {
    pages.length = 7;
    if (page === 7) page = 0;
  }
  if (canManage !== hadManagement) renderNav();
  if (view && view.actions && !mState.action && view.actions.length) {
    mState.action = view.actions[0].action;
  }
}

async function mgmtFetch(route, method = 'GET', body) {
  const response = await fetch('./api/v1/' + route, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.code || ('HTTP ' + response.status));
    error.code = payload.code;
    throw error;
  }
  return payload;
}

async function loadManagement() {
  if (!session || session.mode !== 'management') return;
  const permissions = session.principal?.permissions ?? [];
  try {
    const jobs = [];
    if (permissions.includes('command.read')) jobs.push(mgmtFetch('commands?limit=20').then(r => { mState.commands = r.items || []; }));
    if (permissions.includes('audit.read')) jobs.push(mgmtFetch('audit?limit=20').then(r => { mState.audit = r.items || []; }));
    await Promise.all(jobs);
    mState.commandsError = null;
  } catch (error) {
    mState.commandsError = error.message || '读取管理数据失败';
  }
  if (page === 7) render();
}

function selectedActionView() {
  return (session?.actions || []).find(item => item.action === mState.action) || null;
}

async function previewManagement() {
  const descriptor = selectedActionView();
  if (!descriptor || mState.busy) return;
  mState.busy = true;
  mState.error = null;
  mState.result = null;
  mState.preview = null;
  render();
  try {
    const preview = await mgmtFetch('commands/preview', 'POST', {
      action: descriptor.action,
      targetType: descriptor.targetType,
      targetId: mState.targetId.trim(),
      ...(mState.reason.trim() ? { reason: mState.reason.trim() } : {}),
    });
    mState.preview = preview;
    mState.previewIdempotencyKey = 'console-ui-' + preview.previewId;
  } catch (error) {
    mState.error = error.code ? error.code + '：' + error.message : String(error.message || error);
  } finally {
    mState.busy = false;
    render();
  }
}

async function confirmManagement() {
  if (!mState.preview || mState.busy) return;
  mState.busy = true;
  mState.error = null;
  render();
  try {
    const result = await mgmtFetch('commands', 'POST', {
      previewId: mState.preview.previewId,
      idempotencyKey: mState.previewIdempotencyKey,
      ...(mState.reason.trim() ? { reason: mState.reason.trim() } : {}),
    });
    mState.result = result;
    mState.preview = null;
    await loadManagement();
  } catch (error) {
    mState.error = error.code ? error.code + '：' + error.message : String(error.message || error);
    if (error.code === 'PREVIEW_STALE') mState.preview = null;
  } finally {
    mState.busy = false;
    if (page === 7) render();
  }
}

function managementContent() {
  if (!session || session.mode !== 'management' || !session.canManage) {
    return [panel('管理操作', empty('当前身份为只读，或未接入受控管理服务。'))];
  }
  const actions = session.actions || [];
  const descriptor = selectedActionView();
  const form = [];
  const select = el('select');
  select.setAttribute('aria-label', '管理动作');
  actions.forEach(action => {
    const option = el('option', '', action.label + '（' + action.targetType + '）');
    option.value = action.action;
    if (action.action === mState.action) option.selected = true;
    select.append(option);
  });
  select.onchange = () => {
    mState.action = select.value;
    mState.preview = null;
    mState.result = null;
    mState.error = null;
    render();
  };
  const target = el('input');
  target.value = mState.targetId;
  target.placeholder = descriptor ? '目标 ' + descriptor.targetType + ' 标识' : '目标标识';
  target.setAttribute('aria-label', '目标对象');
  target.oninput = () => { mState.targetId = target.value; };
  const reason = el('textarea');
  reason.value = mState.reason;
  reason.placeholder = '填写操作原因（写入审计）';
  reason.setAttribute('aria-label', '操作原因');
  reason.oninput = () => { mState.reason = reason.value; };
  const previewButton = button(mState.busy ? '读取影响中…' : '预览影响', previewManagement, 'primary');
  previewButton.disabled = mState.busy || !descriptor;
  form.push(el('div', 'filters', el('label', '', '动作', select), el('label', '', '目标', target), el('label', '', '原因', reason), previewButton));
  const panels = [panel('受控管理', el('div', '', ...form))];
  if (mState.error) panels.push(panel('错误', el('p', 'error', mState.error)));
  if (mState.result) {
    panels.push(panel('命令结果', el('div', '',
      el('p', '', '命令 ' + mState.result.commandId + ' · 状态 ' + mState.result.status + (mState.result.duplicate ? ' · 幂等重放' : '')),
      muted('修订号 ' + (mState.result.revision ?? '—') + ' · 审计 ' + (mState.result.auditEventId ?? '—')))));
  }
  if (mState.preview) {
    const preview = mState.preview;
    const blockers = preview.blockers || [];
    panels.push(panel('操作影响预览', el('div', '',
      el('p', '', preview.summary?.description || preview.action),
      muted('预览修订号 ' + preview.revision + ' · ' + (preview.allowed ? '可以提交' : '存在阻塞项')),
      blockers.length ? el('ul', '', ...blockers.map(item => el('li', '', item.code + '：' + item.message))) : empty('没有阻塞项'),
      el('div', '', button('确认提交', confirmManagement, 'primary'), button('取消', () => { mState.preview = null; render(); })))));
  }
  if (mState.commandsError) panels.push(panel('命令记录', el('p', 'error', mState.commandsError)));
  else if ((session.principal?.permissions ?? []).includes('command.read')) {
    panels.push(panel('最近命令', table(['命令', '动作', '对象', '状态', '操作人', '原因', '时间'],
      mState.commands.map(command => [code(command.commandId), command.action, command.targetId, badge(command.status), command.actor, command.reason ?? '—', date(command.updatedAt)]))));
  }
  if ((session.principal?.permissions ?? []).includes('audit.read')) {
    panels.push(panel('审计记录', table(['类型', '操作人', '对象', '原因', '时间'],
      mState.audit.map(event => [event.type, event.actor, (event.targetType ?? '') + ' ' + (event.targetId ?? ''), event.reason ?? '—', date(event.occurredAt)]))));
  }
  return panels;
}
