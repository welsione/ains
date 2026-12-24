import path from 'node:path';
import { ContractRegistry, loadGeneratedModuleAssets } from '../../../foundation/runtime/contracts/index.js';
import {
  WorkflowRegistry,
  loadWorkflowDefinitions,
} from '../../orchestration/backend/public.js';
import {
  CapabilityRegistry,
  buildCatalog,
  searchCatalog,
} from './public.js';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const query = args.filter((arg) => arg !== '--json').join(' ').trim();
const rootDir = path.resolve(process.env.AINS_APP_ROOT ?? process.cwd());
const assets = loadGeneratedModuleAssets(rootDir);
const contracts = new ContractRegistry(assets.schemaDirs);
const capabilities = new CapabilityRegistry(contracts, assets.capabilityDirs);
const workflows = new WorkflowRegistry(
  contracts,
  loadWorkflowDefinitions(contracts, capabilities, assets.workflowDirs),
  capabilities,
);
const catalog = searchCatalog(buildCatalog(capabilities, workflows), query);

if (asJson) {
  console.log(JSON.stringify(catalog, null, 2));
} else {
  console.log(
    `能力 ${catalog.capabilities.length} 个 · 流程版本 ${catalog.workflows.length} 个 · 字段绑定 ${catalog.fieldUsages.length} 条${query ? ` · 查询 "${query}"` : ''}`,
  );
  if (catalog.capabilities.length > 0) {
    console.log('\n能力目录：');
    for (const capability of catalog.capabilities) {
      console.log(`  ${capability.ref}  ${capability.title}  [${capability.status}]`);
      console.log(
        `    输入: ${Object.keys(capability.inputSchema.properties ?? {}).join(', ') || '—'}`,
      );
      console.log(
        `    输出: ${Object.keys(capability.outputSchema.properties ?? {}).join(', ') || '—'}`,
      );
      if (capability.consumers.length > 0) {
        console.log(
          `    使用方: ${capability.consumers.map((item) => `${item.workflowRef}#${item.stepId}`).join(', ')}`,
        );
      }
    }
  }
  if (catalog.fieldUsages.length > 0) {
    console.log('\n字段依赖：');
    for (const usage of catalog.fieldUsages) {
      console.log(`  ${usage.source} → ${usage.target}  (${usage.workflowRef}#${usage.stepId})`);
    }
  }
  if (catalog.workflows.length > 0) {
    console.log('\n流程版本：');
    for (const workflow of catalog.workflows) {
      console.log(
        `  ${workflow.ref}  [${workflow.mode}]  ${workflow.steps.map((step) => `${step.id}:${step.capabilityRef ?? step.taskType ?? 'legacy'}`).join(' → ')}`,
      );
    }
  }
}
