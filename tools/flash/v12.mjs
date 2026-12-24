// 连续开发的本地检查点。只打印任务、复跑验收和记录进度，不调用外部模型。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [action = 'start', requested] = process.argv.slice(2);
const hash = data => createHash('sha256').update(data).digest('hex');
const read = file => readFileSync(resolve(root, file), 'utf8');
const fail = message => { throw new Error(message); };

function run(cmd, args, cwd = root, env = process.env) {
  const result = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 32 * 1024 ** 2 });
  if (result.error) throw result.error;
  if (result.status !== 0) fail([cmd, ...args].join(' ') + ' 未通过\n' +
    result.stdout.slice(-3000) + '\n' + result.stderr.slice(-1500));
  return result.stdout;
}
const git = (...args) => run('git', args);
const plan = read('docs/ai/V1.2.md');
const [intro, ...parts] = plan.split(/(?=^## B\d+ )/m);
const stages = parts.map(text => ({
  id: text.match(/^## (B\d+)/)[1],
  ids: text.match(/^验收编号 .+$/m)[0].match(/A\d\d/g),
  text,
}));
const legacyLocation = resolve(root, git('rev-parse', '--git-path', 'ains-flash/v12').trim());
if (existsSync(join(legacyLocation, 'progress.json')) && action === 'start') {
  console.log('检测到旧 templates/base 路径的 V1.2 检查点 ains-flash/v12；旧记录保留，本窗口使用独立检查点 ains-flash/v12-ea1。');
}
const location = resolve(root, git('rev-parse', '--git-path', 'ains-flash/v12-ea1').trim());
const file = join(location, 'progress.json');
const report = 'docs/ai/V1.2-RESULTS.md';
const allowed = p => p === report ||
  /^modules\/[a-z0-9-]+\/(?:backend|frontend|contracts|database|tests)\/.+\.(?:ts|tsx|json|md)$/.test(p) ||
  /^examples\/order-analysis\/modules\/[a-z0-9-]+\/(?:backend|frontend|contracts|workers|database|tests)\/.+\.(?:ts|tsx|json|md)$/.test(p) ||
  /^foundation\/runtime\/(?:core|contracts|server|web|worker)\/.+\.(?:ts|tsx|json)$/.test(p) ||
  /^apps\/(?:server|worker|web)\/src\/.+\.(?:ts|tsx|json)$/.test(p) ||
  /^tests\/integration\/v12-.+\.test\.ts$/.test(p) ||
  /^tests\/e2e\/(?:ui-check|e2e-check)\.mjs$/.test(p) ||
  /^tests\/fixtures\/v12\/.+$/.test(p);

function snapshot() {
  const files = Object.create(null);
  const names = git('ls-files', '-co', '--exclude-standard', '-z').split('\0').filter(Boolean);
  for (const p of new Set(names.sort())) {
    const path = resolve(root, p);
    const s = lstatSync(path, { throwIfNoEntry: false });
    if (!s) continue;
    if (!s.isFile() && !s.isSymbolicLink()) fail('无法记录 ' + p);
    files[p] = s.mode + ':' + hash(s.isSymbolicLink() ? readlinkSync(path) : readFileSync(path));
  }
  return { files, head: git('rev-parse', 'HEAD').trim(), index: hash(git('ls-files', '-s', '-z')) };
}

function diff(before, now) {
  if (before.head !== now.head || before.index !== now.index) fail('HEAD 或暂存区发生变化，请核对其他写入者，不自动回滚。');
  const keys = new Set([...Object.keys(before.files), ...Object.keys(now.files)]);
  const paths = [...keys].filter(p => before.files[p] !== now.files[p]);
  const extra = paths.filter(p => !allowed(p) || !now.files[p] || !lstatSync(resolve(root, p)).isFile());
  if (extra.length) fail('发现范围外修改或删除。请核对来源，禁止自动清理。\n' + extra.join('\n'));
  return paths;
}

function save(state) {
  mkdirSync(location, { recursive: true });
  const temp = file + '.' + process.pid;
  writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(temp, file);
}

function show(state, current) {
  const pending = stages[state.done.length];
  const touched = diff(state.last, current);
  console.log('已验证阶段', state.done.map(s => s.id).join(' ') || '无', '本阶段变化', touched);
  if (!pending) {
    if (touched.length) fail('最终验收后仍有改动，请重新运行 check B7。');
    console.log('B1～B7 自动检查通过。请核对证据，汇总未覆盖风险和待评审项。');
    return;
  }
  console.log(intro.trim(), '\n\n' + pending.text.trim());
  console.log('本阶段完成后执行 node tools/flash/v12.mjs check ' + pending.id + '，成功后直接接着开发。');
}

function testStage(stage) {
  const testPath = 'tests/integration/v12-' + stage.id.toLowerCase() + '.test.ts';
  if (!existsSync(join(root, testPath))) fail('缺少 ' + testPath);
  const tap = run(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', testPath], root);
  if (/^# (?:skipped|todo) [1-9]/m.test(tap)) fail(testPath + ' 存在跳过或待办用例。');
  for (const id of stage.ids) {
    if (!new RegExp('^ok [0-9]+ - ' + id + ' ', 'm').test(tap))
      fail(testPath + ' 缺少通过的顶层测试，名称须以 “' + id + ' ” 开头。');
  }
  console.log(testPath, stage.ids.join(' '), '通过');
}

const ISOLATED_TOP = [
  'foundation', 'modules', 'examples', 'apps', 'tests', 'tools', 'scripts', 'templates', 'docs/ai',
];
const ISOLATED_ROOT_FILES = [
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'ains.config.json', 'tsconfig.json',
  'README.md',
];

function copyIsolated(current, tmp) {
  for (const p of Object.keys(current.files)) {
    const rootFile = ISOLATED_ROOT_FILES.includes(p);
    const underTop = ISOLATED_TOP.some((top) => p === top || p.startsWith(top + '/'));
    if (!rootFile && !underTop) continue;
    if (p.startsWith('templates/base/')) continue;
    if (p.startsWith('docs/ai/v12') && p !== report) continue;
    if (p.includes('/node_modules/') || p.startsWith('node_modules/')) continue;
    if (p.startsWith('.ains/') || p.startsWith('dist/') || p.startsWith('data/') || p.startsWith('artifacts/')) continue;
    const full = resolve(root, p);
    if (!lstatSync(full).isFile()) fail('隔离验收只复制普通文件 ' + p);
    mkdirSync(dirname(join(tmp, p)), { recursive: true });
    copyFileSync(full, join(tmp, p));
  }
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (rootPkg.scripts && rootPkg.scripts['verify:core']) {
    // root files copied above; ensure generated directories are absent in the clean copy
    rmSync(join(tmp, '.ains'), { recursive: true, force: true });
    rmSync(join(tmp, 'dist'), { recursive: true, force: true });
  }
}

async function isolatedVerify(current, final) {
  const tmp = mkdtempSync(join(tmpdir(), 'ains-v12-'));
  try {
    copyIsolated(current, tmp);
    symlinkSync(join(root, 'node_modules'), join(tmp, 'node_modules'), 'dir');
    const server = createServer();
    await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
    const port = server.address().port;
    await new Promise(done => server.close(done));
    const env = { ...process.env, E2E_PORT: String(port) };
    delete env.AI_NATIVE_SCAFFOLD_TEMPLATE;
    delete env.DEMO_WORKER_DB;
    delete env.DEMO_DB;
    delete env.DEMO_DATA_DIR;
    delete env.PLATFORM_URL;
    delete env.DEMO_URL;
    delete env.E2E_BASE_URL;
    const command = final ? 'verify' : 'verify:core';
    console.log('在临时副本运行 pnpm ' + command);
    const log = run('pnpm', [command], tmp, env);
    mkdirSync(location, { recursive: true });
    writeFileSync(join(location, command + '.log'), log, { mode: 0o600 });
    if (final) {
      if (!log.includes('V12_UI_PASS A19 A20')) fail('缺少浏览器验收标识。');
      const assets = join(tmp, 'artifacts');
      for (const name of ['v12-wide.png', 'v12-narrow.png']) {
        if (!existsSync(join(assets, name))) fail('缺少浏览器截图 ' + name);
        copyFileSync(join(assets, name), join(location, name));
      }
      console.log('报告与截图', location);
    }
    console.log('pnpm ' + command + ' 通过');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  if (stages.map(s => s.id).join() !== 'B1,B2,B3,B4,B5,B6,B7' ||
      Array.from({length:20}, (_,i) => 'A' + String(i+1).padStart(2,'0')).some(id => !stages.some(s => s.ids.includes(id))))
    fail('计划不完整，请核对阶段和验收编号。');
  if (action === 'plan') return console.log(plan);
  if (!['start','check'].includes(action)) fail('用法 node tools/flash/v12.mjs [start | plan | check B1]');
  const current = snapshot();
  if (!existsSync(file)) {
    if (action !== 'start') fail('请先运行 node tools/flash/v12.mjs start');
    const probe = run(process.execPath, ['--import','tsx','tools/flash/S01.probe.mjs'], root);
    if (!probe.includes('S01_PROBE_PASS')) fail('S01 独立探针未通过。');
    console.log(probe.trim());
    save({ last: current, done: [] });
  }
  const state = JSON.parse(readFileSync(file, 'utf8'));
  if (action === 'start') return show(state, current);
  const i = Math.min(state.done.length, stages.length - 1);
  const stage = stages[i];
  if (requested !== stage.id) fail('当前应执行 check ' + stage.id + '，不能跳过检查。');
  const touched = diff(state.last, current);
  if (!existsSync(resolve(root, report))) fail('缺少 ' + report);
  const evidence = read(report);
  if (!evidence.includes('## ' + requested + ' ')) fail('缺少本阶段结果章节。');
  if (state.done.length < stages.length && (!touched.includes(report) || !touched.some(p => p !== report)))
    fail('本阶段须包含源码变更和结果记录。');
  for (const s of stages.slice(0,i+1)) {
    for (const id of s.ids) if (!evidence.includes(id)) fail('未记录 ' + id + ' 的证据。');
    testStage(s);
  }
  const probeOutput = run(process.execPath, ['--import','tsx','tools/flash/S01.probe.mjs'], root);
  if (!probeOutput.includes('S01_PROBE_PASS')) fail('S01 独立探针未通过。');
  console.log(probeOutput.trim());
  if (['B2', 'B4', 'B6', 'B7'].includes(requested)) {
    await isolatedVerify(current, requested === 'B7');
  } else {
    for (const step of ['check:contracts','typecheck','test']) {
      run('pnpm', [step], root);
      console.log('通过 pnpm ' + step);
    }
  }
  if (diff(current, snapshot()).length) fail('验收期间文件变化，重新检查。');
  state.last = current;
  state.done[i] = { id: requested, time: new Date().toISOString(), paths: touched, ids: stage.ids };
  save(state);
  show(state, current);
}
main().catch(err => { console.error(err.message); process.exitCode = 1; });
