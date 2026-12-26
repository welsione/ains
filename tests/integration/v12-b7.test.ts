import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRootApp } from '../../apps/server/src/app.ts';
import { modules as serverModules } from '../../.ains/generated/registry/server.ts';
import { executionContractDigest } from '../../foundation/runtime/contracts/digest.ts';
import { createAuthTokenService } from '../../foundation/runtime/server/auth.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const T0 = '2026-12-24T00:00:00.000Z';
const auth = createAuthTokenService({ secret: 'v12-b7-test-secret' });
const scopeHeaders = {
  'content-type': 'application/json',
  ...auth.authHeaders({
    sub: 'viewer',
    tenantId: 'demo-tenant',
    appId: 'demo-app',
    roles: ['user'],
  }),
};
const workerHeaders = {
  'content-type': 'application/json',
  ...auth.authHeaders({
    sub: 'local-worker',
    principalId: 'local-worker',
    tenantId: 'demo-tenant',
    appId: 'demo-app',
    roles: ['worker'],
  }),
};

async function setup(t: test.TestContext) {
  let clock = new Date(T0);
  const demo = await buildRootApp({
    rootDir: root,
    dbPath: ':memory:',
    serveStatic: false,
    modules: serverModules,
    authSecret: 'v12-b7-test-secret',
    now: () => clock,
  });
  t.after(async () => {
    await demo.app.close();
  });
  const refs = ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1'];
  const bindings = refs.map((ref) => ({
    ref,
    digestFormat: 'execution-v2',
    contractDigest: executionContractDigest(demo.capabilities.getByRef(ref)),
  }));
  const registered = await demo.app.inject({
    method: 'POST',
    url: '/api/v2/worker-sessions',
    headers: workerHeaders,
    payload: {
      instanceId: 'ops-replica',
      bootId: 'boot-ops',
      releaseId: 'local-build',
      maxConcurrency: 1,
      bindings,
    },
  });
  assert.equal(registered.statusCode, 200, registered.body);
  const session = registered.json().data as { sessionId: string };
  const heartbeat = await demo.app.inject({
    method: 'PUT',
    url: `/api/v2/worker-sessions/${session.sessionId}/heartbeat`,
    headers: workerHeaders,
    payload: {
      generation: 1,
      seq: 1,
      freeSlots: 1,
      bindings: refs.map((ref) => ({ ref, readiness: 'READY' })),
    },
  });
  assert.equal(heartbeat.statusCode, 200, heartbeat.body);

  async function adminHeaders(actor = 'admin-a', tenant = 'demo-tenant', app = 'demo-app') {
    return {
      'content-type': 'application/json',
      ...auth.authHeaders({
        sub: actor,
        tenantId: tenant,
        appId: app,
        roles: actor === 'viewer' ? ['user'] : ['operator'],
      }),
    };
  }
  async function preview(
    action: string,
    targetType: string,
    targetId: string,
    options: { actor?: string; reason?: string; tenant?: string; app?: string } = {},
  ) {
    return demo.app.inject({
      method: 'POST',
      url: '/api/v2/changes/preview',
      headers: await adminHeaders(options.actor, options.tenant, options.app),
      payload: { action, targetType, targetId, reason: options.reason },
    });
  }
  async function apply(
    previewId: string,
    requestId: string,
    options: { actor?: string; reason?: string; tenant?: string; app?: string } = {},
  ) {
    return demo.app.inject({
      method: 'POST',
      url: '/api/v2/changes',
      headers: await adminHeaders(options.actor, options.tenant, options.app),
      payload: { previewId, requestId, reason: options.reason },
    });
  }
  async function poll(requestId: string, refsFilter?: string[]) {
    return demo.app.inject({
      method: 'POST',
      url: `/api/v2/worker-sessions/${session.sessionId}/poll`,
      headers: workerHeaders,
      payload: {
        requestId,
        freeSlots: 1,
        ...(refsFilter ? { refs: refsFilter } : {}),
      },
    });
  }
  async function report(task: any, ref: string, output: unknown, usage?: { modelTokens: number }) {
    return demo.app.inject({
      method: 'POST',
      url: `/api/v2/tasks/${task.id}/report`,
      headers: workerHeaders,
      payload: {
        sessionId: session.sessionId,
        leaseToken: task.leaseToken,
        attempt: task.attempt,
        status: 'SUCCEEDED',
        output,
        execution: demo.capabilities.getByRef(ref).runtime,
        ...(usage ? { usage } : {}),
      },
    });
  }
  async function audit(
    headers?: Record<string, string>,
    query = '',
  ) {
    const requestHeaders = headers ?? (await adminHeaders());
    const response = await demo.app.inject({
      method: 'GET',
      url: `/api/v2/audit-events${query ? `?${query}` : ''}`,
      headers: requestHeaders,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data.items as Array<Record<string, any>>;
  }
  return {
    demo,
    session,
    adminHeaders,
    preview,
    apply,
    poll,
    report,
    audit,
    get nowIso() {
      return clock.toISOString();
    },
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
  };
}

test('A19 只读身份不能执行变更、重复确认不重复生效、冲突可诊断且数据携带观测时间', async (t) => {
  const h = await setup(t);

  // Read-only identity can read but cannot preview or apply changes.
  const viewerPreview = await h.preview('pause', 'capability', 'agent.analyze@1', {
    actor: 'viewer',
    reason: 'should be denied',
  });
  assert.equal(viewerPreview.statusCode, 403);
  assert.equal(viewerPreview.json().code, 'OPERATOR_FORBIDDEN');

  const preview = await h.preview('pause', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: 'model maintenance',
  });
  assert.equal(preview.statusCode, 200, preview.body);
  const previewData = preview.json().data;
  assert.equal(previewData.allowed, true);
  assert.equal(typeof previewData.revision, 'number');
  assert.ok(previewData.expiresAt);
  const auditBeforeViewerApply = await h.audit();
  const viewerApply = await h.apply(previewData.previewId, 'viewer-attempt', {
    actor: 'viewer',
    reason: 'should be denied',
  });
  assert.equal(viewerApply.statusCode, 403);
  assert.equal(viewerApply.json().code, 'OPERATOR_FORBIDDEN');
  assert.equal((await h.audit()).length, auditBeforeViewerApply.length);

  // Validation errors are structured; previews are bound to their actor.
  const badPreview = await h.demo.app.inject({
    method: 'POST',
    url: '/api/v2/changes/preview',
    headers: await h.adminHeaders('admin-a'),
    payload: { action: 'pause', targetType: 'capability' },
  });
  assert.equal(badPreview.statusCode, 400);
  assert.equal(badPreview.json().code, 'INVALID_CHANGE');
  const otherActor = await h.apply(previewData.previewId, 'other-actor', {
    actor: 'admin-b',
  });
  assert.equal(otherActor.statusCode, 403);
  assert.equal(otherActor.json().code, 'PREVIEW_FORBIDDEN');

  // Another operator changes the scope revision first; the old preview is stale.
  const concurrent = await h.preview('pause', 'capability', 'crawler.fetch@1', {
    actor: 'admin-b',
    reason: 'concurrent change',
  });
  assert.equal(concurrent.statusCode, 200, concurrent.body);
  const appliedB = await h.apply(
    concurrent.json().data.previewId,
    'admin-b-change-1',
    { actor: 'admin-b', reason: 'concurrent change' },
  );
  assert.equal(appliedB.statusCode, 200, appliedB.body);
  const stale = await h.apply(previewData.previewId, 'admin-a-change-1', {
    actor: 'admin-a',
    reason: 'model maintenance',
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'PREVIEW_STALE');

  // Fresh preview, idempotent repeated confirmation, no duplicate audit or effect.
  const fresh = await h.preview('pause', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: 'model maintenance',
  });
  const freshData = fresh.json().data;
  const first = await h.apply(freshData.previewId, 'admin-a-change-2', {
    actor: 'admin-a',
    reason: 'model maintenance',
  });
  assert.equal(first.statusCode, 200, first.body);
  const firstBody = first.json().data;
  assert.equal(firstBody.applied, true);
  const auditAfterFirst = await h.audit();
  const policyEventsAfterFirst = auditAfterFirst.filter(
    (event) => event.type === 'policy.changed',
  );
  const repeat = await h.apply(freshData.previewId, 'admin-a-change-2', {
    actor: 'admin-a',
    reason: 'model maintenance',
  });
  assert.equal(repeat.statusCode, 200, repeat.body);
  assert.deepEqual(repeat.json().data, firstBody);
  const auditAfterRepeat = await h.audit();
  assert.equal(auditAfterRepeat.length, auditAfterFirst.length);
  assert.equal(
    auditAfterRepeat.filter((event) => event.type === 'policy.changed').length,
    policyEventsAfterFirst.length,
  );
  const reusedPreview = await h.apply(freshData.previewId, 'admin-a-change-3', {
    actor: 'admin-a',
    reason: 'model maintenance',
  });
  assert.equal(reusedPreview.statusCode, 409);
  assert.equal(reusedPreview.json().code, 'PREVIEW_STALE');

  // Read views carry an observation time and structured failure details.
  const services = await h.demo.app.inject({
    method: 'GET',
    url: '/api/v2/services',
    headers: scopeHeaders,
  });
  assert.equal(services.statusCode, 200);
  assert.equal(services.json().data.observedAt, T0);
  const instances = await h.demo.app.inject({
    method: 'GET',
    url: '/api/v2/instances',
    headers: scopeHeaders,
  });
  assert.equal(instances.statusCode, 200);
  assert.equal(instances.json().data.observedAt, T0);
  assert.equal(instances.json().data.items[0].state, 'ONLINE');
  const missingCapability = await h.demo.app.inject({
    method: 'GET',
    url: `/api/v2/capabilities/${encodeURIComponent('missing.cap@1')}`,
    headers: scopeHeaders,
  });
  assert.equal(missingCapability.statusCode, 404);
  assert.equal(missingCapability.json().code, 'NOT_FOUND');
});

test('A20 从能力目录到使用方、阻塞订单、操作审计与恢复，全过程可追溯且跨范围不可见', async (t) => {
  const h = await setup(t);
  const start = await h.demo.app.inject({
    method: 'POST',
    url: '/api/processes',
    headers: workerHeaders,
    payload: {
      workflowId: 'scrape-analyze-persist',
      version: 2,
      businessKey: 'ORDER-A20',
      input: { orderId: 'ORDER-A20', sourceUrl: 'https://example.com/orders/a20' },
    },
  });
  assert.equal(start.statusCode, 201, start.body);
  const processId = start.json().data.processId as string;
  const fetchLease = await h.poll('a20-fetch', ['crawler.fetch@1']);
  assert.equal(fetchLease.statusCode, 200, fetchLease.body);
  const fetchTask = fetchLease.json().data.task;
  assert.ok(fetchTask);
  const fetchReport = await h.report(
    fetchTask,
    'crawler.fetch@1',
    { contentRef: 'object://demo-content/a20/fetch.html' },
  );
  assert.equal(fetchReport.statusCode, 200, fetchReport.body);

  // Catalog lists consumers and eligibility for the exact version.
  const capabilities = await h.demo.app.inject({
    method: 'GET',
    url: '/api/v2/capabilities?q=analyze',
    headers: scopeHeaders,
  });
  assert.equal(capabilities.statusCode, 200);
  const analyzeItem = capabilities
    .json()
    .data.items.find((item: { ref: string }) => item.ref === 'agent.analyze@1');
  assert.ok(analyzeItem);
  assert.equal(analyzeItem.lifecycle, 'ACTIVE');
  assert.equal(analyzeItem.bindable, true);
  assert.ok(
    analyzeItem.consumers.some(
      (consumer: { workflowId: string; version: number; stepId: string }) =>
        consumer.workflowId === 'scrape-analyze-persist' &&
        consumer.version === 2 &&
        consumer.stepId === 'analyze',
    ),
  );
  assert.equal(analyzeItem.eligibility.dispatchable, true);

  // Pause with preview: impact exposes the blocked order and business key.
  const pausePreview = await h.preview('pause', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: '模型维护',
  });
  assert.equal(pausePreview.statusCode, 200, pausePreview.body);
  const pauseData = pausePreview.json().data;
  assert.equal(pauseData.allowed, true);
  assert.ok(
    pauseData.impact.futureSteps.some(
      (step: { processId: string; businessKey: string; stepId: string }) =>
        step.processId === processId && step.businessKey === 'ORDER-A20' && step.stepId === 'analyze',
    ),
  );
  assert.equal(pauseData.impact.affected.activeTasks.queued >= 1, true);
  const pauseApplied = await h.apply(pauseData.previewId, 'a20-pause-1', {
    actor: 'admin-a',
    reason: '模型维护',
  });
  assert.equal(pauseApplied.statusCode, 200, pauseApplied.body);
  const pauseAuditId = pauseApplied.json().data.auditEventId as string;

  const detail = await h.demo.app.inject({
    method: 'GET',
    url: `/api/v2/capabilities/${encodeURIComponent('agent.analyze@1')}`,
    headers: scopeHeaders,
  });
  assert.equal(detail.statusCode, 200, detail.body);
  const detailData = detail.json().data;
  assert.equal(detailData.paused, true);
  assert.equal(detailData.eligibility.dispatchable, false);
  assert.equal(detailData.impact.futureSteps[0].businessKey, 'ORDER-A20');
  assert.ok(
    detailData.pauseReasons.some((layer: { code: string }) => layer.code === 'CAPABILITY_PAUSED'),
  );

  const impact = await h.demo.app.inject({
    method: 'GET',
    url: `/api/v2/capabilities/${encodeURIComponent('agent.analyze@1')}/impact`,
    headers: scopeHeaders,
  });
  assert.equal(impact.statusCode, 200, impact.body);
  assert.equal(impact.json().data.paused, true);
  assert.equal(impact.json().data.eligibility.dispatchable, false);
  assert.ok(
    impact
      .json()
      .data.consumers.some(
        (consumer: { workflowId: string; version: number }) =>
          consumer.workflowId === 'scrape-analyze-persist' && consumer.version === 2,
      ),
  );
  assert.equal(impact.json().data.futureSteps[0].businessKey, 'ORDER-A20');

  // While paused no new lease can be issued.
  const blocked = await h.poll('a20-poll-blocked', ['agent.analyze@1']);
  assert.equal(blocked.statusCode, 200, blocked.body);
  assert.equal(blocked.json().data.task, null);

  // Audit trail has actor, reason, before/after and is filterable.
  const audits = await h.audit(await h.adminHeaders(), 'targetId=agent.analyze%401');
  const changed = audits.find((event) => event.eventId === pauseAuditId);
  assert.ok(changed);
  assert.equal(changed.actor, 'admin-a');
  assert.equal(changed.reason, '模型维护');
  assert.equal(changed.before.paused, false);
  assert.equal(changed.after.paused, true);
  assert.ok(changed.traceId);

  // Another tenant cannot see the blocked order, tasks or audit records.
  const otherPreview = await h.preview('pause', 'capability', 'agent.analyze@1', {
    actor: 'admin-c',
    tenant: 'other-tenant',
    app: 'other-app',
    reason: 'other scope',
  });
  assert.equal(otherPreview.statusCode, 200, otherPreview.body);
  assert.deepEqual(otherPreview.json().data.impact.futureSteps, []);
  assert.equal(otherPreview.json().data.impact.affected.activeTasks.queued, 0);
  const otherImpact = await h.demo.app.inject({
    method: 'GET',
    url: `/api/v2/capabilities/${encodeURIComponent('agent.analyze@1')}/impact`,
    headers: {
      ...scopeHeaders,
      ...auth.authHeaders({
        sub: 'viewer',
        tenantId: 'other-tenant',
        appId: 'other-app',
        roles: ['user'],
      }),
    },
  });
  assert.equal(otherImpact.statusCode, 200, otherImpact.body);
  assert.deepEqual(otherImpact.json().data.futureSteps, []);
  assert.deepEqual(otherImpact.json().data.audit, undefined);
  const otherAudit = await h.audit(
    await h.adminHeaders('admin-c', 'other-tenant', 'other-app'),
  );
  assert.ok(otherAudit.every((event) => event.targetId !== 'ORDER-A20'));

  // Resume (recovery) lets the blocked order continue and completes the flow.
  const resumePreview = await h.preview('resume', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: '模型恢复',
  });
  assert.equal(resumePreview.statusCode, 200, resumePreview.body);
  assert.equal(resumePreview.json().data.allowed, true);
  const resumeApplied = await h.apply(
    resumePreview.json().data.previewId,
    'a20-resume-1',
    { actor: 'admin-a', reason: '模型恢复' },
  );
  assert.equal(resumeApplied.statusCode, 200, resumeApplied.body);
  const analyzeLease = await h.poll('a20-poll-recovered', ['agent.analyze@1']);
  assert.equal(analyzeLease.statusCode, 200, analyzeLease.body);
  const analyzeTask = analyzeLease.json().data.task;
  assert.ok(analyzeTask);
  assert.equal(analyzeTask.processId, processId);
  const analyzeReport = await h.report(
    analyzeTask,
    'agent.analyze@1',
    {
      analysisRef: 'object://demo-analysis/a20/analysis.json',
      summary: 'recovered',
      score: 88,
    },
    { modelTokens: 80 },
  );
  assert.equal(analyzeReport.statusCode, 200, analyzeReport.body);
  const saveLease = await h.poll('a20-poll-save', ['business.persist@1']);
  const saveTask = saveLease.json().data.task;
  assert.ok(saveTask);
  const saveReport = await h.report(saveTask, 'business.persist@1', {
    recordId: 'rec-a20',
    persistedAt: T0,
  });
  assert.equal(saveReport.statusCode, 200, saveReport.body);
  const processDetail = await h.demo.app.inject({
    method: 'GET',
    url: `/api/processes/${processId}`,
    headers: scopeHeaders,
  });
  assert.equal(processDetail.statusCode, 200);
  assert.equal(processDetail.json().data.process.state, 'COMPLETED');

  const finalAudit = await h.audit(await h.adminHeaders());
  const recovery = finalAudit.find(
    (event) =>
      event.type === 'policy.changed' &&
      event.reason === '模型恢复' &&
      event.targetId === 'agent.analyze@1',
  );
  assert.ok(recovery);
  assert.equal(recovery.actor, 'admin-a');
  assert.equal(recovery.after.paused, false);
  const finalDetail = await h.demo.app.inject({
    method: 'GET',
    url: `/api/v2/capabilities/${encodeURIComponent('agent.analyze@1')}`,
    headers: scopeHeaders,
  });
  assert.equal(finalDetail.json().data.paused, false);
  assert.equal(finalDetail.json().data.impact.futureSteps.length, 0);
  assert.equal(finalDetail.json().data.impact.activeLeases, 0);
});
