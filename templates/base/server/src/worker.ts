import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PolledTask } from './types.js';

const dataDir = process.env.DEMO_DATA_DIR ?? path.resolve(process.cwd(), 'data');
const baseUrl = (process.env.PLATFORM_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
const tenantId = process.env.DEMO_TENANT_ID ?? 'demo-tenant';
const appId = process.env.DEMO_APP_ID ?? 'demo-app';
const workerId = process.env.WORKER_ID ?? `worker-${process.pid}`;

interface WorkerTaskResult {
  output?: unknown;
  error?: { code: string; message: string; retryable: boolean };
}

function headers(): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-tenant-id': tenantId,
    'x-app-id': appId,
    'x-user-id': 'worker',
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function objectPath(kind: string, processId: string, filename: string): {
  ref: string;
  file: string;
} {
  const dir = path.join(dataDir, 'object-store', kind, processId);
  fs.mkdirSync(dir, { recursive: true });
  return {
    ref: `object://demo-${kind}/${processId}/${filename}`,
    file: path.join(dir, filename),
  };
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function executeTask(task: PolledTask): WorkerTaskResult {
  const input = task.input as Record<string, any>;
  const orderId = String(input.orderId ?? '');

  if (task.taskType === 'scrape') {
    if (orderId.startsWith('retry-') && task.attempt === 1) {
      return {
        error: {
          code: 'SCRAPE_FLAKY',
          message: 'simulated transient scrape failure (first attempt only)',
          retryable: true,
        },
      };
    }
    if (!input.sourceUrl) {
      return {
        error: {
          code: 'MISSING_SOURCE_URL',
          message: 'sourceUrl is required',
          retryable: false,
        },
      };
    }
    const html = `<!doctype html><html><body><h1>Order ${orderId}</h1><p>source=${input.sourceUrl}</p></body></html>`;
    const target = objectPath('content', task.processId, 'content.html');
    fs.writeFileSync(target.file, html, 'utf8');
    return {
      output: {
        orderId,
        sourceUrl: input.sourceUrl,
        contentRef: target.ref,
        contentHash: sha256(html),
        bytes: Buffer.byteLength(html),
      },
    };
  }

  if (task.taskType === 'analyze') {
    if (orderId.startsWith('agent-fail-') && task.attempt === 1) {
      return {
        error: {
          code: 'AGENT_REJECTED',
          message: 'simulated non-retryable agent rejection',
          retryable: false,
        },
      };
    }
    if (orderId.startsWith('agent-retry-') && task.attempt === 1) {
      return {
        error: {
          code: 'AGENT_TEMPORARY',
          message: 'simulated retryable agent failure',
          retryable: true,
        },
      };
    }
    const summary = `已完成对 ${orderId} 的内容分析：来源 ${input.sourceUrl ?? 'unknown'}，内容哈希 ${String(
      input.contentHash ?? '',
    ).slice(0, 12)}…`;
    const score = 60 + (parseInt(String(input.contentHash ?? '').slice(0, 2), 16) % 40);
    const analysis = {
      orderId,
      contentRef: input.contentRef,
      summary,
      score,
      analyzedAt: new Date().toISOString(),
    };
    const target = objectPath('analysis', task.processId, 'analysis.json');
    fs.writeFileSync(target.file, JSON.stringify(analysis, null, 2), 'utf8');
    return {
      output: {
        orderId,
        contentRef: input.contentRef,
        analysisRef: target.ref,
        summary,
        score,
      },
    };
  }

  if (task.taskType === 'persist') {
    const recordId = `rec-${sha256(orderId).slice(0, 12)}`;
    const recordsDir = path.join(dataDir, 'business-records');
    fs.mkdirSync(recordsDir, { recursive: true });
    const file = path.join(recordsDir, `${safeName(orderId)}.json`);
    let persistedAt = new Date().toISOString();
    if (fs.existsSync(file)) {
      const existing = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        persistedAt?: string;
        recordId?: string;
      };
      if (existing.persistedAt) persistedAt = existing.persistedAt;
      if (existing.recordId) {
        return {
          output: {
            orderId,
            analysisRef: input.analysisRef,
            recordId: existing.recordId,
            persistedAt,
          },
        };
      }
    }
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          recordId,
          orderId,
          analysisRef: input.analysisRef,
          summary: input.summary,
          score: input.score,
          persistedAt,
        },
        null,
        2,
      ),
      'utf8',
    );
    return {
      output: {
        orderId,
        analysisRef: input.analysisRef,
        recordId,
        persistedAt,
      },
    };
  }

  return {
    error: {
      code: 'UNKNOWN_TASK_TYPE',
      message: `Unsupported task type: ${task.taskType}`,
      retryable: false,
    },
  };
}

async function pollOnce(): Promise<boolean> {
  const response = await fetch(`${baseUrl}/api/tasks/poll`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      workerId,
      taskTypes: ['scrape', 'analyze', 'persist'],
    }),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`poll failed ${response.status}: ${text.slice(0, 200)}`);
  }
  const body = (await response.json()) as { data?: { task?: PolledTask | null } };
  const task = body.data?.task;
  if (!task) return false;

  console.log(
    `[${workerId}] leased ${task.taskType} step=${task.stepId} attempt=${task.attempt} process=${task.processId}`,
  );
  const result = executeTask(task);
  const report = result.error
    ? { attempt: task.attempt, status: 'FAILED', error: result.error }
    : { attempt: task.attempt, status: 'SUCCEEDED', output: result.output };

  const reportResponse = await fetch(
    `${baseUrl}/api/tasks/${encodeURIComponent(task.id)}/report`,
    {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(report),
    },
  );
  const reportBody = (await reportResponse.json().catch(() => ({}))) as {
    status?: number;
    msg?: string;
  };
  if (!reportResponse.ok) {
    // A stale report after timeout/retry is expected and harmless.
    if (reportResponse.status === 409) {
      console.warn(`[${workerId}] stale report ignored: ${reportBody.msg}`);
      return true;
    }
    throw new Error(
      `report failed ${reportResponse.status}: ${JSON.stringify(reportBody).slice(0, 200)}`,
    );
  }
  console.log(
    `[${workerId}] reported ${task.taskType} attempt=${task.attempt} ${result.error ? 'FAILED' : 'SUCCEEDED'}`,
  );
  return true;
}

export async function runWorker(options: { once?: boolean } = {}): Promise<void> {
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`[${workerId}] polling ${baseUrl} as tenant=${tenantId} app=${appId}`);
  let connected = false;
  while (!stopping) {
    try {
      const hadTask = await pollOnce();
      if (!connected) {
        connected = true;
        console.log(`[${workerId}] platform reachable`);
      }
      if (options.once) return;
      if (!hadTask) await new Promise((resolve) => setTimeout(resolve, 180));
    } catch (error) {
      if (options.once) throw error;
      if (connected) {
        console.warn(
          `[${workerId}] poll loop error:`,
          error instanceof Error ? error.message : error,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === entry) {
  runWorker().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
