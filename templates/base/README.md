# AI 原生交付平台 Demo

> 这是 **AI 原生开发脚手架**的可运行模板 / 参考应用。
> 使用 `pnpm create:app <目录>`（仓库根目录执行）可复制本目录并生成一个新项目。
>
> - 完整方案：[PLATFORM-BLUEPRINT.md](https://github.com/welsione/ai-native-scaffold/blob/main/docs/PLATFORM-BLUEPRINT.md)
> - 契约先行规范：[CODE-universal.md](https://github.com/welsione/ai-native-scaffold/blob/main/docs/CODE-universal.md)
> - UI/UX 规范：[design/README.md](https://github.com/welsione/ai-native-scaffold/blob/main/docs/design/README.md)
> - 脚手架使用：[SCAFFOLD.md](https://github.com/welsione/ai-native-scaffold/blob/main/docs/SCAFFOLD.md)
> - JSON 导读：[contracts/JSON-GUIDE.md](contracts/JSON-GUIDE.md)

## 这个模板演示什么

- **Amis JSON 模板页**：页面 Schema 由平台接口 `/api/pages/processes` 下发，渲染表单与列表；无需手写页面组件。
- **Amis 内自定义组件**：页面 JSON 中的 `process-state-summary` 不是 Amis 内置组件；前端用 `registerRenderer` 注册 React 渲染器，实时读取 `/api/processes` 显示按状态汇总。
- **前端整页扩展**：`process-timeline` 是编译期注册的 React 扩展，通过扩展清单和类型化 host API 读取流程数据。
- **平台唯一流程状态机**：`server/src/workflow.ts` 实现幂等启动、版本固定、租约、超时、重试、输出契约校验、重复/过期回报处理、取消与审计。
- **业务 Worker**：`server/src/worker.ts` 是独立进程，轮询平台任务并模拟 A 抓取 / B Agent 分析 / C 业务落库；大内容写对象存储目录并只回传引用。
- **多应用上下文**：请求头 `x-tenant-id` / `x-app-id` 模拟网关鉴权后注入的上下文；流程列表、任务轮询、详情、回报全部按租户/应用隔离。
- **契约**：JSON Schema 在 `contracts/schemas/`，页面/流程定义在 `contracts/pages/`、`contracts/workflows/`。

## 运行

需要 Node.js >= 24 与 `pnpm`。

```bash
pnpm install
pnpm demo
```

打开 <http://127.0.0.1:8787>。

- `pnpm demo`：构建前端并启动平台 API + Worker；会先清理同端口上旧的 demo 实例，避免 `EADDRINUSE`。
- `pnpm dev`：Vite（5173，代理 `/api` 到 8787）+ API + Worker。
- 端口被其他程序占用时：`PORT=8788 pnpm demo`。

单独启动：

```bash
pnpm start     # 平台 API（静态前端需已构建）
pnpm worker    # A/B/C Worker
```

## 手动体验

1. 在「模板页（Amis JSON）」填写业务单号与数据源 URL，点「启动流程」。
2. 页面顶部「自定义组件 · 实时状态汇总」由注册的 React 渲染器提供，随状态变化刷新；列表每秒自动刷新。
3. 切到「流程时间线（React 扩展页）」查看步骤、任务 attempt、错误与审计时间线。

业务单号前缀用于演示故障：

| 单号示例 | 行为 |
|---|---|
| `ORD-1001` | 正常 A → B → C 完成 |
| `retry-1002` | A 首次失败（可重试），平台按退避重排 attempt 2，随后完成 |
| `agent-fail-1003` | B 首次失败（不可重试），流程进入 `FAILED` |
| 重复提交相同单号 | 返回同一 `processId`，`idempotent: true` |

## 验收

```bash
pnpm verify       # 完整：typecheck + 单测 + 构建 + API/Worker E2E + 浏览器 UI E2E
pnpm verify:core  # 不含浏览器：typecheck + 单测 + 构建 + API/Worker E2E
```

说明：

- `e2e` / `ui:e2e` 默认使用独立端口 `8799` 和临时数据目录，不会影响正在运行的 `pnpm demo`；可用 `E2E_PORT` 覆盖。
- `ui:e2e` 使用本机 Chromium（Playwright cache 或系统 Chrome）；可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chrome` 覆盖。
- `pnpm verify:core` 可在无浏览器环境运行，供脚手架生成测试与 CI 的基础校验使用。
- 参考验收证据：[docs/VERIFICATION.md](https://github.com/welsione/ai-native-scaffold/blob/main/docs/VERIFICATION.md) 与仓库 `docs/artifacts/` 截图。

## 契约与职责

| 边界 | 文件 | 说明 |
|---|---|---|
| 页面契约 | `contracts/pages/processes.page.v1.json` | Amis JSON 模板页；`GET /api/pages/:pageId` 下发 |
| 扩展契约 | `contracts/schemas/extension-manifest.schema.json`、`web/src/extensions/registry.tsx` | manifest + host API 版本 + 权限 |
| API 契约 | `contracts/schemas/run-workflow-request.schema.json`、`server/src/server.ts` | 流程启动/查询/取消、统一响应 envelope |
| 流程定义 | `contracts/workflows/scrape-analyze-persist.v1.json` | 版本、步骤、`timeoutMs`、重试、`next`、`outputSchema` |
| 任务/回报 | `contracts/schemas/task-report.schema.json` | `attempt`、输出校验、重复/过期回报语义 |
| 领域数据 | `contracts/schemas/*-completed.json`、`persist-result.schema.json` | 按边界共享、契约测试/输出校验、大对象传引用 |
| 事件契约 | `contracts/schemas/event-envelope.schema.json` | `eventId/type/schemaVersion/tenantId/appId/processId/traceId` |

## 目录结构

```text
contracts/
  schemas/                 # JSON Schema 契约
  workflows/               # 版本化流程定义 JSON
  pages/                   # Amis 页面 JSON
  JSON-GUIDE.md            # JSON 注释导读
server/src/
  contracts.ts             # Schema 注册/校验、流程定义注册表
  db.ts                    # 本地 SQLite（Node 内置）演示持久化
  workflow.ts              # 平台唯一流程状态机
  server.ts                # Fastify 平台 API / 静态资源
  worker.ts                # A/B/C Worker（轮询任务并回报）
web/src/
  App.tsx / api.ts
  pages/AmisPage.tsx       # 从平台拉取 Amis JSON 并渲染
  extensions/              # 扩展注册表 + 流程时间线扩展
  extensions/amis/         # Amis registerRenderer 自定义组件（process-state-summary）
tests/                     # 流程/API 契约测试
scripts/                   # demo 启动 / E2E / UI 验证
data/                      # 运行时数据（已忽略）
artifacts/                 # 本地 UI 测试截图（已忽略）
```

## 生产迁移（见蓝图）

| 模板本地实现 | 生产方案 |
|---|---|
| `WorkflowRuntime`（JSON 定义 + SQLite） | Conductor OSS / Orkes（JSON 工作流 + PostgreSQL + Worker）；备选 Temporal |
| 平台 API 直接处理租户头 | API 网关 + Keycloak/Zitadel 派生上下文 + OpenFGA |
| SQLite | PostgreSQL（多租户 RLS / 独立 schema） |
| 本地任务队列 | Conductor 任务队列 + NATS JetStream 事件 |
| 本地对象存储目录 | S3 兼容对象存储 |
| 模拟 A/B/C Worker | 各语言业务 Worker + Conductor SDK |
| 无通知/支付 | Novu / Stripe Connect / Adyen / 微信支付/支付宝适配器 |
| 无外部可观测 | OpenTelemetry + SigNoz / Grafana |

## 明确未覆盖（这是可运行模板的边界）

- 未接真实 Conductor、PostgreSQL、NATS、Keycloak/Zitadel、OpenFGA、Novu、支付网关与 OTel。
- 未包含桌面 Tauri 壳与移动 Expo 渲染器；蓝图给出共享包与分壳方案。
- 未做生产级鉴权、密钥管理、沙箱、限流、备份恢复、压测与合规审查。
- Amis 页面仅演示模板层；复杂交互展示在 React 扩展页，移动端不应直接承诺复用 Amis DOM 实现。
- 流程定义仅线性步骤 + 条件失败/重试；并行、人工任务、补偿子流程在 Conductor 生产方案中实现。
