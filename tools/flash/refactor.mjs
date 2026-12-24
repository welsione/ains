// EA-1 阶段导航与最低限度复核。不会调用模型、改写产品代码或启动 V1.2。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = path => readFileSync(resolve(root, path), 'utf8');
const fail = message => { throw new Error(message); };
const plan = read('docs/ai/REFACTOR.md');
const [instructions, ...stages] = plan.split(/(?=^## R\d+ )/m);
const report = 'docs/ai/REFACTOR-RESULTS.md';
const digest = input => createHash('sha256').update(input).digest('hex');
const revision = digest(plan + read('docs/ENGINEERING-ARCHITECTURE.md') + read('tools/flash/refactor.mjs'));
const gates = [
  ['probe', 'legacy-tests', 'test:scaffold'],
  ['test:scaffold', 'verify:scaffold'],
  ['test:architecture', 'test:scaffold'],
  ['test:module governance', 'test:s01', 'test:architecture', 'test:codegen'],
  ['verify:core', 'test:s01', 'catalog contentRef'],
  ['build', 'test:artifacts', 'test:codegen', 'test:architecture'],
  ['test:scaffold', 'verify:scaffold', 'test:s01', 'v12-plan'],
  ['verify'],
];

function git(...args) {
  const p = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (p.status !== 0) fail('需要当前工作树的 Git 元数据。' + (p.stderr || ''));
  return p.stdout.trim();
}

async function runGate(key) {
  let cwd = root, cmd = 'pnpm', args = key.split(' ');
  if (key === 'legacy-tests') args = ['--dir', 'templates/base', 'test'];
  if (key === 'probe') {
    cwd = join(root, 'templates/base');
    cmd = process.execPath;
    args = ['--import', 'tsx', '../../tools/flash/S01.probe.mjs'];
  }
  if (key === 'v12-plan') {
    cmd = process.execPath;
    args = ['tools/flash/v12.mjs', 'plan'];
  }
  const env = { ...process.env };
  for (const name of ['DEMO_DB','DEMO_WORKER_DB','DEMO_DATA_DIR','DEMO_URL','PLATFORM_URL',
    'E2E_BASE_URL','AI_NATIVE_SCAFFOLD_TEMPLATE']) delete env[name];
  const server = createServer();
  await new Promise((ok, reject) => server.once('error',reject).listen(0, '127.0.0.1', ok));
  env.E2E_PORT = String(server.address().port);
  await new Promise(ok => server.close(ok));
  console.log('运行', cmd, ...args);
  const p = spawnSync(cmd, args, { cwd, encoding: 'utf8', env, maxBuffer: 64 * 1024 ** 2 });
  if (p.error) throw p.error;
  if (p.status !== 0) fail(p.stdout.slice(-3500) + '\n' + p.stderr.slice(-1800) + '\n未通过 ' + key);
  if (key === 'probe' && !p.stdout.includes('S01_PROBE_PASS')) fail('缺少 S01 复核标识。');
  if (key === 'v12-plan' && Array.from({length:7}, (_,i) => '## B' + (i+1) + ' ').some(x => !p.stdout.includes(x)))
    fail('V1.2 计划缺少阶段。');
  return { command: [cmd, ...args].join(' '), exit: p.status, outputDigest: digest(p.stdout) };
}

function evidence(id) {
  if (!existsSync(resolve(root, report))) fail('请先按任务书记录 ' + report);
  const block = read(report).split(/(?=^## R\d+ )/m).filter(s => s.startsWith('## ' + id + ' '));
  if (block.length !== 1) fail('应有一个独立章节 ## ' + id + ' 阶段名');
  for (const field of ['变更','验证','结果','风险']) {
    if (!block[0].split(/\r?\n/).some(line => line.startsWith(field + ' ') && line.slice(3).trim()))
      fail(id + ' 需要记录独立一行 “' + field + ' 具体内容”。');
  }
  if (id === 'R7') for (let i=1; i<=8; i++) {
    if (!block[0].includes('EA0' + i)) fail('请逐项记录 EA0' + i);
  }
  return digest(block[0].trim());
}

async function main() {
  const [action = 'start', requested] = process.argv.slice(2);
  if (stages.length !== gates.length || stages.some((s,i) => !s.startsWith('## R'+i+' '))) fail('任务书阶段不完整。');
  if (action === 'plan') return console.log(plan);
  if (!['check','start'].includes(action)) fail('用法 node tools/flash/refactor.mjs start | plan | check R0');
  const directory = resolve(root, git('rev-parse','--git-path','ains-flash/refactor'));
  const file = join(directory, 'progress.json');
  const state = existsSync(file) ? JSON.parse(read(file)) : { revision, done: [] };
  if (state.revision !== revision) fail('任务书或检查逻辑已变化，先对照已完成证据，禁止静默重置进度。');
  if (action === 'check') {
    const i = Math.min(state.done.length, stages.length - 1);
    const id = 'R' + i;
    if (requested !== id) fail('当前复核阶段为 ' + id + '，禁止跳步。');
    const record = evidence(id);
    const results = [];
    for (const key of gates[i]) results.push(await runGate(key));
    if (record !== evidence(id)) fail('复核期间记录变化，请核对后重试。');
    state.done[i] = { id, time: new Date().toISOString(), record, results };
    mkdirSync(directory, {recursive:true});
    const tmp = file + '.' + process.pid;
    writeFileSync(tmp, JSON.stringify(state,null,2), {mode:0o600});
    renameSync(tmp, file);
    console.log(id, '最低自动检查通过。');
  }
  const i = state.done.length;
  console.log('已通过的检查点', state.done.map(r=>r.id).join(' ') || '无');
  if (i === stages.length) return console.log('请核对 EA01～EA08 证据并交付。工作树若有后续变化，请再跑 check R7。不启动功能开发。');
  console.log(instructions.trim(), '\n\n' + stages[i].trim());
  console.log('完成后运行 node tools/flash/refactor.mjs check R' + i + '，成功就继续下一阶段。');
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
