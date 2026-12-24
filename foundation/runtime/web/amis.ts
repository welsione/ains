import { registerRenderer } from 'amis';
import type { AmisRendererContribution } from './contributions.js';

const registered = new Set<string>();

export function registerAmisRenderers(renderers: AmisRendererContribution[] | undefined): void {
  for (const renderer of renderers ?? []) {
    if (registered.has(renderer.type)) continue;
    registered.add(renderer.type);
    registerRenderer({
      type: renderer.type,
      component: renderer.component as never,
    });
  }
}
