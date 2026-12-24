import { createHash, randomUUID } from 'node:crypto';
import type { TenantContext } from '../../../../../foundation/runtime/core/context.js';
import { conflict, notFound } from '../../../../../foundation/runtime/core/errors.js';
import { stableJson } from '../../../../../foundation/runtime/core/stable-json.js';
import type { ContractRegistry } from '../../../../../foundation/runtime/contracts/schema-registry.js';
import { runInTransaction, type DatabaseConnection } from '../../../../../foundation/runtime/server/database.js';
import type { DomainEventEnvelope } from '../../../../../.ains/generated/foundation/contracts/domain-event-envelope.js';
import type { OrderCreateRequest } from '../../../../../.ains/generated/modules/profile/contracts/order-create-request.js';
import type { ProfileUpdateRequest } from '../../../../../.ains/generated/modules/profile/contracts/profile-update-request.js';
import type { ProfileStateV1 } from '../../../../../.ains/generated/modules/profile/contracts/profile-state/v1.js';
import type { OrderViewV1 } from '../../../../../.ains/generated/modules/profile/contracts/order-view/v1.js';
import type { OrderCreateResponseV1 } from '../../../../../.ains/generated/modules/profile/contracts/order-create-response/v1.js';

type DeliveryStatus = 'PENDING' | 'FAILED' | 'DELIVERED';

interface ProfileRow {
  tenant_id: string;
  app_id: string;
  user_id: string;
  display_name: string;
  address: string;
  version: number;
  updated_at: string;
}

interface ProjectionRow {
  display_name: string;
  source_version: number;
  updated_at: string;
}

interface DomainEventRow {
  event_id: string;
  schema_version: number;
  type: string;
  tenant_id: string;
  app_id: string;
  trace_id: string;
  occurred_at: string;
  process_id: string | null;
  payload_json: string;
  delivery_status: DeliveryStatus;
  attempts: number;
  last_error: string | null;
  delivered_at: string | null;
}

interface OrderRow {
  order_id: string;
  shipping_address: string;
  created_at: string;
}

export type DomainEventView = ProfileStateV1['events'][number];

export type ProfileState = ProfileStateV1;

export type OrderView = OrderViewV1;




function sha256(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

export class ProfileDomainService {
  private readonly db: DatabaseConnection;
  private readonly contracts: ContractRegistry;
  private readonly now: () => Date;

  constructor(options: {
    db: DatabaseConnection;
    contracts: ContractRegistry;
    now?: () => Date;
  }) {
    this.db = options.db;
    this.contracts = options.contracts;
    this.now = options.now ?? (() => new Date());
  }


  updateProfile(
    ctx: TenantContext,
    input: ProfileUpdateRequest,
  ): { state: ProfileStateV1; idempotent: boolean } {
    this.contracts.assertValid('profile-update-request', input, 'profile update request');
    const userId = ctx.userId ?? 'demo-user';
    const at = this.now().toISOString();
    const digest = sha256({ displayName: input.displayName, address: input.address });

    const created = runInTransaction(this.db, () => {
      const command = this.db
        .prepare(
          `SELECT request_digest FROM profile_commands
           WHERE tenant_id = ? AND app_id = ? AND request_id = ?`,
        )
        .get(ctx.tenantId, ctx.appId, input.requestId) as { request_digest: string } | undefined;
      if (command) {
        if (command.request_digest !== digest) {
          throw conflict(
            'IDEMPOTENCY_KEY_REUSED',
            'requestId was already used with a different profile update',
          );
        }
        return { eventId: null as string | null, idempotent: true };
      }

      const existing = this.db
        .prepare(
          `SELECT * FROM profiles
           WHERE tenant_id = ? AND app_id = ? AND user_id = ?`,
        )
        .get(ctx.tenantId, ctx.appId, userId) as ProfileRow | undefined;
      const version = (existing?.version ?? 0) + 1;
      this.db
        .prepare(
          `INSERT INTO profiles (tenant_id, app_id, user_id, display_name, address, version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, app_id, user_id)
           DO UPDATE SET display_name = excluded.display_name, address = excluded.address,
                         version = excluded.version, updated_at = excluded.updated_at`,
        )
        .run(ctx.tenantId, ctx.appId, userId, input.displayName, input.address, version, at);
      this.db
        .prepare(
          `INSERT INTO profile_commands (tenant_id, app_id, request_id, request_digest, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(ctx.tenantId, ctx.appId, input.requestId, digest, at);

      const eventId = `evt_${randomUUID()}`;
      const traceId = `trace_${randomUUID()}`;
      const envelope: DomainEventEnvelope = {
        eventId,
        type: 'profile.updated',
        schemaVersion: 1,
        tenantId: ctx.tenantId,
        appId: ctx.appId,
        traceId,
        occurredAt: at,
        payload: {
          userId,
          displayName: input.displayName,
          address: input.address,
          profileVersion: version,
        },
      };
      this.contracts.assertValid('domain-event-envelope', envelope, 'domain event envelope');
      this.db
        .prepare(
          `INSERT INTO domain_events
            (event_id, schema_version, type, tenant_id, app_id, trace_id, occurred_at,
             process_id, payload_json, delivery_status, attempts, last_error, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, NULL, NULL)`,
        )
        .run(
          eventId,
          envelope.schemaVersion,
          envelope.type,
          envelope.tenantId,
          envelope.appId,
          envelope.traceId,
          envelope.occurredAt,
          null,
          stableJson(envelope.payload),
        );
      return { eventId, idempotent: false };
    });

    if (created.eventId) this.deliverEvent(ctx, created.eventId);
    return { state: this.getProfile(ctx), idempotent: created.idempotent };
  }

  private deliverEvent(ctx: TenantContext, eventId: string): void {
    runInTransaction(this.db, () => {
      const event = this.db
        .prepare(
          `SELECT * FROM domain_events WHERE event_id = ? AND tenant_id = ? AND app_id = ?`,
        )
        .get(eventId, ctx.tenantId, ctx.appId) as DomainEventRow | undefined;
      if (!event) throw notFound('domain event');
      if (event.delivery_status === 'DELIVERED') return;

      const payload = JSON.parse(event.payload_json) as {
        userId: string;
        displayName: string;
        profileVersion: number;
      };
      const nextAttempt = event.attempts + 1;
      const at = this.now().toISOString();
      const failOnce = event.attempts === 0 && payload.displayName.includes('index-fail');
      if (failOnce) {
        this.db
          .prepare(
            `UPDATE domain_events
             SET delivery_status = 'FAILED', attempts = ?, last_error = ?, delivered_at = NULL
             WHERE event_id = ?`,
          )
          .run(nextAttempt, 'SEARCH_INDEX_UNAVAILABLE', eventId);
        return;
      }

      this.db
        .prepare(
          `INSERT INTO profile_search_index
            (tenant_id, app_id, user_id, display_name, source_version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, app_id, user_id)
           DO UPDATE SET display_name = excluded.display_name,
                         source_version = excluded.source_version,
                         updated_at = excluded.updated_at
           WHERE excluded.source_version >= profile_search_index.source_version`,
        )
        .run(
          ctx.tenantId,
          ctx.appId,
          payload.userId,
          payload.displayName,
          payload.profileVersion,
          at,
        );
      this.db
        .prepare(
          `UPDATE domain_events
           SET delivery_status = 'DELIVERED', attempts = ?, last_error = NULL, delivered_at = ?
           WHERE event_id = ?`,
        )
        .run(nextAttempt, at, eventId);
    });
  }

  retryEvent(ctx: TenantContext, eventId: string): ProfileStateV1 {
    this.deliverEvent(ctx, eventId);
    return this.getProfile(ctx);
  }

  getProfile(ctx: TenantContext): ProfileStateV1 {
    const userId = ctx.userId ?? 'demo-user';
    const profile = this.db
      .prepare(
        `SELECT * FROM profiles WHERE tenant_id = ? AND app_id = ? AND user_id = ?`,
      )
      .get(ctx.tenantId, ctx.appId, userId) as ProfileRow | undefined;
    const projection = this.db
      .prepare(
        `SELECT display_name, source_version, updated_at FROM profile_search_index
         WHERE tenant_id = ? AND app_id = ? AND user_id = ?`,
      )
      .get(ctx.tenantId, ctx.appId, userId) as ProjectionRow | undefined;
    const events = this.db
      .prepare(
        `SELECT * FROM domain_events
         WHERE tenant_id = ? AND app_id = ? ORDER BY occurred_at DESC`,
      )
      .all(ctx.tenantId, ctx.appId) as unknown as DomainEventRow[];
    return {
      profile: profile
        ? {
            userId: profile.user_id,
            displayName: profile.display_name,
            address: profile.address,
            version: profile.version,
            updatedAt: profile.updated_at,
          }
        : null,
      projection: projection
        ? {
            displayName: projection.display_name,
            sourceVersion: projection.source_version,
            updatedAt: projection.updated_at,
          }
        : null,
      events: events
        .map((event) => ({
          eventId: event.event_id,
          type: event.type,
          schemaVersion: event.schema_version,
          traceId: event.trace_id,
          status: event.delivery_status,
          attempts: event.attempts,
          lastError: event.last_error,
          occurredAt: event.occurred_at,
          deliveredAt: event.delivered_at,
          payload: JSON.parse(event.payload_json) as Record<string, unknown>,
        }))
        .filter((event) => event.payload.userId === userId)
        .slice(0, 10),
    };
  }

  createOrder(
    ctx: TenantContext,
    input: OrderCreateRequest,
  ): OrderCreateResponseV1 {
    this.contracts.assertValid('order-create-request', input, 'order create request');
    const at = this.now().toISOString();
    return runInTransaction(this.db, () => {
      const existing = this.db
        .prepare(
          `SELECT * FROM order_snapshots
           WHERE tenant_id = ? AND app_id = ? AND order_id = ?`,
        )
        .get(ctx.tenantId, ctx.appId, input.orderId) as OrderRow | undefined;
      if (existing) {
        if (existing.shipping_address !== input.shippingAddress) {
          throw conflict(
            'ORDER_SNAPSHOT_EXISTS',
            'order already exists with a different shipping address snapshot',
          );
        }
        return {
          order: {
            orderId: existing.order_id,
            shippingAddress: existing.shipping_address,
            createdAt: existing.created_at,
          },
          idempotent: true,
        };
      }
      this.db
        .prepare(
          `INSERT INTO order_snapshots
            (tenant_id, app_id, order_id, shipping_address, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(ctx.tenantId, ctx.appId, input.orderId, input.shippingAddress, at);
      return {
        order: {
          orderId: input.orderId,
          shippingAddress: input.shippingAddress,
          createdAt: at,
        },
        idempotent: false,
      };
    });
  }

  getOrder(ctx: TenantContext, orderId: string): OrderViewV1 {
    const row = this.db
      .prepare(
        `SELECT * FROM order_snapshots
         WHERE tenant_id = ? AND app_id = ? AND order_id = ?`,
      )
      .get(ctx.tenantId, ctx.appId, orderId) as OrderRow | undefined;
    if (!row) throw notFound('order');
    return {
      orderId: row.order_id,
      shippingAddress: row.shipping_address,
      createdAt: row.created_at,
    };
  }
}

export { ProfileDomainService as DemoDomainService };
