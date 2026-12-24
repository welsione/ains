import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CapabilityDefinition,
  ExecutionMetadata,
  PolledTask,
  TaskError,
  UsageMetadata,
} from '../../../../../foundation/runtime/contracts/protocol.js';
import type { WorkerTaskResult } from '../../../../../foundation/runtime/worker/loop.js';
import type {
  AgentAnalyzeV1Input as AgentAnalyzeInput,
  AgentAnalyzeV1Output as AgentAnalyzeOutput,
  AnalyzeCompleted,
  BusinessPersistV1Input as BusinessPersistInput,
  CrawlerFetchV1Input as CrawlerFetchInput,
  CrawlerFetchV1Output as CrawlerFetchOutput,
  PersistResult,
  ScrapeCompleted,
} from '../../../../../.ains/generated/modules/orders/contracts/index.js';
import type { PersistStore, PersistStoreError as PersistStoreErrorType } from './persist-store.js';
import { PersistStoreError } from './persist-store.js';

export interface WorkerCapabilityValidator {
  getByRef(ref: string): CapabilityDefinition;
  assertInput(contract: CapabilityDefinition, data: unknown, label?: string): void;
  assertOutput(contract: CapabilityDefinition, data: unknown, label?: string): void;
}

export interface WorkerDependencies {
  dataDir: string;
  store: PersistStore;
  capabilities: WorkerCapabilityValidator;
  now?: () => Date;
}

export type { WorkerTaskResult };

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function objectPath(
  dataDir: string,
  kind: 'content' | 'analysis',
  processId: string,
  operationId: string,
  filename: string,
): { ref: string; file: string; dir: string } {
  const dir = path.join(dataDir, 'object-store', kind, safeName(processId), safeName(operationId));
  return {
    ref: `object://demo-${kind}/${safeName(processId)}/${safeName(operationId)}/${filename}`,
    file: path.join(dir, filename),
    dir,
  };
}

function parseObjectRef(ref: string): {
  kind: 'content' | 'analysis';
  processId: string;
  operationId: string;
  filename: string;
} {
  const match = ref.match(
    /^object:\/\/demo-(content|analysis)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/,
  );
  if (!match) throw new Error(`Invalid object reference: ${ref}`);
  return {
    kind: match[1] as 'content' | 'analysis',
    processId: match[2],
    operationId: match[3],
    filename: match[4],
  };
}

function operationUriPart(task: PolledTask): string {
  return safeName(task.operationId ?? task.id);
}

function writeContent(dataDir: string, task: PolledTask, sourceUrl: string): CrawlerFetchOutput {
  const target = objectPath(dataDir, 'content', task.processId, operationUriPart(task), 'content.html');
  fs.mkdirSync(target.dir, { recursive: true });
  const escaped = sourceUrl.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return map[char] ?? char;
  });
  const html = `<!doctype html><html><body><h1>Fetched content</h1><p>source=${escaped}</p></body></html>`;
  fs.writeFileSync(target.file, html, 'utf8');
  fs.writeFileSync(path.join(target.dir, 'content.meta.json'), JSON.stringify({ sourceUrl }), 'utf8');
  return { contentRef: target.ref };
}

function readContentSource(dataDir: string, contentRef: string): string {
  const parsed = parseObjectRef(contentRef);
  if (parsed.kind !== 'content') throw new Error(`Expected content reference, got ${contentRef}`);
  const target = objectPath(dataDir, 'content', parsed.processId, parsed.operationId, 'content.meta.json');
  const metadata = JSON.parse(fs.readFileSync(target.file, 'utf8')) as { sourceUrl?: unknown };
  if (typeof metadata.sourceUrl !== 'string') {
    throw new Error(`Content metadata is missing sourceUrl for ${contentRef}`);
  }
  return metadata.sourceUrl;
}

function flagInUrl(sourceUrl: string, flag: string): boolean {
  try {
    const url = new URL(sourceUrl);
    return url.pathname.split('/').some((segment) => segment === flag);
  } catch {
    return sourceUrl.includes(`/${flag}/`);
  }
}

function legacyFilePath(dataDir: string, kind: string, processId: string, filename: string): {
  ref: string;
  file: string;
  dir: string;
} {
  const dir = path.join(dataDir, 'object-store', kind, processId);
  return {
    ref: `object://demo-${kind}/${processId}/${filename}`,
    file: path.join(dir, filename),
    dir,
  };
}

function executeLegacyTask(task: PolledTask, dataDir: string, now: () => Date): WorkerTaskResult {
  const input = task.input;
  if (task.taskType === 'scrape') {
    const legacyInput = input as { orderId?: unknown; sourceUrl?: unknown };
    const orderId = String(legacyInput.orderId ?? '');
    if (orderId.startsWith('retry-') && task.attempt === 1) {
      return {
        error: {
          code: 'SCRAPE_FLAKY',
          message: 'simulated transient scrape failure (first attempt only)',
          retryable: true,
        },
      };
    }
    if (typeof legacyInput.sourceUrl !== 'string' || !legacyInput.sourceUrl) {
      return {
        error: {
          code: 'MISSING_SOURCE_URL',
          message: 'sourceUrl is required',
          retryable: false,
        },
      };
    }
    const html = `<!doctype html><html><body><h1>Order ${orderId}</h1><p>source=${legacyInput.sourceUrl}</p></body></html>`;
    const target = legacyFilePath(dataDir, 'content', task.processId, 'content.html');
    fs.mkdirSync(target.dir, { recursive: true });
    fs.writeFileSync(target.file, html, 'utf8');
    return {
      output: {
        orderId,
        sourceUrl: legacyInput.sourceUrl,
        contentRef: target.ref,
        contentHash: sha256(html),
        bytes: Buffer.byteLength(html),
      } satisfies ScrapeCompleted,
    };
  }

  if (task.taskType === 'analyze') {
    const leg = input as Partial<ScrapeCompleted>;
    const orderId = String(leg.orderId ?? '');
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
    const summary = `已完成对 ${orderId} 的内容分析：来源 ${String(leg.sourceUrl ?? 'unknown')}，内容哈希 ${String(leg.contentHash ?? '').slice(0, 12)}…`;
    const score = 60 + (parseInt(String(leg.contentHash ?? '').slice(0, 2), 16) % 40);
    const analysis = {
      orderId,
      contentRef: leg.contentRef,
      summary,
      score,
      analyzedAt: now().toISOString(),
    };
    const target = legacyFilePath(dataDir, 'analysis', task.processId, 'analysis.json');
    fs.mkdirSync(target.dir, { recursive: true });
    fs.writeFileSync(target.file, JSON.stringify(analysis, null, 2), 'utf8');
    return {
      output: {
        orderId,
        contentRef: String(leg.contentRef ?? ''),
        analysisRef: target.ref,
        summary,
        score,
      } satisfies AnalyzeCompleted,
    };
  }

  if (task.taskType === 'persist') {
    const leg = input as Partial<AnalyzeCompleted>;
    const orderId = String(leg.orderId ?? '');
    const recordId = `rec-${sha256(orderId).slice(0, 12)}`;
    const recordsDir = path.join(dataDir, 'business-records');
    fs.mkdirSync(recordsDir, { recursive: true });
    const file = path.join(recordsDir, `${safeName(orderId)}.json`);
    let persistedAt = now().toISOString();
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
            analysisRef: String(leg.analysisRef ?? ''),
            recordId: existing.recordId,
            persistedAt,
          } satisfies PersistResult,
        };
      }
    }
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          recordId,
          orderId,
          analysisRef: leg.analysisRef,
          summary: leg.summary,
          score: leg.score,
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
        analysisRef: String(leg.analysisRef ?? ''),
        recordId,
        persistedAt,
      } satisfies PersistResult,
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

function validateCapabilityInput(deps: WorkerDependencies, task: PolledTask): void {
  const registry = deps.capabilities;
  const contract = registry.getByRef(`${task.capabilityKey}@${task.capabilityVersion ?? 1}`);
  registry.assertInput(contract, task.input, `task ${task.id}`);
}

function validateCapabilityOutput(deps: WorkerDependencies, task: PolledTask, output: unknown): void {
  const contract = deps.capabilities.getByRef(
    `${task.capabilityKey}@${task.capabilityVersion ?? 1}`,
  );
  deps.capabilities.assertOutput(contract, output, `task ${task.id}`);
}

function executeCapabilityTask(task: PolledTask, deps: WorkerDependencies): WorkerTaskResult {
  validateCapabilityInput(deps, task);
  if (!task.capabilityKey) throw new Error('Capability key is required');
  const contract = deps.capabilities.getByRef(
    `${task.capabilityKey}@${task.capabilityVersion ?? 1}`,
  );
  const execution: ExecutionMetadata = contract.runtime;
  const capability = task.capabilityKey;

  if (capability === 'crawler.fetch') {
    const input = task.input as unknown as CrawlerFetchInput;
    if (flagInUrl(input.sourceUrl, 'retry') && task.attempt === 1) {
      return {
        error: {
          code: 'SOURCE_UNAVAILABLE',
          message: 'simulated transient fetch failure (first attempt only)',
          retryable: true,
        },
        execution,
      };
    }
    if (flagInUrl(input.sourceUrl, 'invalid')) {
      return {
        error: {
          code: 'INVALID_SOURCE_URL',
          message: 'simulated permanently unavailable fetch address',
          retryable: false,
        },
        execution,
      };
    }
    const output = writeContent(deps.dataDir, task, input.sourceUrl);
    validateCapabilityOutput(deps, task, output);
    return { output, execution };
  }

  if (capability === 'agent.analyze') {
    const input = task.input as unknown as AgentAnalyzeInput;
    const sourceUrl = readContentSource(deps.dataDir, input.contentRef);
    if (flagInUrl(sourceUrl, 'agent-fail') && task.attempt === 1) {
      return {
        error: {
          code: 'ANALYSIS_REJECTED',
          message: 'simulated non-retryable analysis rejection',
          retryable: false,
        },
        execution,
        usage: { modelTokens: 12 },
      };
    }
    if (flagInUrl(sourceUrl, 'agent-retry') && task.attempt === 1) {
      return {
        error: {
          code: 'ANALYSIS_TEMPORARY',
          message: 'simulated temporary model failure (first attempt only)',
          retryable: true,
        },
        execution,
        usage: { modelTokens: 12 },
      };
    }
    const contentHash = sha256(input.contentRef);
    const summary = `已完成对 ${new URL(sourceUrl).hostname} 内容的分析`;
    const score = 60 + (parseInt(contentHash.slice(0, 2), 16) % 41);
    const analysisRef = objectPath(
      deps.dataDir,
      'analysis',
      task.processId,
      operationUriPart(task),
      'analysis.json',
    );
    fs.mkdirSync(analysisRef.dir, { recursive: true });
    fs.writeFileSync(
      analysisRef.file,
      JSON.stringify(
        {
          contentRef: input.contentRef,
          summary,
          score,
          modelVersion: execution.modelVersion ?? null,
          promptVersion: execution.promptVersion ?? null,
          analyzedAt: (deps.now ?? (() => new Date()))().toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );
    const output: AgentAnalyzeOutput = { analysisRef: analysisRef.ref, summary, score };
    validateCapabilityOutput(deps, task, output);
    return { output, execution, usage: { modelTokens: 80 } };
  }

  if (capability === 'business.persist') {
    const input = task.input as unknown as BusinessPersistInput;
    try {
      const output = deps.store.persist(task, input);
      validateCapabilityOutput(deps, task, output);
      return { output, execution };
    } catch (error) {
      const storeError = error instanceof PersistStoreError ? (error as PersistStoreErrorType) : null;
      if (storeError && storeError.code === 'OPERATION_ID_CONFLICT') {
        return {
          error: { code: 'OPERATION_ID_CONFLICT', message: storeError.message, retryable: false },
          execution,
        };
      }
      return {
        error: {
          code: 'STORAGE_UNAVAILABLE',
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        },
        execution,
      };
    }
  }

  return {
    error: {
      code: 'UNKNOWN_CAPABILITY',
      message: `Unsupported capability: ${capability}`,
      retryable: false,
    },
    execution,
  };
}

export function executeTask(task: PolledTask, deps: WorkerDependencies): WorkerTaskResult {
  if (task.capabilityKey) return executeCapabilityTask(task, deps);
  return executeLegacyTask(task, deps.dataDir, deps.now ?? (() => new Date()));
}

export function shouldDropReport(task: PolledTask, result: WorkerTaskResult): boolean {
  return (
    task.capabilityKey === 'business.persist' &&
    task.attempt === 1 &&
    typeof task.input.orderId === 'string' &&
    task.input.orderId.startsWith('report-lost-') &&
    result.output !== undefined
  );
}

export const WORKER_TASK_TYPES = [
  'scrape',
  'analyze',
  'persist',
  'crawler.fetch',
  'agent.analyze',
  'business.persist',
];

export type { TaskError, UsageMetadata };
