import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { HttpError } from '../../runtime/core/errors.js';
import type { ConsoleQueries, MetricsQuery, TaskQuery } from '../contracts/snapshot.js';
import { createCollector, type CollectorOptions } from './collector.js';
import { collectObservations } from './adapters.js';
import {
  loadConsoleIdentities,
  resolveConsolePrincipal,
  scopeEquals,
} from './identity.js';
import type {
  ConsoleActionDescriptor,
  ConsoleCommandProvider,
  ConsolePrincipal,
  ConsoleSessionView,
  ConsoleScope,
} from '../contracts/commands.js';
import type {
  DeploymentAdapter,
  DevCommandPreview,
  DevCommandResult,
  EngineeringCheckResult,
  ObservationSource,
} from '../contracts/adapters.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isProductionEnvironment(env: NodeJS.ProcessEnv, ...environments: unknown[]): boolean {
  const names: unknown[] = [env.NODE_ENV, env.AINS_ENVIRONMENT];
  const push = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) push(item);
    } else {
      names.push(value);
    }
  };
  for (const value of environments) push(value);
  return names.some(
    (value) => typeof value === 'string' && value.trim().toLowerCase() === 'production',
  );
}

export interface ConsoleDevTools {
  enabled: boolean;
  sourceWrite: boolean;
  planCreateModule(moduleId: string): string[];
  createModule(moduleId: string, title?: string): { created: boolean; files: string[]; message: string };
}

function settings(root: string, env: NodeJS.ProcessEnv) {
  if (env.AINS_CONSOLE_ENABLED === 'false') return;
  const file = path.join(root, 'ains.config.json');
  const cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).console ?? {} : {};
  const enabled = env.AINS_CONSOLE_ENABLED;
  if (enabled === undefined && (cfg.enabled === undefined || cfg.enabled === false)) return;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg) ||
      Object.keys(cfg).some(key => !['enabled', 'port', 'path', 'mode'].includes(key)) ||
      (cfg.port !== undefined && typeof cfg.port !== 'number') ||
      (cfg.mode !== undefined && typeof cfg.mode !== 'string') ||
      (cfg.path !== undefined && typeof cfg.path !== 'string')) throw new Error('invalid settings');
  const port = env.AINS_CONSOLE_PORT ?? cfg.port ?? 9090;
  const prefix = env.AINS_CONSOLE_PATH ?? cfg.path ?? '/_ains';
  const mode = env.AINS_CONSOLE_MODE ?? cfg.mode ?? 'readonly';
  const token = env.AINS_CONSOLE_TOKEN;
  if ((enabled === undefined ? cfg.enabled !== true : enabled !== 'true') ||
    !['readonly', 'management'].includes(mode) || typeof prefix !== 'string' || !/^\/[a-zA-Z0-9_-]{1,64}$/.test(prefix) ||
    !['number', 'string'].includes(typeof port) || !/^[1-9]\d{0,4}$/.test(String(port)) || Number(port) > 65535 ||
    (token !== undefined && !/^[A-Za-z0-9_-]{32,256}$/.test(token))) throw new Error('invalid settings');
  return { port: Number(port), prefix, token, mode: mode as 'readonly' | 'management' };
}

export interface ConsoleServerOptions extends CollectorOptions {
  rateLimit?: { capacity: number; refillPerSecond: number };
  storage?: 'readonly' | 'shared-memory' | 'unknown';
  onClose?: () => void;
  scope?: ConsoleScope;
  commands?: ConsoleCommandProvider;
  observations?: ObservationSource[];
  deployments?: DeploymentAdapter[];
  engineeringChecks?: () => EngineeringCheckResult[] | Promise<EngineeringCheckResult[]>;
  devTools?: ConsoleDevTools;
  environment?: string;
  rootEnvironment?: unknown;
}

interface DevPreviewState {
  previewId: string;
  actor: string;
  moduleId: string;
  title?: string;
  files: string[];
  expiresAt: string;
  allowed: boolean;
  reason: string | null;
  result?: DevCommandResult;
}

function createRateLimiter(options: {
  capacity: number;
  refillPerSecond: number;
  now: () => Date;
}) {
  const capacity = Math.max(1, options.capacity);
  const refillPerSecond = Math.max(0, options.refillPerSecond);
  let tokens = capacity;
  let last = options.now().getTime();
  let limited = 0;
  return {
    take(): boolean {
      const current = options.now().getTime();
      const elapsed = Math.max(0, current - last) / 1000;
      if (elapsed > 0) {
        tokens = Math.min(capacity, tokens + elapsed * refillPerSecond);
        last = current;
      }
      if (tokens < 1) {
        limited += 1;
        return false;
      }
      tokens -= 1;
      return true;
    },
    limited: () => limited,
  };
}

export async function listenConsole(
  root: string,
  env: NodeJS.ProcessEnv,
  queries: ConsoleQueries,
  options: ConsoleServerOptions = {},
) {
  let config;
  try {
    config = settings(root, env);
  } catch {
    console.warn('AINS Console 未启动，配置无效');
    return;
  }
  if (!config) return;
  const { port, prefix, mode } = config;
  const scope: ConsoleScope = options.scope ?? {
    tenantId: env.DEMO_TENANT_ID ?? 'demo-tenant',
    appId: env.DEMO_APP_ID ?? 'demo-app',
  };
  const token = config.token ?? randomBytes(32).toString('base64url');
  let identities: ReturnType<typeof loadConsoleIdentities> = [];
  if (mode === 'management') {
    if (!options.commands || !env.AINS_CONSOLE_IDENTITIES_FILE) {
      console.warn('AINS Console 未启动，管理模式需要可信身份与命令服务');
      return;
    }
    try {
      identities = loadConsoleIdentities(env.AINS_CONSOLE_IDENTITIES_FILE, token, scope);
    } catch {
      console.warn('AINS Console 未启动，可信身份配置无效');
      return;
    }
  }
  const devSourceWriteAllowed =
    mode === 'management' &&
    options.devTools?.enabled === true &&
    options.devTools.sourceWrite === true &&
    env.AINS_CONSOLE_SOURCE_WRITE === 'true' &&
    !isProductionEnvironment(env, options.rootEnvironment, options.environment);
  const devPreviews = new Map<string, DevPreviewState>();
  const host = '127.0.0.1';
  const authority = host + ':' + port;
  const origin = new URL('http://' + authority).origin;
  const address = origin + prefix + '/';
  const app = Fastify({ logger: false, exposeHeadRoutes: false, forceCloseConnections: true });
  const clock = options.now ?? (() => new Date());
  const collector = createCollector(queries, options);
  const limiter = createRateLimiter({
    capacity: options.rateLimit?.capacity ?? 120,
    refillPerSecond: options.rateLimit?.refillPerSecond ?? 60,
    now: clock,
  });
  let directory: string | undefined;
  let tokenFile: string | undefined;
  let cleaned = false;
  function cleanup() {
    collector.stop();
    options.onClose?.();
    queries.close?.();
    if (cleaned) return;
    cleaned = true;
    if (!directory) return;
    try {
      fs.rmSync(directory, { recursive: true, force: true });
      directory = undefined;
    } catch {
      console.warn('AINS Console 临时凭据清理失败');
    }
  }
  try {
    app.addHook('onClose', async () => cleanup());
    app.addHook('onRequest', async (request, reply) => {
      reply.headers({
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      const { host, origin: source } = request.headers;
      if ((host !== authority && !(port === 80 && host === '127.0.0.1')) || (source !== undefined && source !== origin)) {
        return reply.code(403).send({ code: 'ORIGIN_DENIED' });
      }
    });
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ code: 'NOT_FOUND' }));
    app.setErrorHandler((_error, _req, reply) => reply.code(503).send({ code: 'UNAVAILABLE' }));
    app.get(prefix, (_req, reply) => reply.redirect(prefix + '/'));
    for (const [name, type] of [
      ['index.html', 'text/html'], ['console.css', 'text/css'], ['console.js', 'text/javascript'],
    ]) {
      const bytes = fs.readFileSync(new URL('../frontend/' + name, import.meta.url));
      app.get(prefix + '/' + (name === 'index.html' ? '' : name),
        (_req, reply) => reply.type(type + '; charset=utf-8').send(bytes));
    }
    app.register(async api => {
      api.addHook('onRequest', async (request, reply) => {
        if (!limiter.take()) {
          reply.header('retry-after', '1');
          return reply.code(429).send({ code: 'RATE_LIMITED' });
        }
        const principal = resolveConsolePrincipal({
          viewToken: token,
          identities,
          hostScope: scope,
          authorization: request.headers.authorization,
        });
        if (!principal) {
          return reply.code(401).send({ code: 'AUTH_REQUIRED' });
        }
        if (!scopeEquals(principal.scope, scope)) {
          return reply.code(403).send({ code: 'SCOPE_FORBIDDEN' });
        }
        (request as unknown as { consolePrincipal: ConsolePrincipal }).consolePrincipal = principal;
      });
      api.get('/snapshot', async (_request, reply) => {
        const result = collector.snapshot();
        if (result.status !== 'ok') return reply.code(503).send({ code: 'UNAVAILABLE' });
        return result.data;
      });
      api.get<{ Params: { id: string } }>('/processes/:id', async (req, reply) =>
        queries.process(req.params.id) ?? reply.code(404).send({ code: 'NOT_FOUND' }));
      api.get('/tasks', async (request, reply) => {
        const query = request.query as Record<string, unknown>;
        const allowed = ['state', 'capability', 'workerId', 'limit', 'cursor'];
        if (Object.keys(query).some(key => !allowed.includes(key)) ||
            Object.values(query).some(value => typeof value !== 'string')) {
          return reply.code(400).send({ code: 'INVALID_QUERY' });
        }
        const result = queries.tasks(query as TaskQuery);
        if (!result.ok) return reply.code(400).send({ code: result.code });
        return result.page;
      });
      api.get('/metrics', async (request, reply) => {
        const query = request.query as Record<string, unknown>;
        if (Object.keys(query).some(key => key !== 'window') ||
            Object.values(query).some(value => typeof value !== 'string')) {
          return reply.code(400).send({ code: 'INVALID_QUERY' });
        }
        const result = collector.metrics((query as MetricsQuery).window ?? '15m');
        if (!result.ok) {
          if (result.code === 'INVALID_QUERY') return reply.code(400).send({ code: result.code });
          return reply.code(503).send({ code: 'UNAVAILABLE' });
        }
        return result.data;
      });

      api.get('/session', async (request) => {
        const principal = (request as unknown as { consolePrincipal: ConsolePrincipal }).consolePrincipal;
        const actions = mode === 'management' && options.commands ? options.commands.actions() : [];
        const canManage =
          mode === 'management' &&
          (actions.some((action) => principal.permissions.includes(action.permission)) ||
            principal.permissions.includes('dev.command'));
        const canViewManagement =
          mode === 'management' &&
          (canManage ||
            principal.permissions.includes('command.read') ||
            principal.permissions.includes('audit.read'));
        const session: ConsoleSessionView = {
          mode,
          scope,
          principal: {
            id: principal.id,
            roles: principal.roles,
            permissions: principal.permissions,
            scope: principal.scope,
          },
          canManage,
          canViewManagement,
          actions,
        };
        return session;
      });
      api.get('/observations', async () =>
        collectObservations(options.observations ?? [], { scope, now: clock }));
      api.get('/deployments', async () => ({
        observedAt: clock().toISOString(),
        items: (options.deployments ?? []).flatMap((adapter) =>
          adapter.listTargets(scope).map((target) => ({
            adapterId: adapter.adapterId,
            ...target,
          })),
        ),
      }));
      api.get('/engineering/checks', async (_request, reply) => {
        if (!options.engineeringChecks) {
          return { checkedAt: clock().toISOString(), connected: false, items: [] };
        }
        try {
          const items = await options.engineeringChecks();
          return { checkedAt: clock().toISOString(), connected: true, items };
        } catch {
          return reply.code(503).send({ code: 'UNAVAILABLE' });
        }
      });
      if (mode === 'management' && options.commands) {
        const commands = options.commands;
        const fail = (reply: any, error: unknown) => {
          if (error instanceof HttpError) {
            return reply.code(error.status).send({
              code: error.code,
              ...(error.details !== undefined ? { details: error.details } : {}),
            });
          }
          return reply.code(503).send({ code: 'UNAVAILABLE' });
        };
        api.post('/commands/preview', async (request, reply) => {
          const principal = (request as unknown as { consolePrincipal: ConsolePrincipal }).consolePrincipal;
          const body = request.body;
          if (
            !isRecord(body) ||
            Object.keys(body).some((key) => !['action', 'targetType', 'targetId', 'reason', 'params'].includes(key)) ||
            typeof body.action !== 'string' ||
            typeof body.targetType !== 'string' ||
            typeof body.targetId !== 'string' ||
            (body.reason !== undefined && typeof body.reason !== 'string') ||
            (body.params !== undefined && !isRecord(body.params))
          ) {
            return reply.code(400).send({ code: 'INVALID_COMMAND' });
          }
          try {
            return await Promise.resolve(
              commands.preview(body as unknown as Parameters<typeof commands.preview>[0], principal),
            );
          } catch (error) {
            return fail(reply, error);
          }
        });
        api.post('/commands', async (request, reply) => {
          const principal = (request as unknown as { consolePrincipal: ConsolePrincipal }).consolePrincipal;
          const body = request.body;
          if (
            !isRecord(body) ||
            Object.keys(body).some((key) => !['previewId', 'idempotencyKey', 'reason'].includes(key)) ||
            typeof body.previewId !== 'string' ||
            body.previewId.length === 0 ||
            typeof body.idempotencyKey !== 'string' ||
            body.idempotencyKey.length === 0 ||
            body.idempotencyKey.length > 200 ||
            (body.reason !== undefined && typeof body.reason !== 'string')
          ) {
            return reply.code(400).send({ code: 'INVALID_COMMAND' });
          }
          try {
            return await Promise.resolve(
              commands.submit(
                {
                  previewId: body.previewId,
                  idempotencyKey: body.idempotencyKey,
                  ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
                },
                principal,
              ),
            );
          } catch (error) {
            return fail(reply, error);
          }
        });
        api.get('/commands', async (request, reply) => {
          const principal = (request as unknown as { consolePrincipal: ConsolePrincipal }).consolePrincipal;
          const query = request.query as Record<string, unknown>;
          if (
            Object.keys(query).some((key) => key !== 'limit') ||
            Object.values(query).some((value) => typeof value !== 'string')
          ) {
            return reply.code(400).send({ code: 'INVALID_QUERY' });
          }
          const rawLimit = query.limit === undefined ? 50 : Number(query.limit);
          if (!Number.isInteger(rawLimit) || rawLimit < 1) {
            return reply.code(400).send({ code: 'INVALID_QUERY' });
          }
          try {
            return { items: commands.commands(principal, rawLimit) };
          } catch (error) {
            return fail(reply, error);
          }
        });
        api.get<{ Params: { id: string } }>('/commands/:id', async (request, reply) => {
          const principal = (request as unknown as { consolePrincipal: ConsolePrincipal }).consolePrincipal;
          try {
            const command = commands.command(request.params.id, principal);
            if (!command) return reply.code(404).send({ code: 'NOT_FOUND' });
            return command;
          } catch (error) {
            return fail(reply, error);
          }
        });
        api.get('/audit', async (request, reply) => {
          const principal = (request as unknown as { consolePrincipal: ConsolePrincipal }).consolePrincipal;
          const query = request.query as Record<string, unknown>;
          const allowed = ['targetType', 'targetId', 'type', 'actor', 'limit'];
          if (
            Object.keys(query).some((key) => !allowed.includes(key)) ||
            Object.values(query).some((value) => typeof value !== 'string')
          ) {
            return reply.code(400).send({ code: 'INVALID_QUERY' });
          }
          const limit = query.limit === undefined ? undefined : Number(query.limit);
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
            return reply.code(400).send({ code: 'INVALID_QUERY' });
          }
          try {
            return {
              items: commands.audit(principal, {
                targetType: query.targetType as string | undefined,
                targetId: query.targetId as string | undefined,
                type: query.type as string | undefined,
                actor: query.actor as string | undefined,
                limit,
              }),
            };
          } catch (error) {
            return fail(reply, error);
          }
        });
      }
      const devTools = options.devTools;
      if (devTools?.enabled) {
        const activeDevTools = devTools;
        api.post('/dev/commands/preview', async (request, reply) => {
          const principal = (request as unknown as { consolePrincipal: ConsolePrincipal }).consolePrincipal;
          if (!principal.permissions.includes('dev.command')) {
            return reply.code(403).send({ code: 'FORBIDDEN' });
          }
          const body = request.body;
          if (
            !isRecord(body) ||
            Object.keys(body).some((key) => !['kind', 'moduleId', 'title'].includes(key)) ||
            body.kind !== 'create_module' ||
            typeof body.moduleId !== 'string' ||
            !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(body.moduleId) ||
            body.moduleId.length > 48 ||
            body.moduleId === 'foundation' ||
            (body.title !== undefined &&
              (typeof body.title !== 'string' || body.title.length > 64 || /[\r\n<>]/.test(body.title)))
          ) {
            return reply.code(400).send({ code: 'INVALID_DEV_COMMAND' });
          }
          let files: string[];
          try {
            files = activeDevTools.planCreateModule(body.moduleId);
          } catch {
            return reply.code(400).send({ code: 'MODULE_PREVIEW_FAILED' });
          }
          const previewId = randomUUID();
          const now = clock();
          const preview: DevPreviewState = {
            previewId,
            actor: principal.id,
            moduleId: body.moduleId,
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            files,
            expiresAt: new Date(now.getTime() + 300_000).toISOString(),
            allowed: devSourceWriteAllowed,
            reason: devSourceWriteAllowed ? null : 'SOURCE_WRITE_DISABLED',
          };
          devPreviews.set(previewId, preview);
          if (devPreviews.size > 200) {
            const oldest = devPreviews.keys().next().value;
            if (oldest) devPreviews.delete(oldest);
          }
          const response: DevCommandPreview = {
            previewId,
            kind: 'create_module',
            moduleId: preview.moduleId,
            files,
            writes: preview.allowed,
            allowed: preview.allowed,
            reason: preview.reason,
            expiresAt: preview.expiresAt,
          };
          return response;
        });
        api.post('/dev/commands', async (request, reply) => {
          const principal = (request as unknown as { consolePrincipal: ConsolePrincipal }).consolePrincipal;
          if (!principal.permissions.includes('dev.command')) {
            return reply.code(403).send({ code: 'FORBIDDEN' });
          }
          const body = request.body;
          if (
            !isRecord(body) ||
            Object.keys(body).some((key) => key !== 'previewId') ||
            typeof body.previewId !== 'string' ||
            body.previewId.length === 0
          ) {
            return reply.code(400).send({ code: 'INVALID_DEV_COMMAND' });
          }
          const preview = devPreviews.get(body.previewId);
          if (!preview || preview.actor !== principal.id) {
            return reply.code(404).send({ code: 'NOT_FOUND' });
          }
          if (preview.result) return preview.result;
          if (preview.expiresAt <= clock().toISOString()) {
            return reply.code(409).send({ code: 'PREVIEW_STALE' });
          }
          if (!preview.allowed || !devSourceWriteAllowed) {
            return reply.code(403).send({ code: preview.reason ?? 'SOURCE_WRITE_DISABLED' });
          }
          let result: DevCommandResult;
          try {
            const created = activeDevTools.createModule(preview.moduleId, preview.title);
            result = {
              commandId: randomUUID(),
              status: created.created ? 'SUCCEEDED' : 'FAILED',
              created: created.created,
              message: created.message,
              files: created.files,
            };
          } catch {
            result = {
              commandId: randomUUID(),
              status: 'FAILED',
              created: false,
              message: '创建模块失败',
              files: [],
            };
          }
          preview.result = result;
          return result;
        });
      }
    }, { prefix: prefix + '/api/v1' });
    if (!config.token) {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-'));
      tokenFile = path.join(directory, 'token');
      fs.writeFileSync(tokenFile, token + '\n', { flag: 'wx', mode: 0o600 });
    }
    await app.listen({ port, host });
    collector.start();
    console.log('AINS Console ' + address + (mode === 'management' ? ' 受控管理' : ' 只读'));
    if (tokenFile) console.log('AINS Console 令牌文件 ' + tokenFile);
    const handle = {
      app,
      address,
      tokenFile,
      stats: () => ({
        ...collector.stats(),
        rateLimited: limiter.limited(),
        storage: options.storage ?? 'unknown',
      }),
      close: async () => {
        collector.stop();
        await app.close().catch(() => {});
        cleanup();
      },
    };
    return handle;
  } catch (error) {
    cleanup();
    await app.close().catch(() => {});
    console.warn((error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? 'AINS Console 未启动，端口已占用' : 'AINS Console 启动失败');
    return;
  }
}
