// 本地开发辅助。对比开工时的工作树，不能代替沙箱、CI 或独立审查。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [action, id] = process.argv.slice(2);
const fail = message => { throw new Error(message); };
function run(cmd, args, cwd = root, ok = [0], env = process.env) {
  const p = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 ** 2 });
  if (p.error) throw p.error;
  const log = p.stdout + p.stderr;
  if (!ok.includes(p.status)) fail(log.slice(-4000) + '\n失败 ' + [cmd, ...args].join(' '));
  return { log, status: p.status };
}
const git = (...args) => run('git', args).log;
const hash = data => createHash('sha256').update(data).digest('hex');

const LEGACY_WRITE_MAP = {
  'templates/base/server/src/management.ts': 'modules/governance/backend/service-nodes.ts',
  'templates/base/tests/service-counts.test.ts': 'tests/integration/governance-service-counts.test.ts',
};
const ALLOWED_WRITE = p =>
  (/^(?:modules\/[a-z0-9-]+\/(?:backend|frontend|contracts|database|tests)|examples\/order-analysis\/modules\/[a-z0-9-]+\/(?:backend|frontend|contracts|workers|database|tests)|foundation\/runtime\/(?:core|contracts|server|web|worker)|apps\/(?:server|worker|web)\/src)\/[A-Za-z0-9_./-]+$/.test(p) ||
    /^tests\/[A-Za-z0-9_./-]+\.(?:ts|tsx|mjs|json)$/.test(p)) &&
  !p.includes('..');

function mapWrites(writes) {
  return writes.map(p => LEGACY_WRITE_MAP[p] ?? p);
}

function snapshot() {
  const files = Object.create(null);
  for (const path of new Set(git('ls-files', '-co', '--exclude-standard', '-z').split('\0'))) {
    if (!path) continue;
    const full = resolve(root, path);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st) continue;
    if (!st.isFile() && !st.isSymbolicLink()) fail('无法检查 ' + path);
    files[path] = st.mode + ':' + hash(st.isSymbolicLink() ? readlinkSync(full) : readFileSync(full));
  }
  return { head: git('rev-parse', 'HEAD').trim(), index: hash(git('ls-files', '-s', '-z')), files };
}

function changes(before, writes) {
  const after = snapshot();
  if (before.head !== after.head || before.index !== after.index) fail('HEAD 或暂存区已变化，请核对并发改动。');
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const changed = [...paths].filter(p => before.files[p] !== after.files[p]);
  const extra = changed.filter(p => !writes.includes(p));
  if (extra.length) fail('出现任务外变更，先确认来源，禁止自动回滚。\n' + extra.join('\n'));
  return changed;
}

function suite() {
  for (const step of ['generate:contracts', 'check:contracts', 'typecheck', 'test']) {
    const { log } = run('pnpm', [step], root);
    console.log('通过 pnpm ' + step);
    if (step === 'test') console.log(log.trim().split('\n').slice(-8).join('\n'));
  }
}

const ISOLATED_FILES = /^(?:foundation|modules|examples|apps|tests|tools|scripts|docs\/ai)\//;
const ISOLATED_ROOT_FILES = new Set([
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'ains.config.json', 'tsconfig.json',
]);

// 用新测试跑旧实现。只在临时目录重建，不改工作区或 Git 暂存区。
function replay(before, dir, writes, tests) {
  const tmp = mkdtempSync(resolve(tmpdir(), 'ains-replay-'));
  try {
    for (const path of new Set([...Object.keys(before.files), ...tests])) {
      if (!ISOLATED_ROOT_FILES.has(path) && !ISOLATED_FILES.test(path)) continue;
      if (path.startsWith('templates/base/')) continue;
      if (path.startsWith('.ains/') || path.startsWith('dist/') || path.startsWith('data/') || path.startsWith('artifacts/')) continue;
      const destination = resolve(tmp, path);
      mkdirSync(dirname(destination), { recursive: true });
      const i = writes.indexOf(path);
      const source = i >= 0 && !tests.includes(path) ? resolve(dir, 'before-' + i) : resolve(root, path);
      if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) continue;
      copyFileSync(source, destination);
    }
    symlinkSync(resolve(root, 'node_modules'), resolve(tmp, 'node_modules'), 'dir');
    for (const path of tests) {
      const { status, log } = run(
        process.execPath,
        ['--import', 'tsx', '--test', '--test-reporter=tap', resolve(tmp, path)],
        tmp,
        [0, 1],
      );
      if (status !== 1 || !log.includes('ERR_ASSERTION'))
        fail('新回归测试未在旧实现上触发业务断言。\n' + log.slice(-900));
      console.log('已在旧实现上复现，请复核失败原因。\n' + log.slice(0, 800));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function main() {
  if (!['start','check','diff'].includes(action) || !/^[A-Z][A-Z0-9-]*$/.test(id ?? ''))
    fail('用法 node tools/flash/task.mjs start|check|diff S01');
  const card = readFileSync(resolve(root, 'docs/ai/cards', id + '.md'), 'utf8');
  const parsed = JSON.parse(card.match(/~~~json\s*([\s\S]*?)~~~/)?.[1] ?? 'null') ?? {};
  const originalWrites = parsed.writes;
  const { red, green } = parsed;
  if (!Array.isArray(originalWrites) || !originalWrites.length || !red || !green)
    fail('请检查任务卡中的 writes、red、green。');
  const writes = mapWrites(originalWrites);
  if (!writes.every(p => ALLOWED_WRITE(p)))
    fail('任务卡写入路径不在新工程允许区域内: ' + writes.join(', '));
  if (originalWrites.some(p => p.startsWith('templates/base/'))) {
    console.log('已保留旧任务卡/检查点记录；路径按新工程映射:', originalWrites.map((p, i) => `${p} -> ${writes[i]}`).join('; '));
  }
  const legacyDir = resolve(root, git('rev-parse','--git-path','ains-flash/' + id).trim());
  const location = resolve(root, git('rev-parse','--git-path','ains-flash/task-ea1/' + id).trim());
  if (existsSync(legacyDir) && !existsSync(location)) {
    console.log('检测到旧路径检查点（保留不动），新工程使用独立检查点 ains-flash/task-ea1/' + id + '。');
  }
  const state = resolve(location, 'baseline.json');
  const probe = () => run(process.execPath, ['--import','tsx','tools/flash/' + id + '.probe.mjs'], root, [0,1]);
  if (action === 'start' && !existsSync(state)) {
    const before = snapshot();
    suite();
    const result = probe();
    if (result.status !== 1 || !result.log.includes('ERR_ASSERTION') || !result.log.includes(red))
      fail('未复现指定业务断言，核对环境或任务是否已完成。\n' + result.log.slice(-1600));
    console.log('已复现预期失败\n' + result.log.slice(0, 700));
    changes(before, []);
    mkdirSync(location, { recursive: true });
    for (const [i,p] of writes.entries()) {
      if (before.files[p]) writeFileSync(resolve(location, 'before-' + i), readFileSync(resolve(root,p)), { mode: 0o600 });
    }
    writeFileSync(state, JSON.stringify(before), { flag: 'wx', mode: 0o600 });
    console.log('已保存本地基线，不会覆盖。');
  }
  if (!existsSync(state)) fail('尚无基线，请先执行 start ' + id);
  const before = JSON.parse(readFileSync(state,'utf8'));
  const changed = changes(before, writes);
  console.log('相对开工时的变更', changed);
  if (action === 'start') return console.log(card);
  if (action === 'diff') {
    for (const p of changed) {
      const oldPath = before.files[p] ? resolve(location, 'before-' + writes.indexOf(p)) : '/dev/null';
      const newPath = existsSync(resolve(root,p)) ? p : '/dev/null';
      console.log(run('git', ['diff','--no-index','--no-ext-diff','--no-textconv','--',oldPath,newPath], root, [0,1]).log);
    }
    return;
  }
  if (!writes.every(p => changed.includes(p) && lstatSync(resolve(root,p), {throwIfNoEntry:false})?.isFile()))
    fail('卡内必交文件必须逐一有变更且保留为普通文件。');
  const tests = writes.filter(p => p.endsWith('.test.ts'));
  if (!tests.length) fail('修复卡必须包含回归测试。');
  replay(before, location, writes, tests);
  for (const path of tests) {
    const { log } = run(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', resolve(root, path)], root);
    if (!/^# pass [1-9]/m.test(log) || /^# (?:skipped|todo) [1-9]/m.test(log))
      fail('回归测试没有有效通过项，或存在跳过项。\n' + log.slice(-800));
    console.log('回归测试通过 ' + path);
  }
  const result = probe();
  if (result.status !== 0 || !result.log.includes(green)) fail('独立验收未通过\n' + result.log.slice(-1600));
  console.log(green);
  suite();
  changes(before, writes);
  console.log('局部检查通过，待独立复核。未运行全量验收。');
}
try { main(); } catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
