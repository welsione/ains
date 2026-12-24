import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stableJson } from '../../../../../foundation/runtime/core/stable-json.js';
import type { PolledTask } from '../../../../../foundation/runtime/contracts/protocol.js';
import type {
  BusinessPersistV1Input as BusinessPersistInput,
  BusinessPersistV1Output as BusinessPersistOutput,
} from '../../../../../.ains/generated/modules/orders/contracts/index.js';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class PersistStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PersistStoreError';
    this.code = code;
  }
}

export class PersistStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(dbPath = ':memory:', now: () => Date = () => new Date()) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.now = now;
    if (dbPath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS business_records (
        tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        capability_key TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        record_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        analysis_ref TEXT NOT NULL,
        summary TEXT NOT NULL,
        score INTEGER NOT NULL,
        persisted_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, app_id, capability_key, operation_id)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  getByRecordId(
    tenantId: string,
    appId: string,
    recordId: string,
  ):
    | {
        recordId: string;
        orderId: string;
        analysisRef: string;
        summary: string;
        score: number;
        persistedAt: string;
        operationId: string;
      }
    | undefined {
    const row = this.db
      .prepare(
        `SELECT record_id, order_id, analysis_ref, summary, score, persisted_at, operation_id
         FROM business_records
         WHERE tenant_id = ? AND app_id = ? AND record_id = ?`,
      )
      .get(tenantId, appId, recordId) as
      | {
          record_id: string;
          order_id: string;
          analysis_ref: string;
          summary: string;
          score: number;
          persisted_at: string;
          operation_id: string;
        }
      | undefined;
    return row
      ? {
          recordId: row.record_id,
          orderId: row.order_id,
          analysisRef: row.analysis_ref,
          summary: row.summary,
          score: row.score,
          persistedAt: row.persisted_at,
          operationId: row.operation_id,
        }
      : undefined;
  }

  list(tenantId: string, appId: string): Array<{
    recordId: string;
    orderId: string;
    analysisRef: string;
    summary: string;
    score: number;
    persistedAt: string;
    operationId: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT record_id, order_id, analysis_ref, summary, score, persisted_at, operation_id
         FROM business_records WHERE tenant_id = ? AND app_id = ?
         ORDER BY persisted_at ASC`,
      )
      .all(tenantId, appId) as Array<{
      record_id: string;
      order_id: string;
      analysis_ref: string;
      summary: string;
      score: number;
      persisted_at: string;
      operation_id: string;
    }>;
    return rows.map((row) => ({
      recordId: row.record_id,
      orderId: row.order_id,
      analysisRef: row.analysis_ref,
      summary: row.summary,
      score: row.score,
      persistedAt: row.persisted_at,
      operationId: row.operation_id,
    }));
  }

  persist(task: PolledTask, input: BusinessPersistInput): BusinessPersistOutput {
    if (!task.capabilityKey || task.capabilityVersion === null || !task.operationId) {
      throw new Error('Persistent operations require capability context and operationId');
    }
    const requestDigest = sha256(stableJson(input));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(
          `SELECT request_digest, record_id, persisted_at FROM business_records
           WHERE tenant_id = ? AND app_id = ? AND capability_key = ? AND operation_id = ?`,
        )
        .get(task.tenantId, task.appId, task.capabilityKey, task.operationId) as
        | { request_digest: string; record_id: string; persisted_at: string }
        | undefined;
      if (existing) {
        if (existing.request_digest !== requestDigest) {
          throw new PersistStoreError(
            'OPERATION_ID_CONFLICT',
            'operationId already has a different request payload',
          );
        }
        this.db.exec('COMMIT');
        return { recordId: existing.record_id, persistedAt: existing.persisted_at };
      }
      const recordId = `rec-${sha256(
        `${task.tenantId}:${task.appId}:${task.capabilityKey}:${task.operationId}`,
      ).slice(0, 12)}`;
      const persistedAt = this.now().toISOString();
      this.db
        .prepare(
          `INSERT INTO business_records
            (tenant_id, app_id, capability_key, operation_id, request_digest,
             record_id, order_id, analysis_ref, summary, score, persisted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          task.tenantId,
          task.appId,
          task.capabilityKey,
          task.operationId,
          requestDigest,
          recordId,
          input.orderId,
          input.analysisRef,
          input.summary,
          input.score,
          persistedAt,
        );
      this.db.exec('COMMIT');
      return { recordId, persistedAt };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
