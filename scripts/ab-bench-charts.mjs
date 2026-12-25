#!/usr/bin/env node
// 生成 README「实测数据」章节使用的 A/B 基准对比图（纯 Node，无第三方依赖）。
//
// 用法：
//   node scripts/ab-bench-charts.mjs [数据 JSON] [输出目录]
//
// 默认读取 docs/ai/ab-bench-2026-12-25.json，写入 docs/artifacts/：
//   ab-bench-scorecard.svg 结论先行的对照计分卡（README 使用：谁更好、好多少）
//   ab-bench-elapsed.svg  会话耗时对比（每次独立会话一根柱）
//   ab-bench-cost.svg     外部判定耗时与变更规模（中位数 + 最小–最大范围）
//
// 图表只做「事实呈现」：两臂通过率、耗时、判定开销与改动规模，方向与幅度由数据决定，不做优劣推断。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataPath = path.resolve(process.argv[2] ?? path.join(repoRoot, 'docs/ai/ab-bench-2026-12-25.json'));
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
  const sum = (selector) => runs.reduce((total, run) => total + selector(run), 0);
  return {
    n: runs.length,
    passed: runs.filter((run) => run.passed).length,
    checksPassed: sum((run) => run.passedChecks),
    checksTotal: sum((run) => run.checks),
    outOfScope: sum((run) => run.outOfScopeFiles),
    elapsedMedian: median(runs.map((run) => run.modelElapsedSec)),
    judgeMedian: median(runs.map((run) => run.judgeDurationMs / 1000)),
    filesMean: mean(runs.map((run) => run.changedFilesCount)),
    diffMedian: median(runs.map((run) => run.diff.total)),
  };
}

const ratioText = (value) => `${value >= 10 ? round(value, 1) : round(value, 2)} 倍`;
const sec = (value) => `${round(value, 1).toFixed(1)}s`;

function verdictOf(row) {
  const p = row.plainValue;
  const a = row.ainsValue;
  if (Math.abs(a - p) < 1e-9) return { text: '持平', tone: 'tie' };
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

  const rows = [
    {
      label: '首次验收通过',
      note: `${plain.n} 次独立会话，越高越好`,
      kind: 'rate',
      plainValue: plain.passed / plain.n,
      ainsValue: ains.passed / ains.n,
      plainText: `${plain.passed}/${plain.n}`,
      ainsText: `${ains.passed}/${ains.n}`,
    },
    {
      label: '判定检查项通过',
      note: '累计检查项，越高越好',
      kind: 'rate',
      plainValue: plain.checksPassed / plain.checksTotal,
      ainsValue: ains.checksPassed / ains.checksTotal,
      plainText: `${plain.checksPassed}/${plain.checksTotal}`,
      ainsText: `${ains.checksPassed}/${ains.checksTotal}`,
    },
    {
      label: '越界文件',
      note: '改动范围之外的文件，越少越好',
      kind: 'size',
      plainValue: plain.outOfScope,
      ainsValue: ains.outOfScope,
      plainText: String(plain.outOfScope),
      ainsText: String(ains.outOfScope),
    },
    {
      label: '会话耗时',
      note: '中位数，越短越好',
      kind: 'time',
      plainValue: plain.elapsedMedian,
      ainsValue: ains.elapsedMedian,
      plainText: `${fmt(plain.elapsedMedian)}s`,
      ainsText: `${fmt(ains.elapsedMedian)}s`,
    },
    {
      label: '外部判定耗时',
      note: '中位数，越短越好',
      kind: 'time',
      plainValue: plain.judgeMedian,
      ainsValue: ains.judgeMedian,
      plainText: sec(plain.judgeMedian),
      ainsText: sec(ains.judgeMedian),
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
      label: 'diff 行数',
      note: '中位数，越少越好',
      kind: 'size',
      plainValue: plain.diffMedian,
      ainsValue: ains.diffMedian,
      plainText: fmt(plain.diffMedian),
      ainsText: fmt(ains.diffMedian),
    },
  ].map((row) => ({ ...row, verdict: verdictOf(row) }));

  const qualityTie = rows.slice(0, 3).every((row) => row.verdict.tone === 'tie');
  const qualityLine = qualityTie
    ? `质量持平：两臂各 ${ains.passed}/${ains.n} 首次验收通过，检查项 ${ains.checksPassed}/${ains.checksTotal}，越界文件 ${ains.outOfScope}。`
    : `质量：AINS ${ains.passed}/${ains.n} 首次验收通过（plain ${plain.passed}/${plain.n}），检查项 ${ains.checksPassed}/${ains.checksTotal}，越界文件 ${ains.outOfScope}。`;
  const direction = (row) => (row.verdict.tone === 'worse' ? '更慢' : row.verdict.tone === 'better' ? '更快' : '持平');
  const elapsedRow = rows[3];
  const judgeRow = rows[4];
  const costLine =
    `耗时：AINS 会话耗时是普通工程的 ${ratioText(elapsedRow.ainsValue / elapsedRow.plainValue)}（${direction(elapsedRow)}，` +
    `中位 ${elapsedRow.ainsText} vs ${elapsedRow.plainText}），外部判定耗时是 ${ratioText(judgeRow.ainsValue / judgeRow.plainValue)}` +
    `（${direction(judgeRow)}，${judgeRow.ainsText} vs ${judgeRow.plainText}）。`;

  const out = [];
  out.push(text(32, 46, 'AINS 与普通工程对照：谁更好，好多少', { size: 20, weight: 700 }));
  out.push(
    text(32, 72, `${data.model.replace('magpie/opencode-go/', '')} · 每臂 ${plain.n} 次独立会话 · 同一版判定脚本验收`, {
      size: 13,
      fill: C.muted,
    }),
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
    text(32, footerY, '条形长度只在同一行内可比；右侧标签直接给出方向与倍数（更慢 / 更多表示 AINS 数值更高）。', {
      size: 12,
      fill: C.muted,
    }),
  );
  out.push(
    text(
      32,
      footerY + 22,
      `口径：每臂 n=${plain.n}，3 类任务 × 3 轮；合成数据、临时 SQLite、单一 Chromium；耗时含最长约 8 秒轮询误差与 4 路并发负载。`,
      { size: 12, fill: C.muted },
    ),
  );

  return frame(
    W,
    footerY + 48,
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
  const yMax = 650;
  const ticks = [0, 200, 400, 600];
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
      `${data.model.replace('magpie/opencode-go/', '')} · 3 类任务 × 3 轮 · 每根柱为一次独立会话（派发 → worker_done 墙钟时间）`,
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
          text(barLeft + barWidth / 2, barTop - 6, String(value), {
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

  const elapsed = Object.fromEntries(ARMS.map((arm) => [arm, median(data.runs.filter((r) => r.arm === arm).map((r) => r.modelElapsedSec))]));
  const passed = Object.fromEntries(
    ARMS.map((arm) => {
      const runs = data.runs.filter((r) => r.arm === arm);
      return [arm, `${runs.filter((r) => r.passed).length}/${runs.length}`];
    }),
  );
  const checks = Object.fromEntries(
    ARMS.map((arm) => {
      const runs = data.runs.filter((r) => r.arm === arm);
      return [arm, `${runs.reduce((sum, r) => sum + r.passedChecks, 0)}/${runs.reduce((sum, r) => sum + r.checks, 0)}`];
    }),
  );

  out.push(
    text(
      32,
      412,
      `中位耗时：plain ${fmt(elapsed.plain)}s · AINS ${fmt(elapsed.ains)}s　｜　首次验收通过：plain ${passed.plain} · AINS ${passed.ains}　｜　检查项：plain ${checks.plain} · AINS ${checks.ains}`,
      { size: 13, weight: 600 },
    ),
  );
  out.push(
    text(
      32,
      436,
      '两臂功能验收全部通过，AINS 未体现速度优势：会话内含契约生成/校验与内置 API/UI 验收等额外步骤。每臂 n=9，合成数据与临时 SQLite，Chromium 单浏览器。',
      { size: 12, fill: C.muted },
    ),
  );

  return frame(
    W,
    H,
    'AINS 与普通工程的会话耗时对比',
    `3 类任务各 3 轮的会话墙钟耗时；plain 中位 ${fmt(elapsed.plain)} 秒，AINS 中位 ${fmt(elapsed.ains)} 秒，两臂首次验收通过率均为 ${passed.ains}。`,
    out.join('\n'),
  );
}

// ── 图 2：判定耗时与变更规模 ──────────────────────────────────────────────────
function costChart() {
  const W = 960;
  const H = 468;
  const rowHeight = 40;
  const rowsTop = 142;
  const panels = [
    {
      x: 32,
      width: 440,
      title: '外部判定耗时（秒）',
      selector: (run) => run.judgeDurationMs / 1000,
      xMax: 20,
      ticks: [0, 5, 10, 15, 20],
      label: (stat) => `${fmt(round(stat.median, 1))}s（${fmt(round(stat.min, 1))}–${fmt(round(stat.max, 1))}）`,
    },
    {
      x: 488,
      width: 440,
      title: '变更规模（diff 行数）',
      selector: (run) => run.diff.total,
      xMax: 1700,
      ticks: [0, 500, 1000, 1500],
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
    const labelWidth = 134;
    const armWidth = 40;
    const valueWidth = 112;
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

  out.push(
    text(32, 424, '判定耗时：AINS 臂的 pnpm verify 额外包含契约生成/校验与内置 API/UI 验收；plain 臂为类型检查 + 测试 + 构建。', {
      size: 12,
      fill: C.muted,
    }),
  );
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
    '左：外部判定耗时中位数与范围；右：模型改动 diff 行数中位数与范围。两臂改动规模相近，AINS 判定耗时更高。',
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
