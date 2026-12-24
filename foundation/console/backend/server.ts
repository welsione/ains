import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import type { ConsoleQueries, MetricsQuery, TaskQuery } from '../contracts/snapshot.js';
import { createCollector, type CollectorOptions } from './collector.js';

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
    mode !== 'readonly' || typeof prefix !== 'string' || !/^\/[a-zA-Z0-9_-]{1,64}$/.test(prefix) ||
    !['number', 'string'].includes(typeof port) || !/^[1-9]\d{0,4}$/.test(String(port)) || Number(port) > 65535 ||
    (token !== undefined && !/^[A-Za-z0-9_-]{32,256}$/.test(token))) throw new Error('invalid settings');
  return { port: Number(port), prefix, token };
}

export interface ConsoleServerOptions extends CollectorOptions {
  rateLimit?: { capacity: number; refillPerSecond: number };
  storage?: 'readonly' | 'shared-memory' | 'unknown';
  onClose?: () => void;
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
  const { port, prefix } = config;
  const host = '127.0.0.1';
  const authority = host + ':' + port;
  const origin = new URL('http://' + authority).origin;
  const address = origin + prefix + '/';
  const app = Fastify({ logger: false, exposeHeadRoutes: false });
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
    const token = config.token ?? randomBytes(32).toString('base64url');
    const expected = Buffer.from('Bearer ' + token);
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
        const actual = Buffer.from(request.headers.authorization ?? '');
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
          return reply.code(401).send({ code: 'AUTH_REQUIRED' });
        }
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
    }, { prefix: prefix + '/api/v1' });
    if (!config.token) {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-'));
      tokenFile = path.join(directory, 'token');
      fs.writeFileSync(tokenFile, token + '\n', { flag: 'wx', mode: 0o600 });
    }
    await app.listen({ port, host });
    collector.start();
    console.log('AINS Console ' + address + ' 只读');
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
