# 验收记录

> 历史验收记录（V1.1，EA-1 工程架构重构前）。保留原始记录与截图，路径与测试数量仅适用于当时版本；重构后的逐阶段证据见 [REFACTOR-RESULTS.md](ai/REFACTOR-RESULTS.md)，当前命令见根 [README](../README.md)。

日期：2026-12-23（Asia/Shanghai）
环境：macOS / Node v26.11.1 / pnpm 10.30.3 / 本地 Chromium（Playwright cache）

被测对象：`templates/base`（V1.1 Demo 模板）、`packages/create-ains-app`（脚手架 CLI）、生成项目冒烟。命令均在仓库根目录执行。

## 1. 全量验收

```bash
pnpm verify
```

实测退出码：`0`。

| 检查 | 结果 | 证据 |
|---|---|---|
| 生成类型漂移检查 | 通过 | `Generated contract types are up to date (18 types).` |
| TypeScript 严格检查 | 通过 | `tsc --noEmit` 无错误 |
| 模板测试 | 27/27 通过 | `ℹ tests 27 / pass 27 / fail 0` |
| 前端构建 | 通过 | Vite 构建成功（Amis 大 chunk / 依赖内 `eval` 为已知提示） |
| API + Worker E2E | 通过 | 见下方场景 |
| 浏览器 UI E2E | 通过 | `pageErrors=[]`、`consoleErrors=[]`，见下方场景 |
| 脚手架 CLI 测试 | 4/4 通过 | `ℹ tests 4 / pass 4 / fail 0` |
| 生成项目冒烟 | 通过 | `scaffold smoke passed: generated app installs, typechecks, tests, builds and passes API/Worker E2E` |

## 2. 单元/契约测试（27 项）

- `tests/workflow.test.ts`（10）：v1 兼容的正常流转、幂等与跨租户、重试/退避、不可重试失败、输出契约违规、过期/重复回报、超时、取消、版本固定。
- `tests/v2-workflow.test.ts`（7）：
  - A/B/C 只收到显式绑定的最小输入（A 仅 `sourceUrl`，B 仅 `contentRef`，C 不含 `contentRef`）；
  - 省略版本重试固定原版本，显式冲突版本返回 `IDEMPOTENCY_VERSION_CONFLICT`；
  - 跳过分析步骤或绑定错误字段在发布期返回 `422 WORKFLOW_DEFINITION_INVALID` 并给出 `save.input.*` / `analyze.input.*` 精确路径；
  - 声明错误同 `operationId` 重试，未声明错误变为不可重试契约违规；
  - `score=120` 被能力输出契约拒绝且不派发 C；
  - Token 配额按租户/应用隔离，取消释放预留。
- `tests/api.test.ts`（3）：v2 API 最小载荷/版本冲突/目录查询/页面/租户隔离，422 不推进，同步资料 API + Outbox 事件 + 索引重试 + 订单地址快照不创建流程。
- `tests/contracts.test.ts`（3）：页面契约拒绝未登记组件、任意表达式、脚本、非白名单数据源；目录来自权威契约（3 能力、6 条字段绑定）；封闭 Schema 对新增可选字段的双向兼容测试。
- `tests/worker.test.ts`（2）：独立业务记录库同一 `operationId` 重试返回原回执，主动重跑产生新记录且旧记录保持原分析引用，操作冲突不覆盖；能力 Worker 最小载荷、错误码、执行版本与用量。
- `tests/management.test.ts`（2）：服务节点按 owner 聚合能力、无心跳显示等待连接、单能力心跳显示部分在线、全量心跳显示运行中、跨租户心跳隔离；流程管理展示当前/历史版本、三步服务链与实例状态统计。

## 3. API + Worker E2E 实测

`pnpm --dir templates/base e2e`（真实 server + worker，临时端口/数据目录）通过：

| 场景 | 实测结果 |
|---|---|
| 正常流程 | `COMPLETED`；步骤 `fetch:crawler.fetch → analyze:agent.analyze → save:business.persist`；三步入参键分别为 `[sourceUrl]`、`[contentRef]`、`[analysisRef, orderId, score, summary]`；C 记录与分析引用一致 |
| 能力与执行版本 | 任务记录 `implementationVersion=analyzer-1.0.0`、`configVersion=score-rules-v1`、`modelVersion=deterministic-demo-v1`、`promptVersion=summary-prompt-v1`；模型用量 80，预留结算正确 |
| 幂等与版本冲突 | 相同业务键返回同 `processId`（200，`idempotent=true`）；显式指定 v1 冲突返回 409 |
| 抓取可重试失败 | URL `/retry/` 首次 `FAILED`，同 `operationId` 第二次 `SUCCEEDED` |
| 分析不可重试失败 | URL `/agent-fail/` 流程 `FAILED`，`ANALYSIS_REJECTED`，未派发 save |
| 落库回报丢失 | 单号 `report-lost-`：首次落库后故意不回报，任务 `TIMED_OUT`；平台重试后第二次 `SUCCEEDED` 返回相同回执；Worker 业务库中该订单仅 1 条记录，回报引用与持久化内容一致 |
| 主动重新分析 | 同一 `ORD-E2E-1` 使用新业务键 `run-2` 创建新 `processId` 与新记录；该订单共 2 条记录，旧记录仍是旧 `analysisRef` |
| 同步业务与事件 | 资料更新返回 201；`index-fail` 首次订阅 `FAILED`（`SEARCH_INDEX_UNAVAILABLE`）；相同 `requestId` 重放返回 200 且不重复事件；单独重试后 `DELIVERED`；流程总数在同步前后均为 5，未创建流程；修改资料后订单地址快照保持原值 |
| 目录与页面 | `/api/catalog?q=contentRef` 含 `crawler.fetch@1.output.contentRef → agent.analyze@1.input.contentRef`；页面 Schema 含新自定义组件 |

## 4. 浏览器 UI E2E 实测

`pnpm --dir templates/base ui:e2e` 通过，截图在 `docs/artifacts/`：

- `ui-template-initial.png`：订单分析主任务首屏（原始设计系统保留，表单直接可填）；
- `ui-after-submit.png`：提交 `UI-ORD-1` 后列表与一句话活动概览同步更新；主视图只显示中文状态/业务字段；
- `ui-sync-business.png`：客户资料页 `index-fail` 首次同步失败与“重新同步”入口；
- `ui-profile.png`：重新同步成功、订单地址快照保持不变；
- `ui-extension-timeline.png`：任务详情主视图——结论、摘要、评分与三步进度，默认不铺机器值；
- `ui-extension-timeline-tech.png`：展开“技术详情”后的版本快照、执行版本、记录回执与处理记录；
- `ui-capability-catalog.png`：开发工具页的能力说明与字段流向。

断言结果摘要（`ui-check.mjs`）：

```json
{
  "mainHumanTitle": true,
  "noMachineStatusOnMain": true,
  "noMachineIdsOnMain": true,
  "customComponentVisible": true,
  "customRenderer": "process-state-summary",
  "customTotalBefore": 0,
  "customTotal": "1",
  "profilePanelVisible": true,
  "profileProjectionAfterRetry": "UI用户-index-fail",
  "orderSnapshotUnchanged": true,
  "detailHumanOutcome": true,
  "detailMainHidesMachineValues": true,
  "detailTechnicalSnapshot": true,
  "catalogReadable": true,
  "catalogFieldUsageVisible": true,
  "catalogFilteredToOrderId": true,
  "pageErrors": [],
  "consoleErrors": []
}
```

低认知负担检查：主视图不出现内部业务键、processId、workflowVersion、RUNNING/COMPLETED 等机器值；业务键由 `AmisPage` 宿主为每次意图生成并在成功提交后轮换；状态用中文 + 文本/圆点表达；详情页技术信息默认折叠；目录搜索 `orderId` 后只保留相关字段绑定。CSS 保留项目原 `styles.css` 的主题、变量和 Amis 默认外观，只追加新页面所需的局部样式。

## 5. 用户入口与迁移

`pnpm demo` 在 8787 上实际运行过旧版数据目录后重启新版成功：

- 旧实例被同目录 `scripts/demo.sh` 识别并停止；
- `/api/health` 返回 `schema: AINS-V1.1`；
- `/api/context` 同时列出 v1 兼容流程与 v2 能力绑定流程；
- 首页返回 200；`pnpm catalog contentRef` 在终端输出能力和字段依赖。

说明：E2E 使用独立端口 `8799` 与临时数据目录，不污染 `pnpm demo` 的 `data/`；可用 `E2E_PORT` 覆盖。

## 6. 已知边界

- 这是本地参考实现：SQLite、本地状态机、对象存储目录与模拟 Worker，不是 Conductor/PostgreSQL/NATS 生产部署。
- 生产级鉴权、密钥、真实外部支付/通知、桌面/移动壳、多语言 Worker、跨项目评估集与故障压测未在本轮范围。
- `report-lost-`/URL 故障标记属于演示注入；`x-tenant-id`/`x-app-id` 是模拟网关上下文。
- Vite 构建输出 Amis 依赖的 chunk 体积与 `eval` 警告，不视为失败；模板保持 `cssMinify: false` 规避 Amis 6.x 旧 CSS hack 兼容问题。
