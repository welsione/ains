import { useEffect, useMemo, useState } from 'react';
import type { ExtensionHostApi } from '../../../../foundation/runtime/web/extensions.js';
import type {
  CapabilityCatalogV1 as CapabilityCatalog,
  CatalogCapabilityV1 as CatalogCapability,
} from '../../../../.ains/generated/modules/governance/contracts/index.js';
import type { ResourceUsageV1 as ResourceUsage } from '../../../../.ains/generated/modules/orchestration/contracts/index.js';

interface Props {
  host: ExtensionHostApi;
}

const TYPE_COPY: Record<string, string> = {
  string: '文本',
  integer: '整数',
  number: '数字',
  boolean: '是 / 否',
  array: '列表',
  object: '对象',
};

function fieldRows(schema: Record<string, unknown>): Array<{
  name: string;
  type: string;
  required: boolean;
  description: string;
}> {
  const properties =
    schema.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {};
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  return Object.entries(properties).map(([name, definition]) => ({
    name,
    type:
      typeof definition.type === 'string'
        ? TYPE_COPY[definition.type] ?? definition.type
        : '值',
    required: required.has(name),
    description:
      typeof definition.description === 'string' ? definition.description : '—',
  }));
}

function matches(value: unknown, needle: string): boolean {
  return !needle || JSON.stringify(value).toLowerCase().includes(needle);
}

function fieldLabel(
  capability: CatalogCapability | undefined,
  direction: 'input' | 'output',
  name: string,
): string {
  if (!capability) return name;
  const schema = direction === 'output' ? capability.outputSchema : capability.inputSchema;
  const props =
    schema.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, { description?: unknown }>)
      : {};
  return typeof props[name]?.description === 'string'
    ? props[name].description
    : name;
}

function readableRef(
  raw: string,
  capabilities: CatalogCapability[],
  workflowTitles: Map<string, string>,
): { title: string; detail: string } {
  if (raw.startsWith('workflow-input@')) {
    const field = raw.split('.').pop() ?? raw;
    return { title: field === 'orderId' ? '流程输入 · 订单号' : '流程输入', detail: raw };
  }
  const match = raw.match(/^([a-z0-9.-]+@\d+)\.(input|output)\.(.+)$/);
  if (!match) return { title: raw, detail: raw };
  const [, ref, direction, field] = match;
  const capability = capabilities.find((item) => item.ref === ref);
  const title = capability?.title ?? workflowTitles.get(ref) ?? ref;
  return {
    title: `${title} · ${fieldLabel(capability, direction === 'output' ? 'output' : 'input', field)}`,
    detail: raw,
  };
}

export function CatalogPage({ host }: Props) {
  const [catalog, setCatalog] = useState<CapabilityCatalog | null>(null);
  const [resources, setResources] = useState<ResourceUsage[]>([]);
  const [query, setQuery] = useState('');
  const [selectedRef, setSelectedRef] = useState('agent.analyze@1');
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const [nextCatalog, nextResources] = await Promise.all([
        host.get<CapabilityCatalog>('/api/catalog'),
        host.get<{ items: ResourceUsage[] }>('/api/resources'),
      ]);
      setCatalog(nextCatalog);
      setResources(nextResources.items);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  useEffect(() => {
    void load();
    // host is scoped to this extension instance
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host]);

  const needle = query.trim().toLowerCase();
  const capabilities = useMemo(
    () => (catalog?.capabilities ?? []).filter((capability) => matches(capability, needle)),
    [catalog, needle],
  );
  const fieldUsages = useMemo(
    () => (catalog?.fieldUsages ?? []).filter((usage) => matches(usage, needle)),
    [catalog, needle],
  );
  const workflows = useMemo(
    () => (catalog?.workflows ?? []).filter((workflow) => matches(workflow, needle)),
    [catalog, needle],
  );
  const selected: CatalogCapability | undefined =
    capabilities.find((capability) => capability.ref === selectedRef) ?? capabilities[0];
  const inputRows = selected ? fieldRows(selected.inputSchema) : [];
  const outputRows = selected ? fieldRows(selected.outputSchema) : [];
  const modelResource = resources.find((item) => item.resource === 'modelTokens');
  const workflowTitleByRef = useMemo(
    () => new Map((catalog?.workflows ?? []).map((workflow) => [workflow.ref, workflow.title ?? workflow.id])),
    [catalog],
  );

  return (
    <div className="extension-page catalog-page" data-testid="catalog-page">
      <div className="extension-toolbar">
        <div>
          <h2>开发工具</h2>
          <p>查看系统能力、字段来源和版本。日常分析不需要进入这里。</p>
        </div>
        <button type="button" className="btn" onClick={() => void load()}>
          刷新
        </button>
      </div>

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {catalog && (
        <>
          <p className="catalog-overview">
            {catalog.summary.capabilityCount} 项能力 · {catalog.summary.workflowCount} 个流程版本 ·{' '}
            {catalog.summary.fieldUsageCount} 条字段绑定
            {modelResource && (
              <span>
                {' '}
                · 模型预算已用 {modelResource.used + modelResource.reserved}/{modelResource.budget}
              </span>
            )}
          </p>

          <div className="catalog-search-row">
            <label htmlFor="catalog-search">查找能力、字段或流程</label>
            <input
              id="catalog-search"
              data-testid="catalog-search"
              type="search"
              value={query}
              placeholder="例如 contentRef、orderId"
              onChange={(event) => setQuery(event.target.value)}
            />
            <span className="muted-inline">
              {capabilities.length} 项能力 · {fieldUsages.length} 条绑定
            </span>
          </div>

          <div className="catalog-layout">
            <section className="panel catalog-list" data-testid="catalog-capability-list">
              <h3>能力</h3>
              {capabilities.length === 0 && <div className="muted">没有匹配的能力</div>}
              {capabilities.map((capability) => (
                <button
                  type="button"
                  key={capability.ref}
                  className={
                    selected?.ref === capability.ref ? 'catalog-item active' : 'catalog-item'
                  }
                  onClick={() => setSelectedRef(capability.ref)}
                >
                  <strong>{capability.title}</strong>
                  <small>{capability.description}</small>
                  <code>{capability.ref}</code>
                </button>
              ))}
            </section>

            <section className="panel catalog-detail" data-testid="catalog-capability-detail">
              {!selected && <div className="muted">选择一项能力查看详情</div>}
              {selected && (
                <>
                  <div className="card-heading">
                    <div>
                      <h3>{selected.title}</h3>
                      <p>{selected.description}</p>
                    </div>
                    <span className="status-pill status-success">
                      <i />
                      {selected.status === 'ACTIVE' ? '可用' : '已弃用'}
                    </span>
                  </div>

                  <div className="catalog-detail-actions">
                    <button
                      type="button"
                      className="btn"
                      data-testid="catalog-open-operations"
                      onClick={() => {
                        try {
                          window.sessionStorage.setItem('ains.operation.ref', selected.ref);
                        } catch {
                          // ignore storage errors
                        }
                        window.location.hash = 'page:governance:operations';
                      }}
                    >
                      查看运行影响与操作
                    </button>
                  </div>

                  <div className="field-table-grid">
                    <div>
                      <h4>需要的输入</h4>
                      <table className="catalog-table">
                        <thead>
                          <tr>
                            <th>字段</th>
                            <th>类型</th>
                            <th>要求</th>
                            <th>说明</th>
                          </tr>
                        </thead>
                        <tbody>
                          {inputRows.map((field) => (
                            <tr key={field.name}>
                              <td>
                                <code>{field.name}</code>
                              </td>
                              <td>{field.type}</td>
                              <td>{field.required ? '必填' : '可选'}</td>
                              <td>{field.description}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div>
                      <h4>产生的结果</h4>
                      <table className="catalog-table">
                        <thead>
                          <tr>
                            <th>字段</th>
                            <th>类型</th>
                            <th>要求</th>
                            <th>说明</th>
                          </tr>
                        </thead>
                        <tbody>
                          {outputRows.map((field) => (
                            <tr key={field.name}>
                              <td>
                                <code>{field.name}</code>
                              </td>
                              <td>{field.type}</td>
                              <td>{field.required ? '必填' : '可选'}</td>
                              <td>{field.description}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="detail-section">
                    <h4>失败时的处理</h4>
                    <ul className="plain-list">
                      {selected.errors.map((item) => (
                        <li key={item.code}>
                          <span>{item.description}</span>
                          <small>
                            {item.retryable ? '可以自动重试' : '不自动重试'} · <code>{item.code}</code>
                          </small>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <details className="tech-details">
                    <summary>技术详情（版本、示例与使用方）</summary>
                    <div className="tech-details-body">
                      <div className="tech-facts">
                        <div>
                          <span>能力标识</span>
                          <code>{selected.ref}</code>
                        </div>
                        <div>
                          <span>负责服务</span>
                          <code>{selected.owner}</code>
                        </div>
                        <div>
                          <span>实现与配置版本</span>
                          <code>
                            {selected.runtime.implementationVersion} / {selected.runtime.configVersion}
                          </code>
                        </div>
                        {selected.runtime.modelVersion && (
                          <div>
                            <span>模型版本</span>
                            <code>
                              {selected.runtime.modelVersion}
                              {selected.runtime.promptVersion ? ` / ${selected.runtime.promptVersion}` : ''}
                            </code>
                          </div>
                        )}
                        <div>
                          <span>权限</span>
                          <code>{selected.permissions.join(', ') || '—'}</code>
                        </div>
                        <div>
                          <span>幂等与副作用</span>
                          <code>
                            {selected.effects.kind} · {selected.effects.idempotency}
                          </code>
                        </div>
                      </div>
                      <h4>输入示例</h4>
                      <pre>{JSON.stringify(selected.examples.input, null, 2)}</pre>
                      <h4>输出示例</h4>
                      <pre>{JSON.stringify(selected.examples.output, null, 2)}</pre>
                      <h4>使用方</h4>
                      <p>
                        {selected.consumers.length > 0
                          ? selected.consumers
                              .map(
                                (consumer) =>
                                  `${workflowTitleByRef.get(consumer.workflowRef) ?? consumer.workflowRef} / ${consumer.stepId}`,
                              )
                              .join('；')
                          : '暂无流程使用'}
                      </p>
                    </div>
                  </details>
                </>
              )}
            </section>
          </div>

          <section className="panel" data-testid="catalog-field-usages">
            <div className="card-heading">
              <h3>字段流向</h3>
              <span className="muted-inline">字段从哪里来、交给谁</span>
            </div>
            {fieldUsages.length === 0 ? (
              <div className="muted">没有匹配的字段绑定</div>
            ) : (
              <table className="catalog-table usage-table">
                <thead>
                  <tr>
                    <th>流程</th>
                    <th>步骤</th>
                    <th>来源</th>
                    <th>去向</th>
                  </tr>
                </thead>
                <tbody>
                  {fieldUsages.map((usage) => {
                    const source = readableRef(usage.source, catalog.capabilities, workflowTitleByRef);
                    const target = readableRef(usage.target, catalog.capabilities, workflowTitleByRef);
                    return (
                      <tr key={`${usage.workflowRef}:${usage.stepId}:${usage.target}`}>
                        <td>
                          {workflowTitleByRef.get(usage.workflowRef) ?? usage.workflowRef}
                          <small>
                            <code>{usage.workflowRef}</code>
                          </small>
                        </td>
                        <td>{usage.stepId}</td>
                        <td>
                          {source.title}
                          <small>
                            <code>{usage.source}</code> · <code>{usage.expression}</code>
                          </small>
                        </td>
                        <td>
                          {target.title}
                          <small>
                            <code>{usage.target}</code>
                          </small>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>

          <details className="panel collapsed-card">
            <summary>流程版本与绑定</summary>
            <div className="catalog-workflow-list">
              {workflows.map((workflow) => (
                <div key={workflow.ref} className="catalog-workflow-card">
                  <div className="card-heading">
                    <div>
                      <strong>{workflow.title ?? workflow.id}</strong>
                      <small>
                        <code>{workflow.ref}</code>
                      </small>
                    </div>
                    <span className="state state-cancelled">
                      {workflow.mode === 'capabilities' ? '能力绑定' : '旧版兼容'}
                    </span>
                  </div>
                  <ol className="catalog-steps">
                    {workflow.steps.map((step) => (
                      <li key={step.id}>
                        {step.id} → {step.capabilityRef ?? step.taskType ?? '兼容步骤'}
                      </li>
                    ))}
                  </ol>
                </div>
              ))}
            </div>
          </details>
        </>
      )}
      {!catalog && !error && <div className="loading-box">正在加载能力目录…</div>}
    </div>
  );
}
