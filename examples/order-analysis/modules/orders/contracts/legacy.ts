// Explicit transitional aliases: old short names map only to the original @1 contracts.
// Do not point these aliases at the highest published version dynamically.
import type {
  AgentAnalyzeV1Input,
  AgentAnalyzeV1Output,
  AnalyzeCompleted,
  BusinessPersistV1Input,
  BusinessPersistV1Output,
  CrawlerFetchV1Input,
  CrawlerFetchV1Output,
  PersistResult,
  RunWorkflowRequest,
  ScrapeCompleted,
  WorkflowInput,
} from '../../../../../.ains/generated/modules/orders/contracts/index.js';

export type CrawlerFetchInput = CrawlerFetchV1Input;
export type CrawlerFetchOutput = CrawlerFetchV1Output;
export type AgentAnalyzeInput = AgentAnalyzeV1Input;
export type AgentAnalyzeOutput = AgentAnalyzeV1Output;
export type BusinessPersistInput = BusinessPersistV1Input;
export type BusinessPersistOutput = BusinessPersistV1Output;
export type { AnalyzeCompleted, PersistResult, RunWorkflowRequest, ScrapeCompleted, WorkflowInput };
