import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../core/errors.js';
import type { TenantContext } from '../core/context.js';

export type AuthRole = 'user' | 'operator' | 'worker';

export interface AuthTokenClaims {
  sub: string;
  tenantId: string;
  appId: string;
  roles: AuthRole[];
  principalId?: string;
  releases?: string[];
  storageScope?: string;
  iat: number;
  exp?: number;
}

export interface AuthenticatedContext extends TenantContext {
  roles: readonly AuthRole[];
  principalId?: string;
  releases?: readonly string[];
  storageScope?: string;
}

export interface AuthTokenService {
  readonly secret: string;
  issue(input: Omit<AuthTokenClaims, 'iat'> & { iat?: number }): string;
  verify(token: string): AuthenticatedContext;
  authHeaders(input: Omit<AuthTokenClaims, 'iat'> & { iat?: number }): Record<string, string>;
}

export interface CreateAuthTokenServiceOptions {
  secret: string;
  now?: () => Date | number;
}

const TOKEN_PREFIX = 'ains1';
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const VALID_ROLES = new Set<AuthRole>(['user', 'operator', 'worker']);
const authServices = new WeakMap<FastifyInstance, AuthTokenService>();

function invalidToken(): never {
  throw new HttpError(401, 'AUTH_INVALID_TOKEN', 'Invalid authentication token');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) invalidToken();
  return value;
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return requireNonEmptyString(value);
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) invalidToken();
  return value.map((item) => requireNonEmptyString(item));
}

function validRoles(value: unknown): AuthRole[] {
  if (!Array.isArray(value)) invalidToken();
  const roles: AuthRole[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !VALID_ROLES.has(item as AuthRole)) invalidToken();
    roles.push(item as AuthRole);
  }
  return roles;
}

function expired(exp: number, now: Date): boolean {
  const nowMs = now.getTime();
  // Accept both standard JWT seconds and millisecond timestamps for robustness.
  const expMs = exp > 1e11 ? exp : exp * 1000;
  return nowMs >= expMs;
}

function parseClaims(payload: Buffer): AuthTokenClaims {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString('utf8'));
  } catch {
    invalidToken();
  }
  if (!isRecord(parsed)) invalidToken();
  const sub = requireNonEmptyString(parsed.sub);
  const tenantId = requireNonEmptyString(parsed.tenantId);
  const appId = requireNonEmptyString(parsed.appId);
  const roles = validRoles(parsed.roles);
  const iat = parsed.iat;
  if (typeof iat !== 'number' || !Number.isFinite(iat)) invalidToken();
  const exp = parsed.exp;
  if (exp !== undefined && (typeof exp !== 'number' || !Number.isFinite(exp))) invalidToken();
  const principalId = optionalNonEmptyString(parsed.principalId);
  const releases = optionalStringArray(parsed.releases);
  const storageScope = optionalNonEmptyString(parsed.storageScope);
  return {
    sub,
    tenantId,
    appId,
    roles,
    ...(principalId !== undefined ? { principalId } : {}),
    ...(releases !== undefined ? { releases } : {}),
    ...(storageScope !== undefined ? { storageScope } : {}),
    iat,
    ...(exp !== undefined ? { exp } : {}),
  };
}

export function createAuthTokenService(
  options: CreateAuthTokenServiceOptions,
): AuthTokenService {
  const secret = typeof options.secret === 'string' ? options.secret : '';
  if (!secret.trim()) {
    throw new Error('AINS auth secret must be a non-empty string');
  }
  const now = options.now ?? (() => new Date());
  const nowDate = (): Date => {
    const value = now();
    return value instanceof Date ? value : new Date(value);
  };
  const sign = (signingInput: string): string =>
    createHmac('sha256', secret).update(signingInput).digest('base64url');

  const issue: AuthTokenService['issue'] = (input) => {
    const claims: AuthTokenClaims = {
      sub: input.sub,
      tenantId: input.tenantId,
      appId: input.appId,
      roles: [...input.roles],
      ...(input.principalId !== undefined ? { principalId: input.principalId } : {}),
      ...(input.releases !== undefined ? { releases: [...input.releases] } : {}),
      ...(input.storageScope !== undefined ? { storageScope: input.storageScope } : {}),
      iat: input.iat ?? Math.floor(nowDate().getTime() / 1000),
      ...(input.exp !== undefined ? { exp: input.exp } : {}),
    };
    const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    const signingInput = `${TOKEN_PREFIX}.${payload}`;
    return `${signingInput}.${sign(signingInput)}`;
  };

  const verify: AuthTokenService['verify'] = (token) => {
    if (typeof token !== 'string' || token.length === 0) invalidToken();
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) invalidToken();
    const [, payloadPart, signaturePart] = parts;
    if (!BASE64URL.test(payloadPart) || !BASE64URL.test(signaturePart)) invalidToken();
    const expected = Buffer.from(sign(`${TOKEN_PREFIX}.${payloadPart}`), 'base64url');
    const provided = Buffer.from(signaturePart, 'base64url');
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      invalidToken();
    }
    const claims = parseClaims(Buffer.from(payloadPart, 'base64url'));
    if (claims.exp !== undefined && expired(claims.exp, nowDate())) invalidToken();
    return {
      tenantId: claims.tenantId,
      appId: claims.appId,
      userId: claims.sub,
      roles: [...claims.roles],
      ...(claims.principalId !== undefined ? { principalId: claims.principalId } : {}),
      ...(claims.releases !== undefined ? { releases: [...claims.releases] } : {}),
      ...(claims.storageScope !== undefined ? { storageScope: claims.storageScope } : {}),
    };
  };

  return {
    secret,
    issue,
    verify,
    authHeaders(input) {
      return { authorization: `Bearer ${issue(input)}` };
    },
  };
}

export function resolveAuthSecret(explicit?: string): string {
  const explicitValue = typeof explicit === 'string' ? explicit.trim() : '';
  if (explicitValue) return explicitValue;
  const envValue = (process.env.AINS_AUTH_SECRET ?? '').trim();
  if (envValue) return envValue;
  return randomBytes(32).toString('hex');
}

export function installAuthContext(app: FastifyInstance, auth: AuthTokenService): void {
  authServices.set(app, auth);
}

export function getAuthTokenService(app: FastifyInstance): AuthTokenService | undefined {
  return authServices.get(app);
}
