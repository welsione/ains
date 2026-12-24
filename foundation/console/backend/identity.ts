import fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import {
  CONSOLE_ROLES,
  permissionsForRoles,
  type ConsoleIdentityDefinition,
  type ConsolePrincipal,
  type ConsoleRole,
  type ConsoleScope,
} from '../contracts/commands.js';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

function isScope(value: unknown): value is ConsoleScope {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as ConsoleScope).tenantId === 'string' &&
    (value as ConsoleScope).tenantId.length > 0 &&
    typeof (value as ConsoleScope).appId === 'string' &&
    (value as ConsoleScope).appId.length > 0
  );
}

export function loadConsoleIdentities(
  file: string | undefined,
  viewToken: string,
  scope: ConsoleScope,
): ConsoleIdentityDefinition[] {
  if (!file) throw new Error('Console identities file is required in management mode');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('Console identities file is unreadable');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Console identities file must be an object');
  }
  const list = (raw as { identities?: unknown }).identities;
  if (!Array.isArray(list) || list.length === 0 || list.length > 100) {
    throw new Error('Console identities file must contain identities');
  }
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  const identities: ConsoleIdentityDefinition[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid console identity');
    }
    const record = item as Record<string, unknown>;
    const id = record.id;
    const token = record.token;
    const roles = record.roles;
    const identityScope = record.scope;
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      typeof token !== 'string' ||
      !TOKEN_PATTERN.test(token) ||
      !Array.isArray(roles) ||
      roles.length === 0 ||
      roles.some((role) => !CONSOLE_ROLES.includes(role as ConsoleRole)) ||
      !isScope(identityScope)
    ) {
      throw new Error('Invalid console identity');
    }
    if (seenIds.has(id) || seenTokens.has(token) || token === viewToken) {
      throw new Error('Duplicate console identity');
    }
    seenIds.add(id);
    seenTokens.add(token);
    identities.push({
      id,
      token,
      roles: Array.from(new Set(roles as ConsoleRole[])),
      scope: { tenantId: identityScope.tenantId, appId: identityScope.appId },
    });
  }
  // A management identity for another host scope is kept in configuration so
  // cross-scope requests can be rejected explicitly, but the host scope must be
  // represented by at least one identity that can operate.
  if (!identities.some((identity) => identity.scope.tenantId === scope.tenantId && identity.scope.appId === scope.appId)) {
    throw new Error('Console identities do not cover the configured scope');
  }
  return identities;
}

function tokenEqual(expected: string, provided: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(provided);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function bearerToken(headers: { authorization?: string | string[] }): string | undefined {
  const raw = headers.authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const match = value.match(/^Bearer ([A-Za-z0-9_-]{1,256})$/);
  return match?.[1];
}

export function resolveConsolePrincipal(options: {
  viewToken: string;
  identities: ConsoleIdentityDefinition[];
  hostScope: ConsoleScope;
  authorization: string | string[] | undefined;
}): ConsolePrincipal | undefined {
  const token = bearerToken({ authorization: options.authorization });
  if (!token) return undefined;
  if (tokenEqual(options.viewToken, token)) {
    const roles: ConsoleRole[] = ['observer'];
    return {
      id: 'viewer',
      roles,
      permissions: permissionsForRoles(roles),
      scope: options.hostScope,
    };
  }
  for (const identity of options.identities) {
    if (tokenEqual(identity.token, token)) {
      return {
        id: identity.id,
        roles: identity.roles,
        permissions: permissionsForRoles(identity.roles),
        scope: identity.scope,
      };
    }
  }
  return undefined;
}

export function scopeEquals(left: ConsoleScope, right: ConsoleScope): boolean {
  return left.tenantId === right.tenantId && left.appId === right.appId;
}
