export type ConsoleRole = 'observer' | 'operator' | 'publisher' | 'auditor' | 'admin';

export const CONSOLE_ROLES: readonly ConsoleRole[] = [
  'observer',
  'operator',
  'publisher',
  'auditor',
  'admin',
];

export const ROLE_PERMISSIONS: Record<ConsoleRole, readonly string[]> = {
  observer: ['read'],
  operator: [
    'read',
    'command.read',
    'policy.pause',
    'policy.resume',
    'instance.drain',
    'instance.undrain',
    'process.cancel',
  ],
  publisher: ['read', 'command.read', 'capability.publish'],
  auditor: ['read', 'audit.read', 'command.read'],
  admin: [
    'read',
    'command.read',
    'audit.read',
    'policy.pause',
    'policy.resume',
    'instance.drain',
    'instance.undrain',
    'process.cancel',
    'capability.publish',
    'deployment.operate',
    'dev.command',
  ],
};

export function permissionsForRoles(roles: ConsoleRole[]): string[] {
  const permissions = new Set<string>();
  for (const role of roles) {
    for (const permission of ROLE_PERMISSIONS[role] ?? []) permissions.add(permission);
  }
  return Array.from(permissions).sort();
}

export interface ConsoleScope {
  tenantId: string;
  appId: string;
}

export interface ConsolePrincipal {
  id: string;
  roles: ConsoleRole[];
  permissions: string[];
  scope: ConsoleScope;
}

export interface ConsoleIdentityDefinition {
  id: string;
  token: string;
  roles: ConsoleRole[];
  scope: ConsoleScope;
}

export interface ConsoleSessionView {
  mode: 'readonly' | 'management';
  scope: ConsoleScope;
  principal: {
    id: string;
    roles: ConsoleRole[];
    permissions: string[];
    scope: ConsoleScope;
  };
  canManage: boolean;
  canViewManagement?: boolean;
  actions?: ConsoleActionDescriptor[];
}

export interface ConsoleActionDescriptor {
  action: string;
  targetType: string;
  label: string;
  permission: string;
}

export interface CommandPreviewInput {
  action: string;
  targetType: string;
  targetId: string;
  reason?: string;
  params?: Record<string, unknown>;
}

export interface CommandBlocker {
  code: string;
  message: string;
  details?: unknown;
}

export interface CommandPreviewResult {
  previewId: string;
  action: string;
  targetType: string;
  targetId: string;
  targetLabel?: string;
  revision: number;
  expiresAt: string;
  allowed: boolean;
  summary: Record<string, unknown>;
  blockers: CommandBlocker[];
}

export type CommandStatus =
  | 'ACCEPTED'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'PENDING_RECONCILIATION';

export interface CommandSubmitInput {
  previewId: string;
  idempotencyKey: string;
  reason?: string;
}

export interface CommandResult {
  commandId: string;
  status: CommandStatus;
  duplicate: boolean;
  action: string;
  targetType: string;
  targetId: string;
  targetLabel?: string;
  revision: number | null;
  result: unknown;
  errorCode: string | null;
  auditEventId: string | null;
}

export interface CommandTransition {
  at: string;
  status: CommandStatus;
  detail?: unknown;
}

export interface CommandView {
  commandId: string;
  action: string;
  targetType: string;
  targetId: string;
  targetLabel?: string;
  status: CommandStatus;
  idempotencyKey: string;
  actor: string;
  scope: ConsoleScope;
  reason: string | null;
  previewId: string;
  expectedRevision: number;
  result: unknown;
  errorCode: string | null;
  auditEventId: string | null;
  createdAt: string;
  updatedAt: string;
  transitions: CommandTransition[];
}

export interface ConsoleAuditEvent {
  eventId: string;
  type: string;
  actor: string;
  targetType: string | null;
  targetId: string | null;
  targetLabel?: string;
  reason: string | null;
  before: unknown;
  after: unknown;
  traceId: string;
  occurredAt: string;
}

export interface AuditQuery {
  targetType?: string;
  targetId?: string;
  type?: string;
  actor?: string;
  limit?: number;
}

export interface ConsoleCommandProvider {
  actions(): ConsoleActionDescriptor[];
  preview(
    input: CommandPreviewInput,
    actor: ConsolePrincipal,
  ): CommandPreviewResult | Promise<CommandPreviewResult>;
  submit(
    input: CommandSubmitInput,
    actor: ConsolePrincipal,
  ): CommandResult | Promise<CommandResult>;
  command(commandId: string, actor: ConsolePrincipal): CommandView | undefined;
  commands(actor: ConsolePrincipal, limit?: number): CommandView[];
  audit(actor: ConsolePrincipal, query: AuditQuery): ConsoleAuditEvent[];
}
