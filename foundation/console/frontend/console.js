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
  ACTIVE: '生效中', PAUSED: '已暂停', DRAINING: '排空中', DEPRECATED: '已弃用',
  RETIRED: '已退役', EXPIRED: '已过期', CLOSED: '已关闭',
  ACCEPTED: '已受理', PENDING: '等待中', PENDING_RECONCILIATION: '待核对',
};
const metricWindowLabels = { '5m': '5 分钟', '15m': '15 分钟', '1h': '1 小时', '6h': '6 小时', '24h': '24 小时' };
const unknownReasonLabels = {
  NO_SAMPLES: '暂无样本数据',
  QUEUE_DEADLINE_NOT_RECORDED: '未记录排队截止时间',
  BUSINESS_REJECTION_NOT_RECORDED: '未记录业务拒绝原因',
  ATTEMPT_START_TIME_NOT_RECORDED: '未记录尝试开始时间',
  NOT_REPORTED: '尚未上报',
};
const metricLabels = {
  'queue.nextDeadline': '排队截止时间',
  'attempts.businessRejected': '业务拒绝次数',
  'latency.p95': 'P95 延迟',
};
const targetTypeLabels = {
  capability: '能力版本', process: '流程实例', deployment: '部署目标',
  instance: '实例', service: '逻辑服务', workflow: '工作流', module: '模块',
};
const actionLabels = {
  'capability.pause': '暂停能力版本', 'capability.resume': '恢复能力版本',
  'capability.deprecate': '弃用能力版本', 'capability.retire': '退役能力版本',
  'instance.drain': '排空实例', 'instance.undrain': '取消排空',
  'process.cancel': '取消运行中流程',
  'deployment.restart': '重启部署实例', 'deployment.scale': '调整部署副本',
  'deployment.rollout': '发布部署版本',
};
const auditEventLabels = {
  'policy.changed': '策略已变更', 'capability.lifecycle_changed': '能力生命周期已变更',
  'change.rejected': '变更被拒绝', 'process.cancelled': '流程已取消',
  'command.failed': '命令执行失败', 'command.outcome_unknown': '命令结果待核对',
  'deployment.command.started': '部署命令已开始', 'deployment.command.succeeded': '部署命令已成功',
};
const processEventLabels = {
  'process.started': '流程已开始', 'process.completed': '流程已完成',
  'process.failed': '流程失败', 'process.cancelled': '流程已取消',
  'task.queued': '任务已排队', 'task.leased': '任务已领取',
  'task.succeeded': '任务已完成', 'task.failed': '任务失败',
  'task.timed_out': '任务超时', 'task.cancelled': '任务已取消',
  'task.retry_scheduled': '任务已安排重试', 'task.queue_wait_exceeded': '任务排队超时',
  'task.late_result_after_cancel': '取消后收到迟到的任务结果',
};
const errorCodeLabels = {
  POLICY_BLOCKED: '策略阻止', PREVIEW_STALE: '预览已失效', PREVIEW_BLOCKED: '存在阻塞项',
  PREVIEW_FORBIDDEN: '无权使用此预览', PROCESS_ALREADY_FINALIZED: '流程已结束',
  FORBIDDEN: '没有权限', SCOPE_FORBIDDEN: '应用范围不匹配', INVALID_PARAMS: '参数不正确',
  INVALID_COMMAND: '提交信息不完整', UNKNOWN_ACTION: '不支持的操作', REQUEST_CONFLICT: '请求冲突',
  UNAVAILABLE: '服务暂不可用', ADAPTER_RESULT_UNKNOWN: '结果待核对',
  DEPLOYMENT_FAILED: '部署失败', DEPLOYMENT_ADAPTER_TIMEOUT: '部署超时',
  DEPLOYMENT_ADAPTER_ERROR: '部署异常', IDEMPOTENCY_CONFLICT: '幂等键冲突',
  SOURCE_WRITE_DISABLED: '源码写入已禁用', MODULE_PREVIEW_FAILED: '模块预览失败',
  AUDIT_WRITE_FAILED: '审计写入失败', LEDGER_WRITE_FAILED: '命令记录写入失败',
};
const errorGuidance = {
  POLICY_BLOCKED: '操作被策略阻止：目标仍被引用或存在阻塞项。请先处理阻塞项，再重新预览后提交。',
  PREVIEW_STALE: '预览已失效：数据已变化、预览过期或已提交过。请重新点击“预览影响”后再提交。',
  PREVIEW_BLOCKED: '预览存在阻塞项，无法提交。请先处理阻塞项，再重新预览。',
  PREVIEW_FORBIDDEN: '该预览不属于当前身份，请重新预览后再提交。',
  PROCESS_ALREADY_FINALIZED: '流程已结束或已取消，不能再次取消。请重新选择目标并预览。',
  FORBIDDEN: '当前身份没有执行该操作的权限。',
  SCOPE_FORBIDDEN: '当前身份不属于此应用范围。',
  UNKNOWN_ACTION: '该操作不受支持，请重新选择动作后预览。',
  INVALID_COMMAND: '提交信息不完整或格式不正确，请检查后重新预览。',
  INVALID_PARAMS: '操作参数不正确，请检查后重试。',
  REQUEST_CONFLICT: '本次请求已用于其他操作，请重新预览后再提交。',
  NOT_FOUND: '未找到目标对象，请核对目标后重新预览。',
  UNAVAILABLE: '服务暂时不可用，请稍后重试。',
  ADAPTER_RESULT_UNKNOWN: '部署结果暂未确认，请稍后刷新查看命令状态，确认前不要重复提交。',
  DEPLOYMENT_FAILED: '部署操作失败，请查看命令记录或稍后重试。',
  DEPLOYMENT_ADAPTER_TIMEOUT: '部署操作超时，结果待核对，确认前不要重复提交。',
  DEPLOYMENT_ADAPTER_ERROR: '部署服务返回异常，结果待核对，确认前不要重复提交。',
  IDEMPOTENCY_CONFLICT: '该幂等键已用于不同的操作内容，请重新预览并检查提交内容。',
  SOURCE_WRITE_DISABLED: '当前环境禁止写入源码，请在非生产环境并开启源码写入开关后重试。',
  AUDIT_WRITE_FAILED: '外部操作可能已执行，但审计或结果记录写入失败，当前结果待核对，请勿重复提交。',
  LEDGER_WRITE_FAILED: '外部操作可能已执行，但命令记录写入失败，当前结果待核对，请勿重复提交。',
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
let mState = { action: '', targetId: '', reason: '', preview: null, previewIdempotencyKey: '', result: null, error: null, errorCode: null, errorRaw: null, busy: false, commands: [], audit: [], commandsError: null, focusRequest: null };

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
const badge = state => el('span', 'pill ' + (Object.hasOwn(labels, state) ? state : 'UNKNOWN'), statusLabel(state));
function statusLabel(state) {
  return Object.hasOwn(labels, state) ? labels[state] : '状态未知';
}
function targetTypeText(type) {
  return targetTypeLabels[type] ?? '对象';
}
function actionLabel(action) {
  const descriptor = (session?.actions || []).find(item => item.action === action);
  return descriptor?.label || actionLabels[action] || (action?.startsWith?.('deployment.') ? '部署操作' : '管理操作');
}
function unknownReasonLabel(reason) {
  return unknownReasonLabels[reason] ?? '暂未记录数据';
}
function metricLabel(metric) {
  return metricLabels[metric] ?? '其他指标';
}
function processEventLabel(type) {
  if (processEventLabels[type]) return processEventLabels[type];
  if (type?.startsWith?.('process.')) return '流程事件';
  if (type?.startsWith?.('task.')) return '任务事件';
  return '执行事件';
}
function auditEventLabel(type) {
  if (auditEventLabels[type]) return auditEventLabels[type];
  if (type?.startsWith?.('deployment.command.')) return '部署命令事件';
  if (type?.startsWith?.('command.')) return '命令事件';
  if (type?.startsWith?.('policy.')) return '策略变更事件';
  if (type?.startsWith?.('capability.')) return '能力变更事件';
  if (type?.startsWith?.('change.')) return '变更事件';
  if (type?.startsWith?.('process.')) return '流程事件';
  if (type?.startsWith?.('session.')) return '会话事件';
  return '管理事件';
}
function auditReasonText(reason) {
  if (!reason) return '—';
  if (errorCodeLabels[reason]) return errorCodeLabels[reason];
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(reason)) return '系统限制';
  return reason;
}
function errorCodeShort(code) {
  return errorCodeLabels[code] ?? '操作未完成';
}
function describeCommandError(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : '';
  const raw = typeof error?.message === 'string' && error.message !== code ? error.message : '';
  const message = errorGuidance[code] ?? (code
    ? '操作未完成，请稍后重试；如反复失败可展开技术详情查看原因。'
    : '无法连接服务或服务暂时不可用，请检查网络后重试。');
  return { message, code, raw };
}
function technicalDetails(items, key, summary = '技术详情') {
  const rows = items.filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '');
  if (!rows.length) return null;
  const details = el('details', 'tech-details',
    el('summary', '', summary),
    el('dl', 'tech-list', ...rows.flatMap(([term, value]) => [el('dt', '', term), el('dd', '', code(String(value)))])));
  details.dataset.techKey = key || 'details';
  return details;
}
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

function servicesTable(items = data.services, emptyText = '当前应用没有声明服务能力') {
  return table(['逻辑服务', '模块', '能力版本', '关联工作流', '心跳状态', '可见能力', '活跃任务', '最近心跳'], items.map(s =>
    [pair(linkNode(s.title, () => jump(3, 'service', { serviceId: s.serviceId })), s.serviceId),
      linkList(s.modules ?? [], jumpModule), linkList(s.capabilities ?? [], jumpCapability),
      linkList(s.workflows ?? [], jumpWorkflow), badge(s.status),
      s.onlineCapabilityCount + ' / ' + s.capabilityCount, s.activeTasks, date(s.lastSeenAt)]),
  emptyText);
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
  const query = el('button', 'primary', '查询');
  query.type = 'submit';
  const clear = button('清除筛选', onClear);
  clear.type = 'button';
  const form = el('form', 'filters', ...inputs, query, clear);
  form.onsubmit = event => {
    event.preventDefault();
    onApply(inputs);
  };
  return form;
}
function workflowByRef(workflowId, workflowVersion) {
  const ref = workflowId + '@' + workflowVersion;
  const workflows = data?.workflows || [];
  return workflows.find(workflow => workflow.ref === ref) || workflows.find(workflow => workflow.ref === workflowId) || null;
}
function workflowTitleFor(workflowId, workflowVersion) {
  return workflowByRef(workflowId, workflowVersion)?.title || '流程执行';
}
function workflowDisplayTitle(workflowId, workflowVersion) {
  return workflowByRef(workflowId, workflowVersion)?.title || '相关流程';
}
function stepDisplayTitle(workflowId, workflowVersion, stepId) {
  const workflow = workflowByRef(workflowId, workflowVersion);
  const step = (workflow?.steps || []).find(item => item.id === stepId);
  return step?.title || '后续步骤';
}
function processLabel(processId) {
  const process = (data.processes?.items || []).find(item => item.id === processId);
  return process ? workflowTitleFor(process.workflowId, process.workflowVersion) : '查看所属实例';
}
const rawUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function looksLikeRawUuid(value) {
  return typeof value === 'string' && rawUuidPattern.test(value.trim());
}
function processTargetLabel(processId) {
  const process = (data?.processes?.items || []).find(item => item.id === processId);
  if (!process) return '流程实例';
  const title = workflowTitleFor(process.workflowId, process.workflowVersion);
  return title === '流程执行' ? '流程实例' : title;
}
function targetLabelText(targetType, targetId, targetLabel) {
  if (targetLabel && !looksLikeRawUuid(targetLabel)) return targetLabel;
  if (targetType === 'process') return processTargetLabel(targetId);
  if (targetId && !looksLikeRawUuid(targetId)) return targetId;
  return targetTypeText(targetType);
}
function targetSummary(targetType, targetId, targetLabel) {
  const typeName = targetTypeText(targetType);
  const label = targetLabelText(targetType, targetId, targetLabel);
  return label && label !== typeName ? typeName + ' ' + label : typeName;
}
function openRun(id, label) {
  return button(label || '查看执行', () => { selected = id; detail = undefined; render(true); refresh(true); }, 'link id-link');
}
function runs(recent) {
  const runs = data.processes.items;
  return table(['流程实例', '工作流版本', '当前步骤', '状态', '更新时间'],
    (recent ? runs.slice(0, 5) : runs).map(p => [
      openRun(p.id, workflowTitleFor(p.workflowId, p.workflowVersion)),
      code(p.workflowId + '@' + p.workflowVersion), p.currentStep, badge(p.state), date(p.updatedAt)]),
    '还没有流程实例。业务应用发起流程后，执行记录会显示在这里。');
}
function taskRows(result) {
  const heads = ['步骤与能力', '状态', '尝试次数', '执行器', '租约截止'];
  if (!selected) heads.push('所属实例');
  return table(heads, result.items.map(t => {
    const row = [
      el('div', 'pair', el('span', '', t.stepId),
        t.capabilityRef ? jumpCapability(t.capabilityRef) : muted('未绑定 · ' + t.taskType)),
      badge(t.state), t.attempt, t.workerId ?? '—', t.deadlineAt ? date(t.deadlineAt) : '—',
    ];
    if (!selected) row.push(openRun(t.processId, processLabel(t.processId)));
    return row;
  }));
}
function tasks(result) {
  const taskTech = selected ? technicalDetails(result.items.map((task, index) => [
    '任务 ' + (index + 1),
    [task.id, task.processId, task.stepId, task.state].filter(Boolean).join(' · '),
  ]), 'tasks:' + selected) : null;
  const content = [taskRows(result), ...(taskTech ? [taskTech] : [])];
  return panel('任务', el('div', '', ...content), muted(limit(result)));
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
        text: state ? statusLabel(state) : '全部状态' })) },
    { label: '精确能力版本', value: filters.tasks.capability, placeholder: '例如 crawler.fetch@1' },
    { label: '执行器标识', value: filters.tasks.workerId, placeholder: '例如 worker-01' },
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
    ? '暂无样本数据'
    : (metric.rate * 100).toFixed(1) + '%';
}
function metricsPanel() {
  if (!metricsData) return panel('运行指标', empty('正在读取时间窗指标…'));
  const m = metricsData;
  const selector = el('select', '', ...metricWindows.map(key => {
    const option = el('option', '', '时间窗 ' + (metricWindowLabels[key] ?? key));
    option.value = key;
    option.selected = key === metricsWindow;
    return option;
  }));
  selector.setAttribute('aria-label', '指标时间窗');
  selector.onchange = () => { metricsWindow = selector.value; refresh(true); };
  const attemptsLabel = metric => rateLabel(metric) + '（' + metric.numerator + '/' + metric.denominator + '）';
  const rateCard = (title, metric, cancelled) => {
    const missing = metric.rate === null;
    const reason = missing ? unknownReasonLabel(metric.unknownReason ?? 'NO_SAMPLES') : '';
    const note = missing
      ? '暂无样本数据' + (reason && reason !== '暂无样本数据' ? '（' + reason + '）' : '') + ' · 取消 ' + cancelled
      : '分子 ' + metric.numerator + ' / 分母 ' + metric.denominator + ' · 取消 ' + cancelled;
    return el('div', 'metric static',
      el('div', 'row', title),
      el('b', '', missing ? '—' : rateLabel(metric)),
      muted(note));
  };
  const unknownTech = technicalDetails(m.unknown.map((item, index) => [
    '未采集指标 ' + (index + 1),
    item.metric + ' · ' + item.unknownReason,
  ]), 'metrics:' + (m.window?.key ?? metricsWindow));
  const panelChildren = [
    el('p', 'metrics-window',
      muted('窗口 ' + (metricWindowLabels[m.window.key] ?? '当前时间窗') + ' · ' + date(m.window.from) + ' 至 ' + date(m.window.to) +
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
      rateCard('尝试成功率', m.attempts, m.attempts.cancelled),
      rateCard('流程成功率', m.workflow, m.workflow.cancelled),
      el('div', 'metric static', el('div', 'row', '在线执行器'), el('b', '', m.workers.online + ' / ' + m.workers.total),
        muted('15 秒有效 · 离线 ' + m.workers.offline)),
      el('div', 'metric static', el('div', 'row', 'P95 延迟'), el('b', '', m.latency.p95Ms === null ? '—' : m.latency.p95Ms + ' 毫秒'),
        muted('暂无样本数据 · ' + unknownReasonLabel(m.latency.unknownReason)))),
    table(['能力版本', '提供者', '待领取', '退避', '过期待扫描', '租用中', '尝试成功率'],
      m.capabilities.map(c => [code(c.ref), c.serviceId, c.queue.waiting, c.queue.backoff,
        c.queue.expired, c.queue.leased, attemptsLabel(c.attempts)])),
    table(['逻辑服务', '状态', '待领取', '退避', '过期待扫描', '租用中', '尝试成功率'],
      m.services.map(s => [code(s.serviceId), statusLabel(s.status), s.queue.waiting, s.queue.backoff,
        s.queue.expired, s.queue.leased, attemptsLabel(s.attempts)])),
    el('p', 'metrics-window', muted(m.unknown.length
      ? '暂未采集到：' + m.unknown.map(item => metricLabel(item.metric) + '（' + unknownReasonLabel(item.unknownReason) + '）').join(' · ')
      : '所有指标均已有样本数据')),
  ];
  if (unknownTech) panelChildren.push(unknownTech);
  panelChildren.push(selector);
  return panel('运行指标', el('div', 'flow', ...panelChildren));
}

function summary() {
  const { services: nodes, workers, modules, workflows, taskCounts: t, processCounts: p } = data;
  const live = nodes.filter(s => s.status === 'ONLINE').length;
  const partial = nodes.filter(s => s.status === 'PARTIAL').length;
  const metrics = [
    [2, '已装配模块', modules.length, workflows.length + ' 个工作流版本'],
    [3, '在线服务', live + ' / ' + nodes.length, partial + ' 部分在线 · ' + (nodes.length - live - partial) + ' 离线'],
    [3, '在线执行器', workers.filter(w => w.online).length, '最近 15 秒内有心跳'],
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
      { label: '模块 ID', value: filters.module.id, placeholder: '填写模块标识' },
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
          list(r.fields ?? [])]), '该模块未声明资源')),
      muted(list(m.entries)))) : [empty('没有匹配的模块')]),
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
      { label: '服务 ID', value: cf.service, placeholder: '填写服务标识' },
      { label: '能力版本', value: cf.ref, placeholder: '例如 crawler.fetch@1' },
      { label: '消费工作流', value: cf.consumer, placeholder: '填写工作流标识' },
    ], inputs => {
      filters.capability = { service: inputs[0].value.trim(), ref: inputs[1].value.trim(), consumer: inputs[2].value.trim() };
      render();
    }, () => { filters.capability = { service: '', ref: '', consumer: '' }; render(); })),
    panel('能力契约', table(['能力版本', '提供者', '模块', '按任务类型推断', '输入字段', '输出字段', '消费工作流', '操作'],
      rows.map(c => [pair(c.title, c.ref + ' · ' + statusLabel(c.status)), jumpService(c.owner),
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
      { label: '工作流版本', value: fw.ref, placeholder: '例如 scrape-analyze-persist@2' },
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
    panel('逻辑服务', servicesTable(items, data.services.length
      ? '没有匹配的逻辑服务，请调整或清除筛选'
      : '当前应用没有声明服务能力')),
    panel('执行器实例', table(['实例标识', '心跳', '任务类型', '最后上报', '操作'],
      data.workers.map(w => [code(w.workerId), badge(w.online ? 'ONLINE' : 'OFFLINE'), list(w.taskTypes),
        date(w.lastSeenAt), button('查看任务', () => jump(6, 'tasks', { state: '', capability: '', workerId: w.workerId }))]),
      '尚未收到执行器心跳'), muted('按实例去重 · 15 秒有效')),
  ];
}
function historyPanel(history) {
  if (!history?.available) {
    const reasonText = history?.reason === 'DEFINITION_MISSING'
      ? '原流程定义缺失，无法重建历史步骤。'
      : history?.reason === 'DEFINITION_INVALID'
        ? '原流程定义无效，无法重建历史步骤。'
        : '';
    return panel('历史流程定义', empty('历史流程定义不可用，仅显示已记录事件。'),
      reasonText ? muted(reasonText) : '');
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
      code(edge.from), '→', code(edge.to), muted('按步骤后续关系连接'))))
    : empty('没有记录后续步骤');
  return panel('历史流程定义（实例固定版本）', el('div', 'flow',
    el('div', 'steps', ...history.steps.map(step => el('article', '',
      el('div', 'row', el('strong', '', step.title), stepBadge(step)),
      code(step.id),
      step.serviceId ? jumpService(step.serviceId) : muted('服务未记录'),
      step.capabilityRef ? capabilityNode(step.capabilityRef) : muted('未绑定 · ' + (step.taskType ?? '—')),
      el('div', 'next', step.next ? '下一步 → ' + step.next : '流程结束')))),
    muted('按实例创建时固定的定义与步骤后续关系绘制'),
    edges));
}
function content() {
  if (selected) {
    const back = button('← 返回' + pages[page], () => go(page, true));
    if (!detail) return [back, empty('正在读取执行记录…')];
    const { process: p, events } = detail;
    const workflow = (data.workflows || []).find(w => w.ref === p.workflowId + '@' + p.workflowVersion);
    const processTech = technicalDetails([
      ['流程编号', p.id],
      ['工作流版本', p.workflowId + '@' + p.workflowVersion],
    ], 'process:' + p.id);
    const detailChildren = [
      el('p', '', '当前步骤 ' + (p.currentStep ?? '—') + '　更新于 ' + date(p.updatedAt)),
      ...(processTech ? [processTech] : []),
    ];
    const timelineTech = technicalDetails(events.items.map(e => ['事件 ' + e.id, e.type]), 'events:' + p.id);
    const timelineChildren = [
      table(['序号', '事件', '发生时间'],
        events.items.map(e => [e.id, processEventLabel(e.type), date(e.occurredAt)])),
      muted(limit(events)),
      ...(timelineTech ? [timelineTech] : []),
    ];
    return [back, panel(pair(workflow?.title ?? '流程执行', workflow?.ref ?? (p.workflowId + '@' + p.workflowVersion)),
      el('div', 'inset', ...detailChildren), badge(p.state)),
      historyPanel(detail.history), tasks(detail.tasks), panel('事件时间线', el('div', '', ...timelineChildren))];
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
    ? '采样 ' + sampledAt + ' · 耗时 ' + Math.round(sampling.durationMs) + ' 毫秒 · ' + sampling.bytes + ' 字节'
    : sampledAt);
  $('#title').textContent = selected ? '执行详情' : pages[page];
  document.querySelectorAll('nav button').forEach((b, i) => b.setAttribute('aria-current', i === page ? 'page' : 'false'));
  scrollCurrentNav();
  const view = $('#view');
  const prior = document.activeElement;
  const position = [...view.querySelectorAll('button')].indexOf(prior);
  const openTechKeys = new Set();
  for (const node of view.querySelectorAll('details.tech-details[open]')) {
    if (node.dataset.techKey) openTechKeys.add(node.dataset.techKey);
  }
  const priorTech = prior?.closest ? prior.closest('details.tech-details') : null;
  const focusedTechKey = priorTech?.dataset?.techKey || null;
  const focusedRegionKey = prior?.dataset?.focus || null;
  let draft = null;
  if (prior && view.contains(prior) && ['INPUT', 'SELECT', 'TEXTAREA'].includes(prior.tagName)) {
    let start = null;
    let end = null;
    try {
      if (typeof prior.selectionStart === 'number') {
        start = prior.selectionStart;
        end = typeof prior.selectionEnd === 'number' ? prior.selectionEnd : start;
      }
    } catch {}
    draft = {
      key: prior.getAttribute('aria-label') || prior.id || prior.getAttribute('name') || '',
      tag: prior.tagName,
      value: prior.value,
      start,
      end,
    };
  }
  view.replaceChildren(...content());
  for (const node of view.querySelectorAll('details.tech-details')) {
    if (node.dataset.techKey && openTechKeys.has(node.dataset.techKey)) node.open = true;
  }
  const focusRequest = mState.focusRequest;
  mState.focusRequest = null;
  if (moveFocus) {
    scrollCurrentNav();
    $('#title').focus({ preventScroll: true });
    window.scrollTo(0, 0);
  } else if (focusRequest) {
    const requested = view.querySelector(`[data-focus="${focusRequest}"]`);
    if (requested) requested.focus();
    else $('#title').focus({ preventScroll: true });
  } else if (focusedTechKey) {
    const summary = [...view.querySelectorAll('details.tech-details')]
      .find(node => node.dataset.techKey === focusedTechKey)
      ?.querySelector('summary');
    if (summary) summary.focus({ preventScroll: true });
    else $('#title').focus({ preventScroll: true });
  } else if (focusedRegionKey) {
    const region = view.querySelector(`[data-focus="${focusedRegionKey}"]`);
    if (region) region.focus({ preventScroll: true });
    else $('#title').focus({ preventScroll: true });
  } else if (draft?.key) {
    const field = [...view.querySelectorAll('input,select,textarea')]
      .find(node => node.tagName === draft.tag &&
        ((node.getAttribute('aria-label') || node.id || node.getAttribute('name') || '') === draft.key));
    if (field) {
      field.value = draft.value;
      field.focus({ preventScroll: true });
      if (draft.tag !== 'SELECT' && typeof field.setSelectionRange === 'function' && Number.isInteger(draft.start)) {
        field.setSelectionRange(draft.start, draft.end);
      }
    }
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
  setRefreshBusy(false);
  session = undefined; mState = { action: '', targetId: '', reason: '', preview: null, previewIdempotencyKey: '', result: null, error: null, errorCode: null, errorRaw: null, busy: false, commands: [], audit: [], commandsError: null, focusRequest: null };
  updateModeIndicator(undefined);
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
function setRefreshBusy(busy) {
  const refreshButton = $('#refresh');
  refreshButton.textContent = busy ? '刷新中…' : '刷新';
  refreshButton.setAttribute('aria-busy', busy ? 'true' : 'false');
  refreshButton.classList.toggle('is-busy', busy);
}
async function refresh(force = false) {
  if (!token || (pending && !force)) return;
  pending?.abort();
  const request = pending = new AbortController();
  setRefreshBusy(true);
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
    if (pending === request) {
      pending = undefined;
      setRefreshBusy(false);
    }
  }
}
function scrollCurrentNav() {
  const nav = $('nav');
  const current = nav?.querySelector('[aria-current="page"]');
  if (!nav || !current) return;
  const navRect = nav.getBoundingClientRect();
  const currentRect = current.getBoundingClientRect();
  if (currentRect.left < navRect.left) {
    nav.scrollLeft = Math.max(0, nav.scrollLeft - (navRect.left - currentRect.left + 8));
  } else if (currentRect.right > navRect.right) {
    nav.scrollLeft += currentRect.right - navRect.right + 8;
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
  scrollCurrentNav();
}
renderNav();
$('#login form').onsubmit = event => {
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
window.addEventListener('resize', () => scrollCurrentNav());
window.addEventListener('pagehide', () => logout());
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const open = [...document.querySelectorAll('#view details.tech-details[open]')];
  if (!open.length) return;
  const target = open.find(node => node.contains(document.activeElement)) ?? open.at(-1);
  if (!target) return;
  target.open = false;
  target.querySelector('summary')?.focus({ preventScroll: true });
});

function canViewManagement(view) {
  if (!view || view.mode !== 'management') return false;
  if (typeof view.canViewManagement === 'boolean') return view.canViewManagement;
  const permissions = view.principal?.permissions ?? [];
  return Boolean(view.canManage) || permissions.includes('command.read') || permissions.includes('audit.read');
}

function updateModeIndicator(view) {
  const pill = $('#mode-pill');
  const note = $('#mode-note');
  if (!pill || !note) return;
  const management = view?.mode === 'management';
  const permissions = view?.principal?.permissions ?? [];
  if (management && view.canManage) {
    pill.className = 'pill mode-management';
    pill.textContent = '管理模式';
    note.textContent = '本机 · 受控管理模式';
  } else if (management && permissions.includes('audit.read')) {
    pill.className = 'pill mode-audit';
    pill.textContent = '只读审计';
    note.textContent = '本机 · 只读审计';
  } else {
    pill.className = 'pill mode-readonly';
    pill.textContent = '只读';
    note.textContent = management ? '本机 · 只读查看' : '本机 · 只读模式';
  }
}

function applySession(view) {
  const hadManagement = pages.length > 7;
  const previousLabel = hadManagement ? pages[7] : '';
  session = view;
  updateModeIndicator(view);
  const canManage = Boolean(view && view.mode === 'management' && view.canManage);
  const canView = canViewManagement(view);
  const label = canView ? (canManage ? '管理操作' : '审计查看') : '';
  if (canView) pages[7] = label;
  else if (hadManagement) {
    pages.length = 7;
    if (page === 7) page = 0;
  }
  if (canView !== hadManagement || (canView && label !== previousLabel)) renderNav();
  if (view?.actions) {
    const permissions = view.principal?.permissions ?? [];
    const allowed = view.actions.filter(action => permissions.includes(action.permission));
    if (allowed.length && !allowed.some(action => action.action === mState.action)) {
      mState.action = allowed[0].action;
      mState.preview = null;
      mState.previewIdempotencyKey = '';
    }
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

function clearManagementError() {
  mState.error = null;
  mState.errorCode = null;
  mState.errorRaw = null;
}

function setManagementError(error) {
  const info = describeCommandError(error);
  mState.error = info.message;
  mState.errorCode = info.code || null;
  mState.errorRaw = info.raw || null;
}

function previewInvalidatingError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return code === 'POLICY_BLOCKED' || code === 'PREVIEW_STALE' || code === 'PREVIEW_BLOCKED' ||
    code === 'PREVIEW_FORBIDDEN' || code === 'PROCESS_ALREADY_FINALIZED' ||
    code === 'REQUEST_CONFLICT' || code.endsWith('_STALE') || code.includes('CONFLICT');
}

async function loadManagement() {
  if (!session || !canViewManagement(session)) return;
  const permissions = session.principal?.permissions ?? [];
  try {
    const jobs = [];
    if (permissions.includes('command.read')) jobs.push(mgmtFetch('commands?limit=20').then(r => { mState.commands = r.items || []; }));
    if (permissions.includes('audit.read')) jobs.push(mgmtFetch('audit?limit=20').then(r => { mState.audit = r.items || []; }));
    await Promise.all(jobs);
    mState.commandsError = null;
  } catch (error) {
    mState.commandsError = describeCommandError(error).message;
  }
  if (page === 7) render();
}

function selectedActionView() {
  const permissions = session?.principal?.permissions ?? [];
  return (session?.actions || []).find(item =>
    item.action === mState.action && permissions.includes(item.permission)) || null;
}

async function previewManagement() {
  const descriptor = selectedActionView();
  if (!descriptor || mState.busy) return;
  mState.busy = true;
  mState.focusRequest = null;
  clearManagementError();
  mState.result = null;
  mState.preview = null;
  mState.previewIdempotencyKey = '';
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
    const blocked = preview.allowed === false || (preview.blockers || []).length > 0;
    mState.focusRequest = blocked ? 'preview-error' : 'confirm';
  } catch (error) {
    setManagementError(error);
    mState.focusRequest = 'error';
  } finally {
    mState.busy = false;
    render();
  }
}

async function confirmManagement() {
  if (!mState.preview || mState.preview.allowed === false ||
      (mState.preview.blockers || []).length || mState.busy) return;
  mState.busy = true;
  mState.focusRequest = null;
  clearManagementError();
  render();
  try {
    const result = await mgmtFetch('commands', 'POST', {
      previewId: mState.preview.previewId,
      idempotencyKey: mState.previewIdempotencyKey,
      ...(mState.reason.trim() ? { reason: mState.reason.trim() } : {}),
    });
    mState.result = result;
    mState.preview = null;
    mState.previewIdempotencyKey = '';
    await loadManagement();
    mState.focusRequest = 'result';
  } catch (error) {
    const info = describeCommandError(error);
    mState.focusRequest = 'error';
    if (previewInvalidatingError(error)) {
      mState.preview = null;
      mState.previewIdempotencyKey = '';
      const hasGuidance = info.message.includes('重新预览') || info.message.includes('重新点击');
      mState.error = hasGuidance
        ? info.message
        : [info.message, '预览已失效，请重新点击“预览影响”后再提交。'].filter(Boolean).join(' ');
    } else {
      mState.error = info.message;
    }
    mState.errorCode = info.code || null;
    mState.errorRaw = info.raw || null;
  } finally {
    mState.busy = false;
    if (page === 7) render();
  }
}

function blockerSummary(item) {
  const code = item?.code;
  const details = item?.details && typeof item.details === 'object' ? item.details : {};
  if (code === 'WORKFLOW_REFERENCE') {
    const version = details.version ?? details.workflowVersion;
    const workflowTitle = workflowDisplayTitle(details.workflowId, version);
    const stepTitle = stepDisplayTitle(details.workflowId, version, details.stepId);
    return '流程「' + workflowTitle + '」的「' + stepTitle + '」步骤仍在使用此能力版本。';
  }
  if (code === 'ACTIVE_TASKS') {
    if (details.state) {
      return '仍有活动任务在使用此能力版本（当前状态：' + statusLabel(details.state) + '）。';
    }
    return '仍有活动任务在使用此能力版本。';
  }
  if (code === 'FUTURE_STEP') {
    const workflowTitle = workflowDisplayTitle(details.workflowId, details.workflowVersion);
    const stepTitle = stepDisplayTitle(details.workflowId, details.workflowVersion, details.stepId);
    const businessKey = details.businessKey ? '（业务单号 ' + details.businessKey + '）' : '';
    return '运行中的流程「' + workflowTitle + '」' + businessKey + '的「' + stepTitle + '」步骤会用到此能力版本。';
  }
  if (code === 'TARGET_NOT_READY') return '目标对象尚未就绪，请稍后再试。';
  if (code === 'POLICY_BLOCKED') return '策略规则阻止了此操作，请先处理相关引用或策略。';
  if (code === 'PROCESS_ALREADY_FINALIZED') return '流程已结束或已取消，不能再次取消。';
  return '存在未处理的阻塞项，请先处理后重新预览。';
}

function blockerSummaries(blockers) {
  const lines = [];
  const futureGroups = new Map();
  for (const item of blockers) {
    if (item?.code === 'FUTURE_STEP') {
      const details = item.details && typeof item.details === 'object' ? item.details : {};
      const workflowTitle = workflowDisplayTitle(details.workflowId, details.workflowVersion);
      const stepTitle = stepDisplayTitle(details.workflowId, details.workflowVersion, details.stepId);
      const groupKey = workflowTitle + '\u0000' + stepTitle;
      if (!futureGroups.has(groupKey)) {
        futureGroups.set(groupKey, { workflowTitle, stepTitle, businessKeys: [], count: 0 });
      }
      const group = futureGroups.get(groupKey);
      group.count += 1;
      if (details.businessKey) {
        const businessKey = String(details.businessKey);
        if (!group.businessKeys.includes(businessKey)) group.businessKeys.push(businessKey);
      }
      continue;
    }
    const text = blockerSummary(item);
    const existing = lines.find(line => line.text === text);
    if (existing) existing.count += 1;
    else lines.push({ text, count: 1 });
  }
  const summaries = lines.map(line => line.count > 1 ? line.text + '（同类共 ' + line.count + ' 项）' : line.text);
  for (const group of futureGroups.values()) {
    const prefix = '运行中的流程「' + group.workflowTitle + '」的「' + group.stepTitle + '」步骤会用到此能力版本';
    if (group.businessKeys.length === 1) {
      const extra = group.count > 1 ? '，共 ' + group.count + ' 项' : '';
      summaries.push(prefix + '（业务单号 ' + group.businessKeys[0] + extra + '）。');
    } else if (group.businessKeys.length > 1 && group.businessKeys.length <= 3) {
      summaries.push(prefix + '，涉及业务单号：' + group.businessKeys.join('、') + '。');
    } else if (group.businessKeys.length > 3) {
      summaries.push(prefix + '，涉及 ' + group.count + ' 个流程（如 ' + group.businessKeys.slice(0, 2).join('、') + ' 等）。');
    } else {
      summaries.push(prefix + (group.count > 1 ? '（共 ' + group.count + ' 个流程）' : '') + '。');
    }
  }
  return summaries;
}

function blockerTechnicalDetails(blockers, key) {
  const items = blockers.flatMap((item, index) => {
    const prefix = blockers.length > 1 ? '阻塞项 ' + (index + 1) : '阻塞项';
    return [
      [prefix + '代码', item?.code],
      [prefix + '原始说明', item?.message],
    ];
  });
  return technicalDetails(items, key || 'blockers');
}

function managementContent() {
  if (!canViewManagement(session)) {
    const message = session?.mode === 'management'
      ? '当前身份没有查看管理或审计数据的权限。'
      : '当前控制台为只读模式，未接入受控管理服务，只能查看运行总览。';
    return [panel('管理操作', empty(message))];
  }
  const permissions = session.principal?.permissions ?? [];
  const canManage = Boolean(session.canManage);
  const canReadCommands = permissions.includes('command.read');
  const canReadAudit = permissions.includes('audit.read');
  const panels = [];
  if (!canManage) {
    panels.push(panel(canReadAudit ? '只读审计' : '只读查看', el('p', 'inset', canReadAudit
      ? '当前身份为只读审计：可以查看命令记录与审计日志，不能预览或提交管理操作。'
      : '当前身份为只读：只能查看命令记录，不能预览或提交管理操作。')));
  }
  if (canManage) {
    const actions = (session.actions || []).filter(action => permissions.includes(action.permission));
    let descriptor = selectedActionView();
    if (!descriptor && actions.length) {
      mState.action = actions[0].action;
      descriptor = selectedActionView();
    }
    const form = [];
    const select = el('select');
    select.setAttribute('aria-label', '管理动作');
    actions.forEach(action => {
      const option = el('option', '', action.label + '（' + targetTypeText(action.targetType) + '）');
      option.value = action.action;
      if (action.action === mState.action) option.selected = true;
      select.append(option);
    });
    select.onchange = () => {
      mState.action = select.value;
      mState.preview = null;
      mState.previewIdempotencyKey = '';
      mState.result = null;
      mState.focusRequest = null;
      clearManagementError();
      render();
    };
    const target = el('input');
    target.value = mState.targetId;
    target.placeholder = descriptor ? '填写' + targetTypeText(descriptor.targetType) + '标识' : '填写目标标识';
    target.setAttribute('aria-label', '目标对象');
    target.oninput = () => {
      const changed = target.value !== mState.targetId;
      mState.targetId = target.value;
      if (changed && (mState.preview || mState.previewIdempotencyKey)) {
        mState.preview = null;
        mState.previewIdempotencyKey = '';
        mState.focusRequest = null;
        render();
      }
    };
    const reason = el('textarea');
    reason.value = mState.reason;
    reason.placeholder = '填写操作原因（写入审计）';
    reason.setAttribute('aria-label', '操作原因');
    reason.oninput = () => { mState.reason = reason.value; };
    const previewButton = button(mState.busy ? '读取影响中…' : '预览影响', previewManagement, 'primary');
    previewButton.disabled = mState.busy || !descriptor;
    previewButton.dataset.focus = 'preview-button';
    form.push(el('div', 'filters', el('label', '', '动作', select), el('label', '', '目标', target), el('label', '', '原因', reason), previewButton));
    panels.push(panel('受控管理', el('div', '', ...form)));
    if (mState.error) {
      const errorChildren = [el('p', 'error', mState.error)];
      const errorTech = technicalDetails([
        ['错误代码', mState.errorCode],
        ['原始说明', mState.errorRaw],
      ], 'management-error');
      if (errorTech) errorChildren.push(errorTech);
      const errorBox = el('div', 'inset', ...errorChildren);
      errorBox.setAttribute('role', 'alert');
      errorBox.setAttribute('aria-live', 'polite');
      errorBox.tabIndex = -1;
      errorBox.dataset.focus = 'error';
      panels.push(panel('错误', errorBox));
    }
    if (mState.result) {
      const result = mState.result;
      const resultChildren = [
        el('p', '', actionLabel(result.action) + '：' + statusLabel(result.status) +
          (result.duplicate ? '（重复提交已合并）' : '')),
        muted('对象 ' + targetSummary(result.targetType, result.targetId, result.targetLabel) +
          ' · 修订号 ' + (result.revision ?? '—') +
          (result.errorCode ? ' · ' + errorCodeShort(result.errorCode) : '')),
      ];
      const resultTech = technicalDetails([
        ['命令编号', result.commandId],
        ['动作代码', result.action],
        ['状态代码', result.status],
        ['目标标识', (result.targetType ?? '') + ' ' + (result.targetId ?? '')],
        ['错误代码', result.errorCode],
        ['审计事件编号', result.auditEventId],
      ], 'result:' + (result.commandId ?? ''));
      if (resultTech) resultChildren.push(resultTech);
      const resultBox = el('div', 'inset', ...resultChildren);
      resultBox.setAttribute('role', 'status');
      resultBox.setAttribute('aria-live', 'polite');
      resultBox.tabIndex = -1;
      resultBox.dataset.focus = 'result';
      panels.push(panel('命令结果', resultBox));
    }
    if (mState.preview) {
      const preview = mState.preview;
      const blockers = preview.blockers || [];
      const blocked = preview.allowed === false || blockers.length > 0;
      const confirmButton = button('确认提交', confirmManagement, 'primary');
      confirmButton.disabled = blocked || mState.busy;
      confirmButton.dataset.focus = 'confirm';
      if (blocked) confirmButton.title = '存在阻塞项，处理并重新预览后才能提交';
      const blockedLines = blockers.length ? blockerSummaries(blockers) : [];
      const blockedDetails = blockedLines.length
        ? el('ul', '', ...blockedLines.map(line => el('li', '', line)))
        : null;
      const blockerTech = blockerTechnicalDetails(blockers, 'preview:' + (preview.previewId ?? ''));
      const previewChildren = [
        el('p', '', preview.summary?.description ||
          actionLabel(preview.action) + '：' + targetLabelText(preview.targetType, preview.targetId, preview.targetLabel)),
        muted('预览修订号 ' + preview.revision + ' · ' + (blocked ? '存在阻塞项' : '可以提交')),
      ];
      if (blocked) {
        const blockerBox = el('div', 'blocker-box',
          el('p', 'error', '存在阻塞项，无法提交。请先处理以下阻塞项，然后重新预览。'),
          ...(blockedDetails ? [blockedDetails] : []),
          ...(blockerTech ? [blockerTech] : []));
        blockerBox.setAttribute('role', 'alert');
        blockerBox.setAttribute('aria-live', 'polite');
        blockerBox.tabIndex = -1;
        blockerBox.dataset.focus = 'preview-error';
        previewChildren.push(blockerBox);
      } else {
        previewChildren.push(empty('没有阻塞项'));
      }
      previewChildren.push(el('div', '', confirmButton, button('取消', () => {
        mState.preview = null;
        mState.previewIdempotencyKey = '';
        mState.focusRequest = 'preview-button';
        render();
      })));
      const previewBox = el('div', 'inset', ...previewChildren);
      previewBox.tabIndex = -1;
      previewBox.dataset.focus = 'preview';
      panels.push(panel('操作影响预览', previewBox));
    }
  }
  if (mState.commandsError) {
    const errorBox = el('div', 'inset', el('p', 'error', mState.commandsError));
    errorBox.setAttribute('role', 'alert');
    errorBox.setAttribute('aria-live', 'polite');
    panels.push(panel('命令记录', errorBox));
  } else if (canReadCommands) {
    const commandTech = technicalDetails(mState.commands.map((command, index) => [
      '命令 ' + (index + 1),
      [command.commandId, command.action, command.status, command.errorCode,
        '目标 ' + command.targetType + ' ' + command.targetId].filter(Boolean).join(' · '),
    ]), 'commands');
    const rows = mState.commands.map(command => [
      actionLabel(command.action),
      targetSummary(command.targetType, command.targetId, command.targetLabel),
      badge(command.status),
      command.actor,
      command.reason ?? '—',
      date(command.updatedAt),
    ]);
    const commandChildren = [
      table(['动作', '对象', '状态', '操作人', '原因', '时间'], rows, '暂无命令记录'),
      ...(commandTech ? [commandTech] : []),
    ];
    panels.push(panel('最近命令', el('div', '', ...commandChildren)));
  }
  if (canReadAudit) {
    const auditTech = technicalDetails(mState.audit.map((event, index) => [
      '审计事件 ' + (index + 1),
      [event.eventId, event.type, event.reason,
        event.targetType ? event.targetType + ' ' + (event.targetId ?? '') : ''].filter(Boolean).join(' · '),
    ]), 'audit');
    const rows = mState.audit.map(event => [
      auditEventLabel(event.type),
      event.actor,
      targetSummary(event.targetType, event.targetId, event.targetLabel),
      auditReasonText(event.reason),
      date(event.occurredAt),
    ]);
    const auditChildren = [
      table(['事件', '操作人', '对象', '原因', '时间'], rows, '暂无审计记录'),
      ...(auditTech ? [auditTech] : []),
    ];
    panels.push(panel('审计记录', el('div', '', ...auditChildren)));
  }
  return panels;
}
