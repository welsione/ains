import type { ComponentType } from 'react';
import type { ExtensionDefinition } from './extensions.js';

export interface PageContribution {
  id: string;
  title: string;
  component: ComponentType;
  order?: number;
}

export interface AmisRendererContribution {
  type: string;
  component: ComponentType<never>;
}

export interface FrontendExtensionContribution {
  extension: ExtensionDefinition;
  order?: number;
}

export interface FrontendContribution {
  pages?: PageContribution[];
  extensions?: FrontendExtensionContribution[];
  amisRenderers?: AmisRendererContribution[];
}
