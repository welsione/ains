import { registerRenderer } from 'amis';
import { bindAmisRegistrar, queueAmisRenderers } from './amis-registry.js';
import type { AmisRendererContribution } from './contributions.js';

export function registerAmisRenderers(renderers: AmisRendererContribution[] | undefined): void {
  bindAmisRegistrar((renderer) => {
    registerRenderer({
      type: renderer.type,
      component: renderer.component as never,
    });
  });
  queueAmisRenderers(renderers);
}
