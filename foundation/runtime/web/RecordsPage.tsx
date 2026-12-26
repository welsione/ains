import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { apiGet, apiPost } from './api.js';
import type { FrontendContribution, PageContribution } from './contributions.js';

interface FieldModel {
  title: string;
  type: string;
  enum?: string[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
}

interface Model {
  'x-ains': { id: string; title: string };
  properties: Record<string, FieldModel>;
  required: string[];
}

interface Item {
  id: string;
  revision: number;
  values: Record<string, string | number>;
}

interface Result {
  total: number;
  items: Item[];
}

interface FailureShape {
  message?: unknown;
  code?: unknown;
  details?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function fieldKeyFromDetail(detail: Record<string, unknown>, fields: [string, FieldModel][]): string | undefined {
  const keys = new Set(fields.map(([key]) => key));
  const pathValue = typeof detail.instancePath === 'string'
    ? detail.instancePath
    : typeof detail.path === 'string'
      ? detail.path
      : '';
  const segments = pathValue
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment.replace(/~1/g, '/').replace(/~0/g, '~'));
      } catch {
        return segment;
      }
    });
  if (segments.length === 1 && keys.has(segments[0])) return segments[0];
  const params = isRecord(detail.params) ? detail.params : {};
  for (const candidate of [params.missingProperty, params.propertyName]) {
    if (typeof candidate === 'string' && keys.has(candidate)) return candidate;
  }
  const message = typeof detail.message === 'string' ? detail.message : '';
  const required = message.match(/required property ['"]([^'"]+)['"]/);
  if (required && keys.has(required[1])) return required[1];
  return undefined;
}

function limitFromDetail(detail: Record<string, unknown>, fallback: number | undefined, pattern: RegExp): number | undefined {
  if (typeof fallback === 'number') return fallback;
  const message = typeof detail.message === 'string' ? detail.message : '';
  const matched = message.match(pattern);
  return matched ? Number(matched[1]) : undefined;
}

function messageForDetail(detail: Record<string, unknown>, field: FieldModel): string {
  const keyword = typeof detail.keyword === 'string' ? detail.keyword : '';
  switch (keyword) {
    case 'required':
      return field.enum ? `请选择${field.title}` : `请填写${field.title}`;
    case 'minLength': {
      const limit = limitFromDetail(detail, field.minLength, /fewer than (\d+)/);
      return limit !== undefined ? `${field.title}至少需要 ${limit} 个字符` : `请完整填写${field.title}`;
    }
    case 'maxLength': {
      const limit = limitFromDetail(detail, field.maxLength, /more than (\d+)/);
      return limit !== undefined ? `${field.title}不能超过 ${limit} 个字符` : `${field.title}内容过长`;
    }
    case 'pattern':
      return field.pattern === '\\S' ? `${field.title}不能只包含空白字符` : `${field.title}格式不正确`;
    case 'enum':
      return `请选择有效的${field.title}`;
    case 'type':
      return `请填写有效的${field.title}`;
    case 'minimum': {
      const limit = limitFromDetail(detail, field.minimum, /[<>]=?\s*(-?\d+(?:\.\d+)?)/);
      return limit !== undefined ? `${field.title}不能小于 ${limit}` : `${field.title}超出允许范围`;
    }
    case 'maximum': {
      const limit = limitFromDetail(detail, field.maximum, /[<>]=?\s*(-?\d+(?:\.\d+)?)/);
      return limit !== undefined ? `${field.title}不能大于 ${limit}` : `${field.title}超出允许范围`;
    }
    case 'exclusiveMinimum': {
      const limit = limitFromDetail(detail, field.exclusiveMinimum, /[<>]=?\s*(-?\d+(?:\.\d+)?)/);
      return limit !== undefined ? `${field.title}必须大于 ${limit}` : `${field.title}超出允许范围`;
    }
    case 'exclusiveMaximum': {
      const limit = limitFromDetail(detail, field.exclusiveMaximum, /[<>]=?\s*(-?\d+(?:\.\d+)?)/);
      return limit !== undefined ? `${field.title}必须小于 ${limit}` : `${field.title}超出允许范围`;
    }
    default:
      return `${field.title}填写有误，请检查后重试。`;
  }
}

function describeFailure(
  error: unknown,
  fields: [string, FieldModel][],
): { formError: string; fieldErrors: Record<string, string>; conflict: boolean } {
  const shape: FailureShape = isRecord(error) ? (error as FailureShape) : {};
  const code = typeof shape.code === 'string' ? shape.code : '';
  const rawMessage = typeof shape.message === 'string' ? shape.message.trim() : '';
  if (code === 'STALE_RECORD' || code === 'CONFLICT' || /记录已更新|版本冲突|已被.*修改/.test(rawMessage)) {
    return {
      formError: '这条记录已被其他人修改，当前内容尚未保存。请刷新列表后重新打开再试。',
      fieldErrors: {},
      conflict: true,
    };
  }
  const fieldErrors: Record<string, string> = {};
  if (Array.isArray(shape.details)) {
    for (const rawDetail of shape.details) {
      if (!isRecord(rawDetail)) continue;
      const key = fieldKeyFromDetail(rawDetail, fields);
      if (!key || fieldErrors[key]) continue;
      const field = fields.find(([fieldKey]) => fieldKey === key)?.[1];
      if (field) fieldErrors[key] = messageForDetail(rawDetail, field);
    }
  }
  if (Object.keys(fieldErrors).length > 0) {
    return { formError: '', fieldErrors, conflict: false };
  }
  if (code === 'CONTRACT_VIOLATION') {
    return { formError: '填写内容未通过校验，请检查后重试。', fieldErrors: {}, conflict: false };
  }
  if (
    rawMessage &&
    /[\u3400-\u9fff]/.test(rawMessage) &&
    !/violates schema|schema|stack|\/\S+|[A-Z]{2,}_[A-Z_]+/i.test(rawMessage)
  ) {
    return { formError: rawMessage, fieldErrors: {}, conflict: false };
  }
  return { formError: '保存失败，请稍后重试。', fieldErrors: {}, conflict: false };
}

function describeLoadFailure(error: unknown): string {
  const shape: FailureShape = isRecord(error) ? (error as FailureShape) : {};
  const rawMessage = typeof shape.message === 'string' ? shape.message.trim() : '';
  if (
    rawMessage &&
    /[\u3400-\u9fff]/.test(rawMessage) &&
    !/violates schema|schema|stack|\/\S+/.test(rawMessage)
  ) {
    return rawMessage;
  }
  return '记录加载失败，请稍后重试。';
}

export function recordsPage(model: Model): FrontendContribution & { pages: [PageContribution] } {
  const { title, id } = model['x-ains'];
  const url = '/api/records/' + id;
  const fields = Object.entries(model.properties);
  const requiredFields = new Set(model.required ?? []);

  function RecordsPage() {
    const [result, setResult] = useState<Result>({ total: 0, items: [] });
    const [query, setQuery] = useState({ q: '', page: 1, tick: 0 });
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const pendingRef = useRef(false);
    const [loading, setLoading] = useState(true);
    const dialog = useRef<HTMLDialogElement>(null);
    const formRef = useRef<HTMLFormElement>(null);
    const addButtonRef = useRef<HTMLButtonElement>(null);
    const triggerRef = useRef<HTMLElement | null>(null);
    const openerRef = useRef<HTMLElement | null>(null);
    const alertRef = useRef<HTMLParagraphElement>(null);
    const pendingFocusRef = useRef<{ fieldKey?: string } | null>(null);
    const [editing, setEditing] = useState<Item | null>(null);
    const [removing, setRemoving] = useState(false);
    const [formError, setFormError] = useState('');
    const [conflict, setConflict] = useState(false);
    const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
    const [formKey, setFormKey] = useState(0);

    useEffect(() => {
      let current = true;
      setLoading(true);
      setError('');
      apiGet<Result>(url + '?page=' + query.page + '&q=' + encodeURIComponent(query.q))
        .then(data => { if (current) setResult(data); })
        .catch(err => { if (current) setError(describeLoadFailure(err)); })
        .finally(() => { if (current) setLoading(false); });
      return () => { current = false; };
    }, [query]);

    useEffect(() => {
      const current = dialog.current;
      if (!current?.open) return;
      if (removing) {
        const cancel = current.querySelector<HTMLButtonElement>('button[type="button"]');
        (cancel ?? current.querySelector<HTMLButtonElement>('button'))?.focus();
      } else {
        current.querySelector<HTMLElement>('input, select')?.focus();
      }
    }, [editing, removing, formKey]);

    useEffect(() => {
      if (pending) return;
      const target = pendingFocusRef.current;
      if (!target) return;
      pendingFocusRef.current = null;
      if (target.fieldKey) {
        const control = formRef.current?.elements.namedItem(target.fieldKey);
        if (control instanceof HTMLElement) {
          control.focus();
          return;
        }
      }
      alertRef.current?.focus();
    }, [pending, fieldErrors, formError]);

    function open(item: Item | null, remove = false, trigger?: HTMLElement | null) {
      const opener = trigger
        ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      openerRef.current = opener;
      triggerRef.current = opener;
      pendingRef.current = false;
      pendingFocusRef.current = null;
      setPending(false);
      setFormError('');
      setConflict(false);
      setFieldErrors({});
      setFormKey(key => key + 1);
      setEditing(item);
      setRemoving(remove);
      dialog.current?.showModal();
    }

    function restoreFocus() {
      const trigger = triggerRef.current;
      const opener = openerRef.current;
      triggerRef.current = null;
      openerRef.current = null;
      const active = document.activeElement;
      const shouldRestore =
        !active ||
        active === document.body ||
        active === document.documentElement ||
        Boolean(dialog.current?.contains(active)) ||
        (opener !== null && active === opener) ||
        (trigger !== null && active === trigger);
      if (!shouldRestore) return;
      const target = trigger && trigger.isConnected ? trigger : addButtonRef.current;
      target?.focus();
    }

    function clearFieldError(key: string) {
      setFieldErrors(prev => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }

    function trapFocus(event: KeyboardEvent<HTMLDialogElement>) {
      if (event.key !== 'Tab') return;
      const current = dialog.current;
      if (!current) return;
      const focusable = Array.from(
        current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.getClientRects().length > 0);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !current.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !current.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    function refreshAfterConflict() {
      setConflict(false);
      setFormError('');
      triggerRef.current = addButtonRef.current;
      dialog.current?.close();
      setQuery(prev => ({ ...prev, tick: prev.tick + 1 }));
    }

    async function save(form: HTMLFormElement) {
      if (pendingRef.current) return;
      const target = editing;
      const isRemoving = removing;
      const data = new FormData(form);
      const values: Item['values'] = {};
      if (!isRemoving) {
        const errors: Record<string, string> = {};
        for (const [key, field] of fields) {
          const control = form.elements.namedItem(key);
          const raw = String(data.get(key) ?? '').trim();
          if (field.type !== 'string' && control instanceof HTMLInputElement && control.validity.badInput) {
            errors[key] = field.type === 'integer'
              ? `${field.title}必须是整数`
              : `${field.title}必须是有效的数字`;
            continue;
          }
          if (!raw) {
            if (requiredFields.has(key)) {
              errors[key] = field.enum || control instanceof HTMLSelectElement
                ? `请选择${field.title}`
                : `请填写${field.title}`;
            }
            continue;
          }
          if (field.type === 'string') {
            values[key] = raw;
          } else {
            const numeric = Number(raw);
            if (field.type === 'integer') {
              if (!/^[+-]?\d+$/.test(raw) || !Number.isSafeInteger(numeric)) {
                errors[key] = `${field.title}必须是整数`;
                continue;
              }
            } else if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw) || !Number.isFinite(numeric)) {
              errors[key] = `${field.title}必须是有效的数字`;
              continue;
            }
            const hasMin = typeof field.minimum === 'number';
            const hasMax = typeof field.maximum === 'number';
            if (hasMin && hasMax && (numeric < field.minimum! || numeric > field.maximum!)) {
              errors[key] = `${field.title}需在 ${field.minimum} 到 ${field.maximum} 之间`;
            } else if (hasMin && numeric < field.minimum!) {
              errors[key] = `${field.title}不能小于 ${field.minimum}`;
            } else if (hasMax && numeric > field.maximum!) {
              errors[key] = `${field.title}不能大于 ${field.maximum}`;
            } else if (typeof field.exclusiveMinimum === 'number' && numeric <= field.exclusiveMinimum) {
              errors[key] = `${field.title}必须大于 ${field.exclusiveMinimum}`;
            } else if (typeof field.exclusiveMaximum === 'number' && numeric >= field.exclusiveMaximum) {
              errors[key] = `${field.title}必须小于 ${field.exclusiveMaximum}`;
            } else {
              values[key] = numeric;
            }
          }
        }
        if (Object.keys(errors).length > 0) {
          setFieldErrors(errors);
          setFormError('');
          setConflict(false);
          const firstKey = fields.find(([key]) => errors[key])?.[0];
          const control = firstKey ? form.elements.namedItem(firstKey) : null;
          if (control instanceof HTMLElement) control.focus();
          return;
        }
      }
      pendingRef.current = true;
      setPending(true);
      setFormError('');
      setFieldErrors({});
      setConflict(false);
      try {
        if (target) {
          if (isRemoving) {
            await apiPost(url + '/' + encodeURIComponent(target.id) + '/delete', {
              revision: target.revision,
            });
          } else {
            await apiPost(url + '/' + encodeURIComponent(target.id) + '/update', {
              revision: target.revision,
              values,
            });
          }
        } else {
          await apiPost(url, values);
        }
        triggerRef.current = addButtonRef.current;
        dialog.current?.close();
        setQuery(prev => ({
          ...prev,
          tick: prev.tick + 1,
          page: !target
            ? 1
            : isRemoving && result.items.length === 1
              ? Math.max(1, prev.page - 1)
              : prev.page,
        }));
      } catch (caught) {
        const described = describeFailure(caught, fields);
        setFieldErrors(described.fieldErrors);
        setFormError(described.formError);
        setConflict(described.conflict);
        pendingFocusRef.current = Object.keys(described.fieldErrors).length > 0
          ? { fieldKey: fields.find(([key]) => described.fieldErrors[key])?.[0] }
          : {};
      } finally {
        pendingRef.current = false;
        setPending(false);
      }
    }

    return <section className="ains-records" aria-label={title}>
      <header>
        <h2>{title}</h2>
        <button ref={addButtonRef} type="button" className="primary" onClick={event => open(null, false, event.currentTarget)}>新增</button>
      </header>
      <form className="search" onSubmit={event => {
        event.preventDefault();
        setQuery({ q: String(new FormData(event.currentTarget).get('q') ?? ''), page: 1, tick: 0 });
      }}>
        <input name="q" aria-label="搜索记录" type="search" maxLength={100} placeholder="搜索记录" />
        <button type="submit">查询</button>
      </form>
      {error ? <div className="records-error" role="alert">
        <span>{error}</span>
        <button type="button" onClick={() => setQuery(prev => ({ ...prev, tick: prev.tick + 1 }))}>重试</button>
      </div> : loading ? <p role="status">加载中…</p> :
        !result.items.length ? <p>{query.q ? '没有匹配记录' : '暂无记录，点击新增创建第一条记录。'}</p> :
          <div className="grid-scroll"><table>
            <thead><tr>{fields.map(([key, field]) => <th key={key}>{field.title}</th>)}<th>操作</th></tr></thead>
            <tbody>{result.items.map(item => <tr key={item.id}>
              {fields.map(([key, field]) => <td key={key} data-label={field.title}>
                <span className="cell-value">{item.values[key] ?? '—'}</span>
              </td>)}
              <td className="actions" data-label="操作">
                <div className="row-actions">
                  <button type="button" onClick={event => open(item, false, event.currentTarget)}>编辑</button>
                  <button type="button" className="danger" onClick={event => open(item, true, event.currentTarget)}>删除</button>
                </div>
              </td>
            </tr>)}</tbody>
          </table></div>}
      <footer>共 {result.total} 条 · 第 {query.page} 页
        <button type="button" disabled={loading || query.page === 1} onClick={() => setQuery({ ...query, page: query.page - 1 })}>上一页</button>
        <button type="button" disabled={loading || query.page * 20 >= result.total} onClick={() => setQuery({ ...query, page: query.page + 1 })}>下一页</button>
      </footer>
      <dialog ref={dialog} aria-labelledby="record-title" onKeyDown={trapFocus} onCancel={event => {
        if (pendingRef.current) event.preventDefault();
      }} onClose={restoreFocus}>
        <form key={formKey} ref={formRef} noValidate aria-busy={pending || undefined} onSubmit={event => {
          event.preventDefault();
          void save(event.currentTarget);
        }}>
          <h3 id="record-title">{removing ? '确认删除记录？' : editing ? '编辑记录' : '新增记录'}</h3>
          {removing ? <section className="record-review" role="group" aria-label="待删除记录">
            <p className="record-review-lead">删除后无法恢复，请核对要删除的记录：</p>
            <dl>{fields.map(([key, field]) => {
              const value = editing?.values[key];
              return <div className="record-review-row" key={key}>
                <dt>{field.title}</dt>
                <dd>{value === undefined || value === '' ? '—' : String(value)}</dd>
              </div>;
            })}</dl>
          </section> : fields.map(([key, field]) => {
            const required = requiredFields.has(key);
            const fieldError = fieldErrors[key];
            const controlId = 'record-field-' + key;
            const errorId = controlId + '-error';
            const defaultValue = editing?.values[key];
            const shared = {
              id: controlId,
              name: key,
              required,
              'aria-invalid': fieldError ? true : undefined,
              'aria-describedby': fieldError ? errorId : undefined,
              defaultValue: defaultValue === undefined ? '' : String(defaultValue),
              disabled: pending,
              onChange: () => clearFieldError(key),
            };
            return <div className="record-field" key={key}>
              <label htmlFor={controlId}>{field.title}{required && ' *'}</label>
              {field.enum ? <select {...shared}>
                <option value="">请选择</option>
                {field.enum.map(value => <option key={value} value={value}>{value}</option>)}
              </select> : <input
                {...shared}
                type="text"
                inputMode={field.type === 'integer' ? 'numeric' : field.type === 'number' ? 'decimal' : undefined}
                autoComplete={field.type === 'string' ? undefined : 'off'}
                minLength={field.minLength}
                maxLength={field.maxLength}
              />}
              {fieldError && <p id={errorId} className="field-error" role="alert">{fieldError}</p>}
            </div>;
          })}
          {formError && <p ref={alertRef} className="form-error" tabIndex={-1} role="alert">
            {formError}
            {conflict && <button type="button" className="conflict-action" disabled={pending} onClick={refreshAfterConflict}>关闭并刷新列表</button>}
          </p>}
          <footer>
            <button type="button" disabled={pending} onClick={() => dialog.current?.close()}>取消</button>
            <button type="submit" className={removing ? 'danger' : 'primary'} disabled={pending} aria-busy={pending || undefined}>
              {removing ? '确认删除' : '保存'}
            </button>
          </footer>
        </form>
      </dialog>
    </section>;
  }

  return { pages: [{ id, title, component: RecordsPage, order: 35 }] };
}
