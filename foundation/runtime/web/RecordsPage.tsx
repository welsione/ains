import { useEffect, useRef, useState } from 'react';
import { apiGet, apiPost } from './api.js';
import type { FrontendContribution } from './contributions.js';

interface Model {
  'x-ains': { id: string; title: string };
  properties: Record<string, { title: string; type: string; enum?: string[]; minLength?: number; maxLength?: number }>;
  required: string[];
}
interface Item {
  id: string;
  revision: number;
  values: Record<string, string | number>;
}
interface Result { total: number; items: Item[] }

export function recordsPage(model: Model): FrontendContribution {
  const { title, id } = model['x-ains'];
  const url = '/api/records/' + id;
  const fields = Object.entries(model.properties);
  function RecordsPage() {
    const [result, setResult] = useState<Result>({ total: 0, items: [] });
    const [query, setQuery] = useState({ q: '', page: 1, tick: 0 });
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const [loading, setLoading] = useState(true);
    const dialog = useRef<HTMLDialogElement>(null);
    const [editing, setEditing] = useState<Item | null>(null);
    const [removing, setRemoving] = useState(false);
    const [formError, setFormError] = useState('');
    const [formKey, setFormKey] = useState(0);
    useEffect(() => {
      let current = true;
      setLoading(true);
      setError('');
      apiGet<Result>(url + '?page=' + query.page + '&q=' + encodeURIComponent(query.q))
        .then(data => { if (current) setResult(data); })
        .catch(err => { if (current) setError(err.message); })
        .finally(() => { if (current) setLoading(false); });
      return () => { current = false; };
    }, [query]);

    function open(item: Item | null, remove = false) {
      setFormError('');
      setFormKey(key => key + 1);
      setEditing(item);
      setRemoving(remove);
      dialog.current?.showModal();
    }
    async function save(form: HTMLFormElement) {
      if (pending) return;
      setPending(true);
      setFormError('');
      const data = new FormData(form);
      const values: Item['values'] = {};
      for (const [key, field] of fields) {
        const raw = String(data.get(key) ?? '').trim();
        if (raw) values[key] = field.type === 'string' ? raw : Number(raw);
      }
      try {
        if (editing) {
          await apiPost(url + '/' + editing.id + (removing ? '/delete' : '/update'),
            { revision: editing.revision, values });
        } else await apiPost(url, values);
        dialog.current?.close();
        setQuery(prev => ({ ...prev, tick: prev.tick + 1, page: !editing ? 1 :
          removing && result.items.length === 1 ? Math.max(1, prev.page - 1) : prev.page }));
      } catch (err) {
        setFormError(err instanceof Error ? err.message : '保存失败');
      } finally { setPending(false); }
    }
    return <section className="ains-records" aria-label={title}>
      <header><h2>{title}</h2><button className="primary" onClick={() => open(null)}>新增</button></header>
      <form className="search" onSubmit={event => {
        event.preventDefault();
        setQuery({ q: String(new FormData(event.currentTarget).get('q') ?? ''), page: 1, tick: 0 });
      }}>
        <input name="q" aria-label="搜索记录" type="search" maxLength={100} placeholder="搜索记录" />
        <button>查询</button>
      </form>
      {error ? <p role="alert">{error}</p> : loading ? <p role="status">加载中…</p> :
        !result.items.length ? <p>{query.q ? '没有匹配记录' : '暂无记录，点击新增创建第一条记录。'}</p> :
        <div className="grid-scroll"><table>
          <thead><tr>{fields.map(([key, f]) => <th key={key}>{f.title}</th>)}<th>操作</th></tr></thead>
          <tbody>{result.items.map(item => <tr key={item.id}>
            {fields.map(([key]) => <td key={key}>{item.values[key] ?? '—'}</td>)}
            <td><button onClick={() => open(item)}>编辑</button>{' '}
            <button className="danger" onClick={() => open(item, true)}>删除</button></td>
          </tr>)}</tbody>
        </table></div>}
      <footer>共 {result.total} 条 · 第 {query.page} 页
        <button disabled={loading || query.page === 1} onClick={() => setQuery({ ...query, page: query.page - 1 })}>上一页</button>
        <button disabled={loading || query.page * 20 >= result.total} onClick={() => setQuery({ ...query, page: query.page + 1 })}>下一页</button>
      </footer>
      <dialog ref={dialog} aria-labelledby="record-title" onCancel={e => { if (pending) e.preventDefault(); }}>
        <form key={formKey} onSubmit={e => {
          e.preventDefault();
          void save(e.currentTarget);
        }}>
          <h3 id="record-title">{removing ? '确认删除记录？' : editing ? '编辑记录' : '新增记录'}</h3>
          {removing ? <p>{editing?.values[fields[0][0]]} · 删除后无法恢复。</p> : fields.map(([key, field]) => {
            const required = model.required.includes(key);
            const props = { name: key, required, defaultValue: editing?.values[key] ?? '' };
            return <label key={key}>{field.title}{required && ' *'}
              {field.enum ? <select {...props}><option value="">请选择</option>
                {field.enum.map(v => <option key={v}>{v}</option>)}</select> :
                <input {...props} type={field.type === 'string' ? 'text' : 'number'}
                  minLength={field.minLength} maxLength={field.maxLength} step={field.type === 'number' ? 'any' : undefined} />}
            </label>;
          })}
          {formError && <p role="alert">{formError}</p>}
          <footer><button type="button" disabled={pending} onClick={() => dialog.current?.close()}>取消</button>
            <button className={removing ? 'danger' : 'primary'} disabled={pending}>{removing ? '确认删除' : '保存'}</button>
          </footer>
        </form>
      </dialog>
    </section>;
  }
  return { pages: [{ id, title, component: RecordsPage, order: 35 }] };
}
