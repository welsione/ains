import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { ContractRegistry, WorkflowRegistry, loadWorkflowDefinitions, readPageSchema } from './contracts.js';
import { openDatabase } from './db.js';
import { HttpError, badRequest } from './errors.js';
import { WorkflowRuntime } from './workflow.js';
import type {
  PolledTask,
  ProcessRecord,
  TaskReport,
  WorkflowContext,
} from './types.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const projectRoot = path.resolve(here, '../..');

export interface BuildOptions {
  dbPath?: string;
  serveStatic?: boolean;
  logger?: boolean | { level: string };
  distDir?: string;
  contracts?: ContractRegistry;
  registry?: WorkflowRegistry;
  runtime?: WorkflowRuntime;
}

export interface DemoApp {
  app: FastifyInstance;
  contracts: ContractRegistry;
  registry: WorkflowRegistry;
  runtime: WorkflowRuntime;
  db: ReturnType<typeof openDatabase>;
}

function contextFromRequest(request: FastifyRequest): WorkflowContext {
  const headers = request.headers;
  const pick = (name: string, fallback: string): string => {
    const raw = headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return (value ?? '').toString().trim() || fallback;
  };
  return {
    tenantId: pick('x-tenant-id', 'demo-tenant'),
    appId: pick('x-app-id', 'demo-app'),
    userId: pick('x-user-id', 'demo-user'),
  };
}

function ok(data: unknown, msg = 'ok') {
  return { status: 0, msg, data };
}

function processSummary(process: ProcessRecord) {
  return {
    processId: process.id,
    tenantId: process.tenantId,
    appId: process.appId,
    workflowId: process.workflowId,
    workflowVersion: process.workflowVersion,
    businessKey: process.businessKey,
    state: process.state,
    currentStep: process.currentStep,
    createdAt: process.createdAt,
    updatedAt: process.updatedAt,
    errorCode: process.error?.code ?? null,
    errorMessage: process.error?.message ?? null,
    traceId: process.traceId,
  };
}

function apis() {
  const body = (request: FastifyRequest): Record<string, unknown> =>
    (request.body ?? {}) as Record<string, unknown>;
  return { body };
}

export async function buildDemoApp(options: BuildOptions = {}): Promise<DemoApp> {
  const contracts = options.contracts ?? new ContractRegistry();
  const registry =
    options.registry ??
    new WorkflowRegistry(contracts, loadWorkflowDefinitions(contracts));
  const db = openDatabase(
    options.dbPath ?? path.join(projectRoot, 'data', 'demo.sqlite'),
  );
  const runtime = options.runtime ?? new WorkflowRuntime({ db, registry, contracts });

  const app = Fastify({ logger: options.logger ?? false });
  await app.register(cors, {
    origin: true,
    allowedHeaders: ['content-type', 'x-tenant-id', 'x-app-id', 'x-user-id'],
    methods: ['GET', 'POST', 'OPTIONS'],
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.status).send({
        status: error.status,
        code: error.code,
        msg: error.message,
        details: error.details,
      });
    }
    const statusCode = (error as { statusCode?: number }).statusCode ?? 500;
    const message = error instanceof Error ? error.message : 'internal error';
    return reply.code(statusCode).send({
      status: statusCode,
      code: 'INTERNAL_ERROR',
      msg: message,
    });
  });

  app.get('/api/health', async () => ({
    ok: true,
    service: 'platform-demo',
    now: new Date().toISOString(),
  }));

  app.get('/api/context', async (request) =>
    ok({
      context: contextFromRequest(request),
      workflows: registry.list().map((d) => ({
        id: d.id,
        version: d.version,
        title: d.title,
        steps: d.steps.map((s) => ({
          id: s.id,
          title: s.title,
          task: s.task,
          next: s.next,
        })),
      })),
    }),
  );

  app.get('/api/pages/:pageId', async (request) => {
    const { pageId } = request.params as { pageId: string };
    if (!/^[a-z0-9-]+$/.test(pageId)) {
      throw badRequest('INVALID_PAGE_ID', 'pageId must be lowercase kebab-case');
    }
    return ok(readPageSchema(pageId));
  });

  app.get('/api/processes', async (request) => {
    const ctx = contextFromRequest(request);
    const items = runtime.listProcesses(ctx).map(processSummary);
    return ok({ items, total: items.length });
  });

  app.post('/api/processes', async (request, reply) => {
    const ctx = contextFromRequest(request);
    const body = apis().body(request);
    contracts.assertValid('run-workflow-request', body, 'run workflow request');
    const input = body.input as Record<string, unknown>;
    const workflowId = (body.workflowId as string | undefined) ?? 'scrape-analyze-persist';
    const version = body.version as number | undefined;
    const businessKey =
      (body.businessKey as string | undefined) ??
      (typeof input?.orderId === 'string' ? input.orderId : undefined);
    if (!businessKey) {
      throw badRequest('BUSINESS_KEY_REQUIRED', 'businessKey or input.orderId is required');
    }
    const result = runtime.startProcess({
      workflowId,
      version,
      businessKey,
      input,
      context: ctx,
    });
    reply.code(result.idempotent ? 200 : 201);
    return ok({
      ...processSummary(result.process),
      idempotent: result.idempotent,
    });
  });

  app.get('/api/processes/:id', async (request) => {
    const ctx = contextFromRequest(request);
    const { id } = request.params as { id: string };
    const detail = runtime.getProcess(id, ctx);
    return ok({
      process: processSummary(detail.process),
      workflow: {
        id: detail.process.workflowId,
        version: detail.process.workflowVersion,
        definition: detail.process.definition,
      },
      tasks: detail.tasks.map((task) => ({
        taskId: task.id,
        stepId: task.stepId,
        taskType: task.taskType,
        attempt: task.attempt,
        state: task.state,
        workerId: task.workerId,
        availableAt: task.availableAt,
        deadlineAt: task.deadlineAt,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        input: task.input,
        output: task.output,
        error: task.error,
      })),
      events: detail.events.map((event) => ({
        id: event.id,
        type: event.type,
        payload: event.payload,
        createdAt: event.createdAt,
      })),
    });
  });

  app.post('/api/processes/:id/cancel', async (request) => {
    const ctx = contextFromRequest(request);
    const { id } = request.params as { id: string };
    const reason = (apis().body(request).reason as string | undefined) ?? 'cancelled by user';
    const process = runtime.cancelProcess(id, ctx, reason);
    return ok(processSummary(process));
  });

  app.post('/api/tasks/poll', async (request) => {
    const ctx = contextFromRequest(request);
    const body = apis().body(request);
    const workerId = body.workerId;
    if (typeof workerId !== 'string' || !workerId.trim()) {
      throw badRequest('WORKER_ID_REQUIRED', 'workerId is required');
    }
    const taskTypes = Array.isArray(body.taskTypes)
      ? body.taskTypes.filter((item): item is string => typeof item === 'string')
      : [];
    const task = runtime.pollTask({ workerId, taskTypes, context: ctx });
    return ok({ task });
  });

  app.post('/api/tasks/:taskId/report', async (request) => {
    const ctx = contextFromRequest(request);
    const { taskId } = request.params as { taskId: string };
    const report = apis().body(request) as unknown as TaskReport;
    const result = runtime.reportTask(taskId, report, ctx);
    return ok({
      duplicate: result.duplicate,
      task: {
        taskId: result.task.id,
        attempt: result.task.attempt,
        state: result.task.state,
        output: result.task.output,
        error: result.task.error,
      },
      process: processSummary(result.process),
    });
  });

  app.get('/api/debug/queue', async (request) => {
    const ctx = contextFromRequest(request);
    const rows = db
      .prepare(
        `SELECT t.id AS taskId, t.step_id AS stepId, t.task_type AS taskType,
                t.attempt, t.state, t.worker_id AS workerId, t.deadline_at AS deadlineAt
         FROM tasks t WHERE t.tenant_id = ? AND t.app_id = ?
         ORDER BY t.created_at DESC LIMIT 100`,
      )
      .all(ctx.tenantId, ctx.appId);
    return ok({ tasks: rows });
  });

  if (options.serveStatic !== false) {
    const distDir = options.distDir ?? path.join(projectRoot, 'dist');
    if (fs.existsSync(path.join(distDir, 'index.html'))) {
      await app.register(fastifyStatic, { root: distDir, prefix: '/' });
    } else {
      app.get('/', async (_request, reply) => {
        reply.type('text/html; charset=utf-8').send(
          `<!doctype html><meta charset="utf-8"><title>Demo not built</title>
           <body style="font-family:system-ui;padding:2rem">
           <h1>Demo web 尚未构建</h1>
           <p>请先在 demo 目录运行 <code>pnpm build:web</code>，或运行 <code>pnpm dev</code> 使用 Vite 开发服务器。</p>
           <p>API 已启动：<a href="/api/health">/api/health</a></p></body>`,
        );
      });
    }
  }

  app.addHook('onClose', async () => {
    db.close();
  });

  return { app, contracts, registry, runtime, db };
}

async function main(): Promise<void> {
  const { app } = await buildDemoApp({
    serveStatic: true,
    logger: { level: 'warn' },
    dbPath: process.env.DEMO_DB,
  });
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '127.0.0.1';
  await app.listen({ port, host });
  console.log(`\nPlatform demo API: http://${host}:${port}`);
  console.log(`Web demo:          http://${host}:${port}\n`);
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === entry) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
