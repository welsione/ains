#!/usr/bin/env node
// 生成 README「实测数据」章节使用的 A/B 基准对比图（纯 Node，无第三方依赖）。
//
// 用法：
//   node scripts/ab-bench-charts.mjs [数据 JSON] [输出目录]
//
// 默认读取 docs/ai/ab-bench-2026-12-25-v2.json，写入 docs/artifacts/：
//   ab-bench-scorecard.svg 结论先行的对照计分卡（README 使用：谁更好、好多少）
//   ab-bench-elapsed.svg  会话耗时对比（每次独立会话一根柱）
//   ab-bench-cost.svg     外部判定耗时与变更规模（中位数 + 最小–最大范围）
//
// 图表只做「事实呈现」：两臂通过率、耗时、判定开销与改动规模，方向与幅度由数据决定，不做优劣推断。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataPath = path.resolve(process.argv[2] ?? path.join(repoRoot, 'docs/ai/ab-bench-2026-12-25-v2.json'));
const outDir = path.resolve(process.argv[3] ?? path.join(repoRoot, 'docs/artifacts'));
const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));

const C = {
  bg: '#ffffff',
  border: '#dfe5ee',
  text: '#0f1b2d',
  muted: '#5b6b80',
  grid: '#e8edf4',
  track: '#f1f5f9',
  ains: '#2f6fed',
  plain: '#9aa7b8',
};
const FONT =
  "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', 'Segoe UI', Roboto, Arial, sans-serif";
const ARM_LABEL = { plain: 'plain', ains: 'AINS' };
const ARM_COLOR = { plain: C.plain, ains: C.ains };
const TASK_LABEL = { T1: 'T1 字段扩展', T2: 'T2 建档限制', T3: 'T3 同名删除 + 联系人' };
const TASKS = ['T1', 'T2', 'T3'];
const ARMS = ['plain', 'ains'];
const ROUNDS = [1, 2, 3];

const esc = (value) =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};
const round = (value, digits = 1) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
const fmt = (value) => (Number.isInteger(value) ? String(value) : round(value, 1).toFixed(1));
const mean = (values) => values.reduce((total, value) => total + value, 0) / values.length;
const pick = (arm, taskKind, roundNo) =>
  data.runs.find((run) => run.arm === arm && run.taskKind === taskKind && run.round === roundNo);
const stats = (arm, taskKind, selector) => {
  const values = ROUNDS.map((roundNo) => selector(pick(arm, taskKind, roundNo)));
  return { values, min: Math.min(...values), max: Math.max(...values), median: median(values) };
};
const text = (x, y, content, opts = {}) =>
  `<text x="${round(x, 2)}" y="${round(y, 2)}" font-size="${opts.size ?? 12}" fill="${opts.fill ?? C.text}"` +
  `${opts.weight ? ` font-weight="${opts.weight}"` : ''}${opts.anchor ? ` text-anchor="${opts.anchor}"` : ''}` +
  `>${esc(content)}</text>`;

function frame(width, height, title, desc, body) {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc">`,
    `<title id="title">${esc(title)}</title>`,
    `<desc id="desc">${esc(desc)}</desc>`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${C.bg}" stroke="${C.border}"/>`,
    `<g font-family="${esc(FONT)}">`,
    body,
    '</g>',
    '</svg>',
    '',
  ].join('\n');
}

function legend(x, y) {
  const parts = [];
  let cursor = x;
  for (const arm of ['ains', 'plain']) {
    parts.push(`<rect x="${cursor}" y="${y - 10}" width="12" height="12" rx="3" fill="${ARM_COLOR[arm]}"/>`);
    parts.push(text(cursor + 18, y, ARM_LABEL[arm], { size: 12, fill: C.muted }));
    cursor += 18 + (arm === 'ains' ? 46 : 52);
  }
  return parts.join('\n');
}

// ── 图 0：结论先行的对照计分卡 ────────────────────────────────────────────────
const TONE = {
  worse: { bg: '#fff4e3', text: '#8a5300' },
  better: { bg: '#e8f6ee', text: '#1b6b3a' },
  tie: { bg: '#eef1f5', text: '#4b5563' },
};

function aggregate(arm) {
  const runs = data.runs.filter((run) => run.arm === arm);
  const t3Runs = runs.filter((run) => run.taskKind === 'T3');
  const sum = (selector) => runs.reduce((total, run) => total + selector(run), 0);
  const hasCategories = runs.every((run) => run.categories && typeof run.categories.prod === 'number');
  return {
    n: runs.length,
    passed: runs.filter((run) => run.passed).length,
    blackboxPassed: runs.filter((run) => run.blackboxPassed !== false && run.passed !== false ? true : Boolean(run.blackboxPassed)).length,
    checksPassed: sum((run) => run.passedChecks),
    checksTotal: sum((run) => run.checks),
    outOfScope: sum((run) => run.outOfScopeFiles),
    elapsedMedian: median(runs.map((run) => run.modelElapsedSec)),
    t3ElapsedMedian: median(t3Runs.map((run) => run.modelElapsedSec)),
    judgeMedian: median(runs.map((run) => run.judgeDurationMs / 1000)),
    filesMean: mean(runs.map((run) => run.changedFilesCount)),
    diffMedian: median(runs.map((run) => run.diff.total)),
    hasCategories,
    prodMedian: hasCategories ? median(runs.map((run) => run.categories.prod)) : null,
    prodTotal: hasCategories ? sum((run) => run.categories.prod) : null,
  };
}

const ratioText = (value) => `${value >= 10 ? round(value, 1) : round(value, 2)} 倍`;
const sec = (value) => `${round(value, 1).toFixed(1)}s`;
const hasFlakeRecheck = Boolean(data.diagnosticRecheck?.passed);

function verdictOf(row) {
  const p = row.plainValue;
  const a = row.ainsValue;
  if (Math.abs(a - p) < 1e-9) return { text: '持平', tone: 'tie' };
  if (row.kind === 'count') {
    const delta = Math.abs(a - p);
    return a > p
      ? { text: `AINS 多 ${delta} 次`, tone: 'better' }
      : { text: `AINS 少 ${delta} 次${row.asterisk ? '*' : ''}`, tone: 'worse' };
  }
  if (row.kind === 'rate') {
    return a > p
      ? { text: `AINS 高 ${ratioText(a / p)}`, tone: 'better' }
      : { text: `AINS 低 ${ratioText(p / a)}`, tone: 'worse' };
  }
  const worseWord = row.kind === 'time' ? '慢' : '多';
  const betterWord = row.kind === 'time' ? '快' : '少';
  return a > p
    ? { text: `AINS ${worseWord} ${ratioText(a / p)}`, tone: 'worse' }
    : { text: `AINS ${betterWord} ${ratioText(p / a)}`, tone: 'better' };
}

function scorecardChart() {
  const W = 960;
  const rowHeight = 52;
  const rowsTop = 204;
  const barX = 260;
  const barMax = 350;
  const chipX = 700;
  const chipW = 228;
  const chipH = 30;
  const plain = aggregate('plain');
  const ains = aggregate('ains');
  const strictFlakeNote = ains.passed < plain.passed && hasFlakeRecheck;

  const rows = [
    {
      label: '首次整体验收',
      note: '含应用 pnpm verify，越高越好',
      kind: 'count',
      asterisk: strictFlakeNote,
      plainValue: plain.passed,
      ainsValue: ains.passed,
      plainText: `${plain.passed}/${plain.n}`,
      ainsText: `${ains.passed}/${ains.n}`,
    },
    {
      label: '黑盒功能验收',
      note: '外部 API + 真实 Chrome，越界均 0',
      kind: 'count',
      plainValue: plain.blackboxPassed,
      ainsValue: ains.blackboxPassed,
      plainText: `${plain.blackboxPassed}/${plain.n}`,
      ainsText: `${ains.blackboxPassed}/${ains.n}`,
    },
    ...(plain.hasCategories && ains.hasCategories
      ? [
          {
            label: '业务代码改动',
            note: '纯业务源码中位数，越少越好',
            kind: 'size',
            plainValue: plain.prodMedian,
            ainsValue: ains.prodMedian,
            plainText: `${fmt(plain.prodMedian)} 行`,
            ainsText: `${fmt(ains.prodMedian)} 行`,
          },
        ]
      : []),
    {
      label: '总 diff 行数',
      note: '含测试与脚手架中位数，越少越好',
      kind: 'size',
      plainValue: plain.diffMedian,
      ainsValue: ains.diffMedian,
      plainText: `${fmt(plain.diffMedian)} 行`,
      ainsText: `${fmt(ains.diffMedian)} 行`,
    },
    {
      label: '改动文件数',
      note: '均值，越少越好',
      kind: 'size',
      plainValue: plain.filesMean,
      ainsValue: ains.filesMean,
      plainText: round(plain.filesMean, 1).toFixed(1),
      ainsText: round(ains.filesMean, 1).toFixed(1),
    },
    {
      label: '新增模块耗时（T3）',
      note: '新建 contacts + 扩展客户，越短越好',
      kind: 'time',
      plainValue: plain.t3ElapsedMedian,
      ainsValue: ains.t3ElapsedMedian,
      plainText: `${fmt(plain.t3ElapsedMedian)}s`,
      ainsText: `${fmt(ains.t3ElapsedMedian)}s`,
    },
    {
      label: '全部任务耗时',
      note: 'T1–T3 中位数，越短越好',
      kind: 'time',
      plainValue: plain.elapsedMedian,
      ainsValue: ains.elapsedMedian,
      plainText: `${fmt(plain.elapsedMedian)}s`,
      ainsText: `${fmt(ains.elapsedMedian)}s`,
    },
    {
      label: '外部判定耗时',
      note: '含 pnpm verify，越短越好',
      kind: 'time',
      plainValue: plain.judgeMedian,
      ainsValue: ains.judgeMedian,
      plainText: sec(plain.judgeMedian),
      ainsText: sec(ains.judgeMedian),
    },
  ].map((row) => ({ ...row, verdict: verdictOf(row) }));

  const findRow = (label) => rows.find((row) => row.label === label);
  const prodRow = findRow('业务代码改动');
  const diffRow = findRow('总 diff 行数');
  const t3Row = findRow('新增模块耗时（T3）');
  const elapsedRow = findRow('全部任务耗时');
  const judgeRow = findRow('外部判定耗时');

  const advantageParts = [];
  if (prodRow && prodRow.ainsValue < prodRow.plainValue) {
    advantageParts.push(
      `业务代码少 ${ratioText(prodRow.plainValue / prodRow.ainsValue)}（累计 ${ains.prodTotal} vs ${plain.prodTotal} 行）`,
    );
  }
  if (diffRow && diffRow.ainsValue < diffRow.plainValue) {
    advantageParts.push(`总 diff 少 ${ratioText(diffRow.plainValue / diffRow.ainsValue)}`);
  }
  if (t3Row && t3Row.ainsValue < t3Row.plainValue) {
    advantageParts.push(`新增模块（T3）快 ${ratioText(t3Row.plainValue / t3Row.ainsValue)}`);
  }
  const bbTie = ains.blackboxPassed === plain.blackboxPassed;
  const qualityLine = advantageParts.length > 0
    ? `优势：${advantageParts.join('，')}；黑盒功能 ${ains.blackboxPassed}/${ains.n}${bbTie ? ' 持平' : `（plain ${plain.blackboxPassed}/${plain.n}）`}。`
    : `质量：两臂黑盒功能 ${ains.blackboxPassed}/${ains.n}（plain ${plain.blackboxPassed}/${plain.n}），检查项 ${ains.checksPassed}/${ains.checksTotal}，越界文件 ${ains.outOfScope}。`;

  const costParts = [];
  if (elapsedRow.ainsValue > elapsedRow.plainValue) {
    const scopeHint = t3Row && t3Row.ainsValue < t3Row.plainValue ? '简单任务（T1/T2）仍偏慢，' : '';
    costParts.push(`${scopeHint}总中位耗时慢 ${ratioText(elapsedRow.ainsValue / elapsedRow.plainValue)}`);
  } else if (elapsedRow.ainsValue < elapsedRow.plainValue) {
    costParts.push(`总中位耗时快 ${ratioText(elapsedRow.plainValue / elapsedRow.ainsValue)}`);
  }
  if (judgeRow.ainsValue > judgeRow.plainValue) {
    costParts.push(`判定慢 ${ratioText(judgeRow.ainsValue / judgeRow.plainValue)}`);
  } else if (judgeRow.ainsValue < judgeRow.plainValue) {
    costParts.push(`判定快 ${ratioText(judgeRow.plainValue / judgeRow.ainsValue)}`);
  }
  const strictSuffix = strictFlakeNote
    ? `首次整体验收 ${ains.passed}/${ains.n}（1 次 E2E 抖动，见注*）`
    : `首次整体验收 ${ains.passed}/${ains.n}（plain ${plain.passed}/${plain.n}）`;
  const costLine = `代价：${costParts.join('、')}；${strictSuffix}。`;

  const out = [];
  out.push(text(32, 46, 'AINS 与普通工程对照：谁更好，好多少', { size: 20, weight: 700 }));
  out.push(
    text(
      32,
      72,
      `${data.model.replace('magpie/opencode-go/', '')} · 基线 ${data.baseline?.mainHead ?? 'unknown'} · 每臂 ${plain.n} 次独立会话 · 同一版判定脚本`,
      { size: 13, fill: C.muted },
    ),
  );
  out.push(legend(838, 46));
  out.push(`<rect x="32" y="92" width="896" height="68" rx="10" fill="#f6f8fb" stroke="${C.border}"/>`);
  out.push(text(52, 120, qualityLine, { size: 14, weight: 600 }));
  out.push(text(52, 144, costLine, { size: 13, fill: C.muted }));

  out.push(text(32, 190, '指标', { size: 12, fill: C.muted }));
  out.push(text(barX, 190, '数值对比（条形按每行最大值归一化）', { size: 12, fill: C.muted }));
  out.push(text(chipX + chipW / 2, 190, 'AINS 相对 plain', { size: 12, fill: C.muted, anchor: 'middle' }));
  out.push(`<line x1="32" y1="198" x2="928" y2="198" stroke="${C.border}" stroke-width="1"/>`);

  rows.forEach((row, index) => {
    const top = rowsTop + index * rowHeight;
    const cy = top + rowHeight / 2;
    const rowMax = Math.max(row.plainValue, row.ainsValue) || 1;
    const plainWidth = (row.plainValue / rowMax) * barMax;
    const ainsWidth = (row.ainsValue / rowMax) * barMax;

    out.push(text(32, cy - 2, row.label, { size: 13, weight: 600 }));
    out.push(text(32, cy + 15, row.note, { size: 11, fill: C.muted }));

    out.push(`<rect x="${barX}" y="${cy - 14}" width="${round(plainWidth, 2)}" height="10" rx="3" fill="${C.plain}"/>`);
    out.push(text(barX + plainWidth + 8, cy - 5, row.plainText, { size: 12, fill: C.muted }));
    out.push(`<rect x="${barX}" y="${cy + 4}" width="${round(ainsWidth, 2)}" height="10" rx="3" fill="${C.ains}"/>`);
    out.push(text(barX + ainsWidth + 8, cy + 13, row.ainsText, { size: 12, weight: 600, fill: C.ains }));

    const tone = TONE[row.verdict.tone];
    out.push(`<rect x="${chipX}" y="${cy - chipH / 2}" width="${chipW}" height="${chipH}" rx="${chipH / 2}" fill="${tone.bg}"/>`);
    out.push(
      text(chipX + chipW / 2, cy + 5, row.verdict.text, { size: 13, weight: 600, anchor: 'middle', fill: tone.text }),
    );
    if (index < rows.length - 1) {
      out.push(`<line x1="32" y1="${top + rowHeight}" x2="928" y2="${top + rowHeight}" stroke="${C.grid}" stroke-width="1"/>`);
    }
  });

  const footerY = rowsTop + rows.length * rowHeight + 28;
  out.push(
    text(32, footerY, '条形长度只在同一行内可比；右侧标签直接给出方向与倍数（绿色为 AINS 更优，琥珀色为 plain 更优）。', {
      size: 12,
      fill: C.muted,
    }),
  );
  let nextY = footerY + 22;
  if (strictFlakeNote) {
    out.push(
      text(
        32,
        nextY,
        `* ains-t1-r3 命中内置 E2E 并发抢焦超时（未改源码复判 ${data.diagnosticRecheck.checks}，判定 ${sec(data.diagnosticRecheck.judgeMs / 1000)}），已根因修复。`,
        { size: 12, fill: C.muted },
      ),
    );
    nextY += 22;
  }
  out.push(
    text(
      32,
      nextY,
      `口径：每臂 n=${plain.n}，3 类任务 × 3 轮；合成数据、临时 SQLite、单一 Chromium；耗时含最长约 8 秒轮询误差与 4 路并发负载。`,
      { size: 12, fill: C.muted },
    ),
  );

  return frame(
    W,
    nextY + 26,
    'AINS 与普通工程对照计分卡',
    `${qualityLine}${costLine}`,
    out.join('\n'),
  );
}

// ── 图 1：会话耗时 ────────────────────────────────────────────────────────────
function elapsedChart() {
  const W = 960;
  const H = 464;
  const plot = { left: 64, right: 928, top: 126, bottom: 358 };
  const maxElapsed = Math.max(...data.runs.map((run) => run.modelElapsedSec));
  const yMax = Math.ceil((maxElapsed + 40) / 100) * 100;
  const ticks = [];
  for (let tick = 0; tick <= yMax; tick += 100) ticks.push(tick);
  const y = (value) => plot.bottom - (value / yMax) * (plot.bottom - plot.top);
  const panelWidth = (plot.right - plot.left) / TASKS.length;
  const groupWidth = panelWidth / ROUNDS.length;
  const barWidth = 30;
  const barGap = 6;

  const out = [];
  out.push(text(32, 46, '会话耗时对比（秒）', { size: 20, weight: 700 }));
  out.push(
    text(
      32,
      72,
      `${data.model.replace('magpie/opencode-go/', '')} · 基线 ${data.baseline?.mainHead ?? 'unknown'} · 3 类任务 × 3 轮 · 每根柱为一次独立会话`,
      { size: 13, fill: C.muted },
    ),
  );
  out.push(legend(838, 46));

  for (const tick of ticks) {
    out.push(
      `<line x1="${plot.left}" y1="${round(y(tick), 2)}" x2="${plot.right}" y2="${round(y(tick), 2)}" stroke="${C.grid}" stroke-width="1"/>`,
    );
    out.push(text(plot.left - 10, y(tick) + 4, String(tick), { size: 11, fill: C.muted, anchor: 'end' }));
  }

  TASKS.forEach((taskKind, panelIndex) => {
    const panelLeft = plot.left + panelIndex * panelWidth;
    const panelCenter = panelLeft + panelWidth / 2;
    out.push(text(panelCenter, plot.top - 18, TASK_LABEL[taskKind], { size: 13, weight: 600, anchor: 'middle' }));
    if (panelIndex > 0) {
      out.push(
        `<line x1="${round(panelLeft, 2)}" y1="${plot.top - 8}" x2="${round(panelLeft, 2)}" y2="${plot.bottom + 30}" stroke="${C.grid}" stroke-width="1" stroke-dasharray="3 4"/>`,
      );
    }

    ROUNDS.forEach((roundNo, groupIndex) => {
      const groupCenter = panelLeft + groupIndex * groupWidth + groupWidth / 2;
      const clusterWidth = barWidth * 2 + barGap;
      ARMS.forEach((arm, armIndex) => {
        const run = pick(arm, taskKind, roundNo);
        const value = run.modelElapsedSec;
        const barLeft = groupCenter - clusterWidth / 2 + armIndex * (barWidth + barGap);
        const barTop = y(value);
        out.push(
          `<rect x="${round(barLeft, 2)}" y="${round(barTop, 2)}" width="${barWidth}" height="${round(plot.bottom - barTop, 2)}" rx="3" fill="${ARM_COLOR[arm]}"/>`,
        );
        out.push(
          text(barLeft + barWidth / 2, barTop - 6, `${value}${run.passed === false ? '*' : ''}`, {
            size: 11,
            weight: 600,
            anchor: 'middle',
            fill: arm === 'ains' ? C.ains : C.muted,
          }),
        );
      });
      out.push(text(groupCenter, plot.bottom + 20, `第 ${roundNo} 轮`, { size: 12, fill: C.muted, anchor: 'middle' }));
    });
  });

  const plainAgg = aggregate('plain');
  const ainsAgg = aggregate('ains');
  const t3Summary = ainsAgg.t3ElapsedMedian < plainAgg.t3ElapsedMedian
    ? `T3 新增模块 AINS 更快（中位 ${fmt(ainsAgg.t3ElapsedMedian)}s vs ${fmt(plainAgg.t3ElapsedMedian)}s，快 ${ratioText(plainAgg.t3ElapsedMedian / ainsAgg.t3ElapsedMedian)}）`
    : `T3 新增模块中位：AINS ${fmt(ainsAgg.t3ElapsedMedian)}s vs plain ${fmt(plainAgg.t3ElapsedMedian)}s`;
  const flakeSuffix = ainsAgg.passed < plainAgg.passed && hasFlakeRecheck
    ? `；* 为内置 E2E 并发抢焦超时（未改源码复判 ${data.diagnosticRecheck.checks}），已修复。`
    : '。';

  out.push(
    text(
      32,
      412,
      `总中位：plain ${fmt(plainAgg.elapsedMedian)}s · AINS ${fmt(ainsAgg.elapsedMedian)}s　｜　首次验收：plain ${plainAgg.passed}/${plainAgg.n} · AINS ${ainsAgg.passed}/${ainsAgg.n}　｜　黑盒功能：plain ${plainAgg.blackboxPassed}/${plainAgg.n} · AINS ${ainsAgg.blackboxPassed}/${ainsAgg.n}`,
      { size: 13, weight: 600 },
    ),
  );
  out.push(
    text(
      32,
      436,
      `${t3Summary}；T1/T2 含契约生成与内置 API/UI 验收${flakeSuffix}`,
      { size: 12, fill: C.muted },
    ),
  );

  return frame(
    W,
    H,
    'AINS 与普通工程的会话耗时对比',
    `3 类任务各 3 轮的会话墙钟耗时；plain 中位 ${fmt(plainAgg.elapsedMedian)} 秒，AINS 中位 ${fmt(ainsAgg.elapsedMedian)} 秒，T3 中位 AINS ${fmt(ainsAgg.t3ElapsedMedian)} 秒 vs plain ${fmt(plainAgg.t3ElapsedMedian)} 秒。`,
    out.join('\n'),
  );
}

// ── 图 2：判定耗时与变更规模 ──────────────────────────────────────────────────
function costChart() {
  const W = 960;
  const H = 468;
  const rowHeight = 40;
  const rowsTop = 142;
  const maxJudge = Math.max(...data.runs.map((run) => run.judgeDurationMs / 1000));
  const judgeMax = Math.max(20, Math.ceil(maxJudge / 5) * 5);
  const judgeTicks = [];
  for (let tick = 0; tick <= judgeMax; tick += 5) judgeTicks.push(tick);
  const maxDiff = Math.max(...data.runs.map((run) => run.diff.total));
  const diffMax = Math.max(1500, Math.ceil(maxDiff / 300) * 300);
  const diffStep = diffMax <= 1500 ? 500 : 600;
  const diffTicks = [];
  for (let tick = 0; tick <= diffMax; tick += diffStep) diffTicks.push(tick);

  const panels = [
    {
      x: 32,
      width: 440,
      title: '外部判定耗时（秒）',
      selector: (run) => run.judgeDurationMs / 1000,
      xMax: judgeMax,
      ticks: judgeTicks,
      label: (stat) => `${sec(stat.median)}（${round(stat.min, 1).toFixed(1)}–${round(stat.max, 1).toFixed(1)}）`,
    },
    {
      x: 488,
      width: 440,
      title: '变更规模（diff 行数）',
      selector: (run) => run.diff.total,
      xMax: diffMax,
      ticks: diffTicks,
      label: (stat) => `${fmt(stat.median)}（${fmt(stat.min)}–${fmt(stat.max)}）`,
    },
  ];

  const out = [];
  out.push(text(32, 46, '流程开销与变更规模', { size: 20, weight: 700 }));
  out.push(
    text(32, 72, '圆点为 3 轮中位数，横线为最小–最大范围；每次判定均执行应用自带 pnpm verify 与黑盒 API / 浏览器验收', {
      size: 13,
      fill: C.muted,
    }),
  );
  out.push(legend(838, 46));

  for (const panel of panels) {
    const labelWidth = 128;
    const armWidth = 36;
    const valueWidth = 124;
    const barLeft = panel.x + labelWidth + armWidth;
    const barRight = panel.x + panel.width - valueWidth;
    const x = (value) => barLeft + (value / panel.xMax) * (barRight - barLeft);

    out.push(text(panel.x, 112, panel.title, { size: 13, weight: 600 }));
    for (const tick of panel.ticks) {
      out.push(
        `<line x1="${round(x(tick), 2)}" y1="${rowsTop - 8}" x2="${round(x(tick), 2)}" y2="${rowsTop + TASKS.length * 2 * rowHeight - 16}" stroke="${C.grid}" stroke-width="1"/>`,
      );
      out.push(text(x(tick), rowsTop + TASKS.length * 2 * rowHeight - 2, String(tick), { size: 11, fill: C.muted, anchor: 'middle' }));
    }

    TASKS.forEach((taskKind, taskIndex) => {
      ARMS.forEach((arm, armIndex) => {
        const rowIndex = taskIndex * 2 + armIndex;
        const centerY = rowsTop + rowIndex * rowHeight + 12;
        const scaled = stats(arm, taskKind, panel.selector);
        if (armIndex === 0) {
          out.push(
            text(panel.x, rowsTop + taskIndex * 2 * rowHeight + rowHeight / 2 + 8, TASK_LABEL[taskKind], {
              size: 12,
              weight: 600,
            }),
          );
        }
        out.push(text(panel.x + labelWidth, centerY + 4, ARM_LABEL[arm], { size: 11, fill: C.muted }));
        out.push(
          `<rect x="${round(barLeft, 2)}" y="${centerY - 4}" width="${round(barRight - barLeft, 2)}" height="8" rx="4" fill="${C.track}"/>`,
        );
        out.push(
          `<line x1="${round(x(scaled.min), 2)}" y1="${centerY}" x2="${round(x(scaled.max), 2)}" y2="${centerY}" stroke="${ARM_COLOR[arm]}" stroke-width="3" stroke-linecap="round" opacity="0.4"/>`,
        );
        out.push(
          `<circle cx="${round(x(scaled.median), 2)}" cy="${centerY}" r="5.5" fill="${ARM_COLOR[arm]}" stroke="${C.bg}" stroke-width="1.5"/>`,
        );
        out.push(
          text(panel.x + panel.width, centerY + 4, panel.label(scaled), { size: 11, anchor: 'end', fill: C.text }),
        );
      });
    });
  }

  const plainAgg = aggregate('plain');
  const ainsAgg = aggregate('ains');
  const judgeNote = hasFlakeRecheck && ainsAgg.passed < plainAgg.passed
    ? `判定耗时：AINS 的 pnpm verify 含契约校验与内置 API/UI 验收；T1 上界 ${fmt(round(maxJudge, 1))}s 来自 ains-t1-r3 的 15s 超时抖动（复判 ${sec(data.diagnosticRecheck.judgeMs / 1000)}）。`
    : '判定耗时：AINS 臂的 pnpm verify 额外包含契约生成/校验与内置 API/UI 验收；plain 臂为类型检查 + 测试 + 构建。';

  out.push(text(32, 424, judgeNote, { size: 12, fill: C.muted }));
  out.push(
    text(32, 444, '变更规模为改动前后 shasum 的 diff 行数（新增 + 删除），不含依赖、构建产物、package.json 与锁文件。', {
      size: 12,
      fill: C.muted,
    }),
  );

  return frame(
    W,
    H,
    'AINS 与普通工程的判定耗时与变更规模',
    `左：外部判定耗时中位数与范围（AINS ${sec(ainsAgg.judgeMedian)} vs plain ${sec(plainAgg.judgeMedian)}）；右：diff 行数中位数与范围（AINS ${fmt(ainsAgg.diffMedian)} vs plain ${fmt(plainAgg.diffMedian)}）。`,
    out.join('\n'),
  );
}

fs.mkdirSync(outDir, { recursive: true });
const outputs = [
  ['ab-bench-scorecard.svg', scorecardChart()],
  ['ab-bench-elapsed.svg', elapsedChart()],
  ['ab-bench-cost.svg', costChart()],
];
for (const [name, svg] of outputs) {
  const target = path.join(outDir, name);
  fs.writeFileSync(target, svg, 'utf8');
  console.log(`wrote ${path.relative(repoRoot, target)} (${Buffer.byteLength(svg)} bytes)`);
}
