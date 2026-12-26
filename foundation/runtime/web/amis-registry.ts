import type { AmisRendererContribution } from './contributions.js';

type AmisRegistrar = (renderer: AmisRendererContribution) => void;

const registered = new Set<string>();
const pending: AmisRendererContribution[] = [];
let registrar: AmisRegistrar | null = null;

export function queueAmisRenderers(renderers: AmisRendererContribution[] | undefined): void {
  for (const renderer of renderers ?? []) {
    if (registered.has(renderer.type)) continue;
    registered.add(renderer.type);
    if (registrar) {
      registrar(renderer);
    } else {
      pending.push(renderer);
    }
  }
}

export function bindAmisRegistrar(impl: AmisRegistrar): void {
  registrar = impl;
  if (pending.length === 0) return;
  const queued = pending.splice(0, pending.length);
  for (const renderer of queued) {
    impl(renderer);
  }
}
