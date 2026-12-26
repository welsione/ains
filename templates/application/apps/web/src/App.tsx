import { useEffect, useMemo, useState } from 'react';
import {
  createHostApi,
  type ExtensionDefinition,
  type ExtensionRequestRuleDeclaration,
} from '../../../vendor/ains/foundation/runtime/web/extensions.js';
import type {
  FrontendContribution,
  PageContribution,
} from '../../../vendor/ains/foundation/runtime/web/contributions.js';
import { queueAmisRenderers } from '../../../vendor/ains/foundation/runtime/web/amis-registry.js';
import { modules as webModules } from '../../../.ains/generated/registry/web.js';

interface TabContribution {
  key: string;
  title: string;
  order: number;
  page?: PageContribution;
  extension?: ExtensionDefinition;
  extensionRules?: readonly ExtensionRequestRuleDeclaration[];
}

function contributions(): TabContribution[] {
  const tabs: TabContribution[] = [];
  const modules = webModules as readonly {
    id: string;
    entry: unknown;
    extension?: { requestRules?: readonly ExtensionRequestRuleDeclaration[] };
  }[];
  for (const module of modules) {
    const entry = module.entry as { contribution?: FrontendContribution };
    const contribution = entry.contribution;
    if (!contribution) continue;
    queueAmisRenderers(contribution.amisRenderers);
    for (const [index, page] of (contribution.pages ?? []).entries()) {
      tabs.push({
        key: `page:${module.id}:${page.id}`,
        title: page.title,
        order: page.order ?? 100 + index,
        page,
      });
    }
    for (const [index, item] of (contribution.extensions ?? []).entries()) {
      tabs.push({
        key: `extension:${module.id}:${item.extension.manifest.key}`,
        title: item.extension.manifest.title,
        order: item.order ?? 100 + index,
        extension: item.extension,
        extensionRules: module.extension?.requestRules ?? [],
      });
    }
  }
  return tabs.sort((left, right) => left.order - right.order || left.title.localeCompare(right.title));
}

function tabFromHash(tabs: TabContribution[]): string {
  if (typeof window === 'undefined') return tabs[0]?.key ?? '';
  const hash = window.location.hash.replace(/^#\/?/, '');
  return tabs.some((tab) => tab.key === hash) ? hash : tabs[0]?.key ?? '';
}

export default function App() {
  const tabs = useMemo(contributions, []);
  const [active, setActive] = useState(() => tabFromHash(tabs));

  useEffect(() => {
    const onHashChange = () => setActive(tabFromHash(tabs));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [tabs]);

  const selected = tabs.find((tab) => tab.key === active) ?? tabs[0];
  const PageComponent = selected?.page?.component;
  const ExtensionComponent = selected?.extension?.component;
  const scopedHost = useMemo(
    () => (selected?.extension
      ? createHostApi(selected.extension.manifest, { requestRules: selected.extensionRules ?? [] })
      : null),
    [selected],
  );

  const navigate = (key: string) => {
    if (window.location.hash !== `#${key}`) window.location.hash = key;
    setActive(key);
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            A
          </div>
          <div>
            <strong>__APP_TITLE__</strong>
            <span>契约先行的 AI 原生应用平台</span>
          </div>
        </div>
        <div className="context-pill">
          <span>演示环境</span>
        </div>
      </header>
      <nav className="tabs" aria-label="主导航">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            className={selected?.key === tab.key ? 'tab active' : 'tab'}
            aria-current={selected?.key === tab.key ? 'page' : undefined}
            onClick={() => navigate(tab.key)}
          >
            {tab.title}
          </button>
        ))}
      </nav>
      <main className="content">
        {PageComponent ? <PageComponent /> : null}
        {ExtensionComponent && scopedHost ? (
          <ExtensionComponent host={scopedHost} />
        ) : null}
        {!selected ? <div className="empty-state">暂无已启用的前端模块。</div> : null}
      </main>
    </div>
  );
}
