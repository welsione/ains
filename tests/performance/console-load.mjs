import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { buildRootApp } from '../../apps/server/src/app.ts';
import { modules } from '../../.ains/generated/registry/server.ts';
import { startConsole } from '../../apps/server/src/console.ts';

const TASK_COUNT = Number(process.env.CONSOLE_LOAD_TASKS ?? 100_000);
const PROCESS_COUNT = 1_000;
const scope = { tenantId: 'bench-tenant', appId: 'bench-app' };
const token = randomBytes(32).toString('base64url');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-load-'));
const dbPath = path.join(dir, 'bench.sqlite');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}
function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    maxMs: Number((sorted.at(-1) ?? 0).toFixed(3)),
  };
}
async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  return port;
}
function insertSynthetic(root, now) {
  const scopeArgs = [scope.tenantId, scope.appId];
  root.db.prepare(
    `INSERT INTO worker_heartbeats(tenant_id, app_id, worker_id, task_types_json, last_seen_at)
     VALUES(?, ?, ?, ?, ?) ON CONFLICT(tenant_id, app_id, worker_id) DO UPDATE SET
       task_types_json = excluded.task_types_json, last_seen_at = excluded.last_seen_at`,
  ).run(...scopeArgs, 'bench-worker-1', '["crawler.fetch","agent.analyze"]', now.toISOString());
  root.db.prepare(
    `INSERT INTO worker_heartbeats(tenant_id, app_id, worker_id, task_types_json, last_seen_at)
     VALUES(?, ?, ?, ?, ?) ON CONFLICT(tenant_id, app_id, worker_id) DO UPDATE SET
       task_types_json = excluded.task_types_json, last_seen_at = excluded.last_seen_at`,
  ).run(...scopeArgs, 'bench-worker-2', '["business.persist"]', new Date(now.getTime() - 2_000).toISOString());
  const processStmt = root.db.prepare(
    `INSERT INTO processes(id, tenant_id, app_id, workflow_id, workflow_version, definition_json,
       resolved_json, business_key, state, current_step, input_json, output_json, error_json,
       trace_id, created_at, updated_at)
     VALUES(?, ?, ?, 'scrape-analyze-persist', 2, ?, NULL, ?, ?, NULL, '{}', NULL, NULL, ?, ?, ?)`,
  );
  const definition = JSON.stringify({
    id: 'scrape-analyze-persist', version: 2, inputSchema: 'workflow-input@1',
    steps: [
      { id: 'fetch', use: 'crawler.fetch@1', input: { sourceUrl: '$input.sourceUrl' }, next: 'analyze' },
      { id: 'analyze', use: 'agent.analyze@1', input: { contentRef: '$fetch.contentRef' }, next: 'save' },
      { id: 'save', use: 'business.persist@1', input: { orderId: '$input.orderId' }, next: null },
    ],
  });
  const states = ['COMPLETED', 'COMPLETED', 'FAILED', 'CANCELLED', 'RUNNING'];
  for (let i = 0; i < PROCESS_COUNT; i++) {
    const updated = new Date(now.getTime() - (i % 13) * 60_000).toISOString();
    processStmt.run(
      'p-' + i, ...scopeArgs, definition, 'bench-key-' + i, states[i % states.length],
      'trace-p-' + i, updated, updated,
    );
  }
  const taskStmt = root.db.prepare(
    `INSERT INTO tasks(id, process_id, tenant_id, app_id, step_id, task_type, capability_key,
       capability_version, operation_id, attempt, state, input_json, output_json, error_json,
       execution_json, usage_json, reserved_tokens, worker_id, available_at, deadline_at,
       timeout_ms, created_at, updated_at)
     VALUES(?, ?, ?, ?, 'step', ?, ?, ?, NULL, 1, ?, '{}', NULL, NULL, NULL, NULL, 0, ?, ?, ?, 30000, ?, ?)`,
  );
  const capabilities = [
    ['crawler.fetch', 1], ['agent.analyze', 1], ['business.persist', 1],
  ];
  root.db.exec('BEGIN');
  try {
    for (let i = 0; i < TASK_COUNT; i++) {
      const [key, version] = capabilities[i % capabilities.length];
      const bucket = i % 20;
      let state = 'SUCCEEDED';
      let availableAt = new Date(now.getTime() - (i % 600) * 1000).toISOString();
      let deadlineAt = null;
      let workerId = null;
      const updatedAt = new Date(now.getTime() - (i % 13) * 60_000).toISOString();
      const createdAt = new Date(Date.parse(updatedAt) - 60_000).toISOString();
      if (bucket >= 8 && bucket <= 9) state = 'FAILED';
      else if (bucket === 10) state = 'TIMED_OUT';
      else if (bucket === 11) state = 'CANCELLED';
      else if (bucket >= 12 && bucket <= 15) {
        state = 'QUEUED';
        availableAt = new Date(now.getTime() + (bucket <= 13 ? -60_000 : 300_000)).toISOString();
      } else if (bucket >= 16) {
        state = 'LEASED';
        workerId = bucket % 2 ? 'bench-worker-1' : 'bench-worker-2';
        deadlineAt = new Date(now.getTime() + (bucket % 2 ? 30_000 : -5_000)).toISOString();
      }
      taskStmt.run(
        'task-' + i, 'p-' + (i % PROCESS_COUNT), ...scopeArgs, key, key, version, state,
        workerId, availableAt, deadlineAt, createdAt, updatedAt,
      );
    }
    root.db.exec('COMMIT');
  } catch (error) {
    root.db.exec('ROLLBACK');
    throw error;
  }
}

let businessHeaders = {};
async function measureBusiness(base, iterations) {
  const latencies = [];
  let errors = 0;
  for (let i = 0; i < iterations; i++) {
    const route = i % 2 === 0 ? '/api/service-nodes' : '/api/workflows';
    const started = performance.now();
    const response = await fetch(base + route, { headers: businessHeaders });
    const elapsed = performance.now() - started;
    if (!response.ok) errors += 1;
    await response.text();
    latencies.push(elapsed);
  }
  return { ...summarize(latencies), errors };
}

const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  taskCount: TASK_COUNT,
  processCount: PROCESS_COUNT,
};
let root;
let handle;
try {
  // 控制台只读压测关闭 A02 默认 5000ms 后台超时清扫器，避免过期合成任务在采样期间写入业务库。
  root = await buildRootApp({ modules, dbPath, serveStatic: false, sweepIntervalMs: false });
  businessHeaders = root.auth.authHeaders({
    sub: 'bench-user',
    tenantId: scope.tenantId,
    appId: scope.appId,
    roles: ['user'],
  });
  root.assets.rootDir = dir;
  const insertStarted = performance.now();
  insertSynthetic(root, new Date());
  report.insertMs = Number((performance.now() - insertStarted).toFixed(1));
  const main = await root.app.listen({ host: '127.0.0.1', port: 0 });
  const businessBase = main;
  const totalChangesBefore = Number(root.db.prepare('SELECT total_changes() AS n').get().n);

  // Warm up business paths while the console is off.
  await measureBusiness(businessBase, 6);
  report.baselineConsoleOff = await measureBusiness(businessBase, 40);

  const consolePort = await freePort();
  handle = await startConsole(root, {
    ...process.env,
    AINS_CONSOLE_ENABLED: 'true',
    AINS_CONSOLE_TOKEN: token,
    AINS_CONSOLE_PORT: String(consolePort),
    DEMO_TENANT_ID: scope.tenantId,
    DEMO_APP_ID: scope.appId,
  });
  assert.ok(handle);
  report.collectorBefore = handle.stats();
  report.collectorConfig = {
    sampleIntervalMs: 5_000,
    staleAfterMs: 15_000,
    sampleBudgetMs: 1_000,
    rateLimitCapacity: 120,
    rateLimitRefillPerSecond: 60,
  };
  const consoleHeaders = { authorization: 'Bearer ' + token };
  const tabState = {
    requests: 0,
    errors: 0,
    rateLimited: 0,
    bytes: 0,
    byRoute: { snapshot: 0, metrics: 0, tasks: 0 },
    samples: new Map(),
  };
  let stopTabs = false;
  const tabs = Array.from({ length: 4 }, (_, index) => (async () => {
    let iteration = 0;
    while (!stopTabs) {
      let route = 'snapshot';
      if (index === 0) route = ['snapshot', 'metrics?window=15m', 'tasks?limit=50'][iteration % 3];
      const started = performance.now();
      const response = await fetch(handle.address + 'api/v1/' + route, { headers: consoleHeaders });
      const text = await response.text();
      const elapsed = performance.now() - started;
      tabState.requests += 1;
      tabState.bytes += Buffer.byteLength(text);
      if (route.startsWith('snapshot')) tabState.byRoute.snapshot += 1;
      else if (route.startsWith('metrics')) tabState.byRoute.metrics += 1;
      else tabState.byRoute.tasks += 1;
      if (response.status === 429) tabState.rateLimited += 1;
      else if (!response.ok) tabState.errors += 1;
      if (response.ok && route.startsWith('snapshot')) {
        try {
          const body = JSON.parse(text);
          if (body.sampling) {
            tabState.samples.set(body.sampling.sampledAt, {
              durationMs: body.sampling.durationMs,
              bytes: body.sampling.bytes,
              slow: body.sampling.slow,
              requestMs: Number(elapsed.toFixed(3)),
            });
          }
        } catch { /* ignore malformed during load */ }
      }
      iteration += 1;
      await sleep(140 + index * 17);
    }
  })());

  await sleep(1_000);
  const onStarted = performance.now();
  report.withConsoleOn = await measureBusiness(businessBase, 40);
  report.consolePhaseDurationMs = Number((performance.now() - onStarted).toFixed(1));
  await sleep(350);
  stopTabs = true;
  await Promise.all(tabs);
  report.withConsoleOn.tabs = {
    requests: tabState.requests,
    errors: tabState.errors,
    rateLimited: tabState.rateLimited,
    responseBytes: tabState.bytes,
    byRoute: tabState.byRoute,
    distinctSamplesObserved: tabState.samples.size,
    sampleDurationsMs: Array.from(tabState.samples.values()).map(item => Number(item.durationMs.toFixed(3))),
    sampleSizesBytes: Array.from(tabState.samples.values()).map(item => item.bytes),
    maxSnapshotSlow: Array.from(tabState.samples.values()).some(item => item.slow),
  };
  report.collectorDuring = handle.stats();
  const sampleResponse = await fetch(handle.address + 'api/v1/snapshot', { headers: consoleHeaders });
  assert.equal(sampleResponse.status, 200);
  const sampleBody = await sampleResponse.json();
  report.snapshotResponse = {
    bytes: Buffer.byteLength(JSON.stringify(sampleBody)),
    sampling: sampleBody.sampling,
  };
  const totalChangesAfter = Number(root.db.prepare('SELECT total_changes() AS n').get().n);
  report.businessWritesDuringConsole = totalChangesAfter - totalChangesBefore;

  await handle.close();
  const statsAtClose = handle.stats();
  const samplesAtClose = statsAtClose.samples;
  await sleep(1_000);
  const statsAfterWait = handle.stats();
  let consoleReachable = true;
  try {
    await fetch(handle.address + 'api/v1/snapshot', { headers: consoleHeaders });
  } catch {
    consoleReachable = false;
  }
  report.afterClose = {
    closed: statsAtClose.closed,
    samplesAtClose,
    samplesAfterWait: statsAfterWait.samples,
    consoleReachable,
    residue: statsAfterWait.samples !== samplesAtClose || consoleReachable,
  };
  report.baselineAfterOff = await measureBusiness(businessBase, 20);

  assert.equal(tabState.errors, 0, 'no console read errors');
  assert.equal(report.businessWritesDuringConsole, 0, 'console never writes to the business database');
  assert.ok(report.collectorDuring.samples >= 2, 'background sampling ran during measurement');
  assert.ok(report.collectorDuring.slowSamples >= 0);
  assert.ok(report.snapshotResponse.sampling.bytes > 0);
  assert.ok(report.snapshotResponse.sampling.durationMs >= 0);
  assert.equal(report.afterClose.residue, false, 'closing console leaves no timer or listener');

  const reportDir = path.join(process.cwd(), 'artifacts', 'console');
  fs.mkdirSync(reportDir, { recursive: true });
  const reportFile = path.join(reportDir, 'load-report.json');
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
  console.log('CONSOLE_LOAD_PASS ' + JSON.stringify({
    tasks: TASK_COUNT,
    offP50: report.baselineConsoleOff.p50Ms,
    offP95: report.baselineConsoleOff.p95Ms,
    onP50: report.withConsoleOn.p50Ms,
    onP95: report.withConsoleOn.p95Ms,
    afterP50: report.baselineAfterOff.p50Ms,
    afterP95: report.baselineAfterOff.p95Ms,
    samples: report.collectorDuring.samples,
    sampleDurationMs: report.snapshotResponse.sampling.durationMs,
    snapshotBytes: report.snapshotResponse.sampling.bytes,
    consoleRequests: tabState.requests,
    consoleErrors: tabState.errors,
    report: path.relative(process.cwd(), reportFile),
  }));
} catch (error) {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
} finally {
  if (handle) await handle.close().catch(() => undefined);
  if (root) await root.app.close().catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
}
