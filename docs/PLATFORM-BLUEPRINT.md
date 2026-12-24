# AI 原生交付平台蓝图

> 历史设计文档：写于 EA-1 工程架构重构前，文中 `templates/base` 等路径指代 V1.1 参考实现；当前目录与命令以 [ENGINEERING-ARCHITECTURE.md](ENGINEERING-ARCHITECTURE.md) 与 [SCAFFOLD.md](SCAFFOLD.md) 为准。

v1.0 · 2026-12-23 · 配套[可运行模板](../templates/base/) · [脚手架手册](SCAFFOLD.md)

> [第一版设计方案 V1.1](DESIGN-V1.md)汇总[七条设计原则](DESIGN-V1.md#七条设计原则)、[执行方式的选择](DESIGN-V1.md#执行方式的选择)与[八个问题的验收场景](DESIGN-V1.md#八个问题的验收场景)。本蓝图保留技术选型依据与部署建议。模板当前同时保留 v1 兼容流程并默认使用[流程 v2](DESIGN-V1.md#本版设计如何表达依赖)，Demo 已实现能力契约、字段绑定、回执复用与能力目录。

> **第一性原理**：AI 让实现变便宜，人的注意力成为最稀缺资源。
> 所以系统不围绕「怎么把代码写出来」设计，而围绕「怎么把承诺定义清楚、把边界守住、把重复判断沉淀成复利资产」设计。
>
> **一句话架构**：**契约先行 + 平台唯一流程状态机 + 受限 JSON 声明页面与流程 + 成熟组件做底座 + 代码只存在于业务实现和受控扩展里。**

---

## 0. 一页摘要

| 层 | 选择 | 理由 |
|---|---|---|
| Web SaaS / 桌面页面 | **React + TypeScript + Vite + Amis**；桌面用 **Tauri 2** 包同一构建 | Amis（Apache-2.0）是成熟的 JSON 页面引擎；桌面复用 Web，体积小 |
| 移动端 | **Expo / React Native**；共享契约、设计 token、领域逻辑、模板 Schema，不共享 DOM 渲染实现 | 不追求「一套 UI 代码通吃三端」；移动端交互和原生能力更重要 |
| 页面可编程扩展 | **扩展清单 + 类型化宿主 API + 注册表 + ErrorBoundary**；Web 可动态加载，桌面/移动编译期打包 | 模板覆盖不了时必须能写代码，但扩展只能是受控叶子 |
| 平台入口 | **一个平台 API / SDK + 模块化内部** | 对外统一门面，内部按能力拆分，不做一个大泥球基础服务 |
| 工作流 | **Conductor OSS**（企业多租户 RBAC 可评估 Orkes）；代码优先场景的强备选是 **Temporal** | 原生 JSON 工作流定义、版本化、多语言 Worker、长流程、重试/超时/Saga、LLM/MCP 任务 |
| 事件总线 | **NATS JetStream** | accounts 原生多租户隔离、运维轻；大规模流式分析再考虑 Redpanda/Kafka |
| 数据 | **PostgreSQL** + **Valkey/Redis** + **S3 兼容对象存储** | 状态与事务、缓存/限流/锁、大对象引用分离 |
| 身份与授权 | **Keycloak**（Apache-2.0，稳妥）或 **Zitadel**（B2B 多租户更直接，AGPL/商业许可）；细粒度授权 **OpenFGA** | 认证、组织/租户、角色、ReBAC 分层解决 |
| 通知 / 支付 | **Novu**（开源核心，核对商业功能） / **Stripe Connect 或 Adyen for Platforms**（国内走微信/支付宝服务商） | 成熟基础设施，不让业务团队造轮子 |
| 可观测性 | **OpenTelemetry** + SigNoz / Grafana LGTM | 日志、指标、链路统一带 `tenantId/appId/processId/traceId` |
| Demo 本地依赖 | Fastify + Node 内置 SQLite + 本地状态机运行时 | 零 Docker 即可验证全部契约；生产替换为 Conductor/PostgreSQL/NATS/Keycloak |

**非目标**：不做拖拽式低代码设计器、不做通用流程引擎、不做万能集成平台、不做一套 UI 代码强行覆盖 Web+桌面+移动、不在第一阶段上微服务大爆炸。

---

## 1. 第一性原理与复利原理

### 1.1 稀缺性迁移

| 过去 | 现在 | 结果 |
|---|---|---|
| 能写代码的人稀缺 | 生成实现近乎免费 | 代码本身不再是护城河 |
| 需求文档可以模糊，靠开发边写边猜 | 机器会快速生成「看起来合理」的实现 | 说清楚要什么、判断对不对变成瓶颈 |
| 维护靠人读实现 | 人不再逐行读实现 | 契约、测试、评估集成为主要审查对象 |

这直接推出三条设计公理：

1. **契约先行**：先定义接缝、签名、语义、验收，再写实现。JSON 只是载体，Schema + 语义 + 契约测试才是契约。
2. **平台唯一流程状态机**：流程状态、版本、重试、超时、幂等、审计都由平台持有；业务服务只做单步业务并回报。
3. **注意力只放在高杠杆处**：定义问题、设计边界、判断风险、兜住后果；常规实现交给 AI 和成熟组件。

### 1.2 复利原理

复利资产不是「多写了一个服务」，而是**下一次可以原样复用的已验证判断**：

| 资产 | 复利表现 | 存放位置 |
|---|---|---|
| 契约 Schema（页面、API、事件、流程） | 新应用直接生成类型、客户端、校验 | `contracts/` + Git |
| 模板与组件契约 | 新页面只填配置，不重写交互 | 前端模板库 |
| 契约测试 / 失败注入场景 | 换实现不用重写验收 | 测试套件 |
| 设计 token / 状态矩阵 | 三端视觉与交互保持一致 | 设计系统包 |
| 失败目录 / 复盘 | 同类问题不重复发生 | 运行手册 + 回归测试 |
| 评估集 | 模型或提示升级后回归判断 | 独立数据 + CI |

**复利规则**：

- 同一类问题出现 **2 次** → 提炼成模板/契约；出现 **3 次** → 固化进平台或共享包。
- 每次事故/缺陷 → 至少补一条回归测试或一条模板约束；只修实现不算闭环。
- 扩展使用要有理由、有属主、有比例指标；同类自定义模式出现 2～3 次就**升格为模板**。
- 每季度只保留「有人用、有测试、有属主」的资产，过期模板/契约删除或标记弃用。

### 1.3 失控边界

这套架构按完整蓝图一次做完一定会失控。不失控的唯一方式是**分期 + 硬边界**：

- 先做一个应用、一个租户、Web 端、一个流程、三类页面模板。
- 平台先只做身份上下文、流程状态、事件/审计三件事；支付、通知、插件市场后置。
- 平台对外一个 SDK，对内是**模块化单体**；需要独立伸缩时再拆。
- AI 不碰平台核心（流程引擎、鉴权、支付、安全、迁移例外区）。
- 用可量化红线管理：自定义页面占比、契约变更触达、失败注入通过率、每个服务的依赖预算。

---

## 2. 总体架构

```text
┌──────────────────────────── 客户端壳 ────────────────────────────┐
│ Web (React + Amis)     Desktop (Tauri 2 + 同一 Web)               │
│ Mobile (Expo / RN，共享 contracts/tokens/domain/template schema)  │
└───────────────┬───────────────────────────────┬───────────────────┘
                │ 扩展注册表（manifest + host API）│
                ▼                               ▼
        ┌──────────────────────────────────────────────┐
        │ 平台 API / SDK（唯一对外契约）                 │
        │ 租户上下文、API 契约、幂等、鉴权、限流、审计     │
        └───────┬───────────────┬───────────────┬──────┘
                │               │               │
     ┌──────────▼─────┐  ┌──────▼──────┐  ┌────▼──────────┐
     │ 流程状态机      │  │ 事件/任务总线 │  │ 身份/授权      │
     │ Conductor OSS   │  │ NATS JetStream│  │ Keycloak/Zitadel│
     │ (production)    │  │              │  │ + OpenFGA      │
     └───────┬────────┘  └──────┬──────┘  └───────────────┘
             │                  │
   ┌─────────▼─────────┐  ┌─────▼────────────────────────────┐
   │ A 抓取 Worker      │  │ 业务服务 B / C ...              │
   │ Python / TS        │  │ 每个服务拥有自己的数据           │
   └───────────────────┘  └──────────────────────────────────┘
             │
   ┌─────────▼──────────────────────────────────────────────┐
   │ 平台数据面：PostgreSQL / Valkey / 对象存储 / OTel        │
   │ 通知 Novu / 支付适配器 / 外部系统适配器                  │
   └────────────────────────────────────────────────────────┘
```

### 2.1 关键职责

| 组件 | 负责 | 不负责 |
|---|---|---|
| 客户端壳 | 页面渲染、扩展加载、交互状态、用户输入校验 | 流程状态、业务真相、跨服务路由 |
| 页面 JSON / 模板 | 声明布局、组件、数据绑定、允许的动作 | 任意脚本、业务规则执行 |
| 扩展 | 模板无法表达的交互/可视化 | 修改宿主内部状态、直连其他服务 |
| 平台 API / SDK | 租户上下文、契约校验、幂等、鉴权、限流、审计入口 | 具体业务逻辑 |
| 流程状态机 | processId、状态转移、版本固定、超时、重试、取消、补偿 | 业务数据存储、模型推理 |
| 业务服务 | 单个步骤业务、幂等执行、结构化结果/错误 | 保存「流程走到哪」、决定下一跳、直接调其他服务 |
| 事件总线 | 任务/事件传输、多租户主题/账户隔离、回放 | 流程决策 |
| 身份/授权 | 认证、组织/租户、角色、细粒度权限 | 业务流程 |
| 可观测性 | 统一追踪、日志、指标、告警 | 业务状态 |

### 2.2 一次流程的时序

```text
C 端/调用方
  │ POST /api/processes (businessKey + input)
  ▼
平台 API ──校验输入契约、鉴权、幂等检查──▶ 流程引擎
                                              │ 创建 processId，固定流程定义版本
                                              │ 第 1 步入队
                                              ▼
                                        任务队列/总线
                                              │ poll/lease
                                              ▼
                                        A Worker 执行（爬取）
                                              │ report(output/error, attempt)
                                              ▼
                                        流程引擎校验输出契约、决定下一步
                                              │ 第 2 步入队
                                              ▼
                                        B Worker（Agent 分析）→ 回报
                                              ▼
                                        C Worker（业务落库）→ 回报
                                              ▼
                                        流程 COMPLETED，记录完整时间线
```

服务之间不直接决定下一跳。事件可以走总线，但**流程状态转移只由平台执行**。

---

## 3. 契约体系

### 3.1 六类契约

| 契约 | 形态 | 示例 | 守门人 |
|---|---|---|---|
| 页面契约 | 页面 JSON（Amis / 自研薄 Schema） | `processes.page.v2.json` | Page Schema 校验 + E2E |
| 扩展契约 | manifest + 类型化宿主 API | `extension-manifest.json` | 扩展注册表 + 宿主 API 版本 |
| API 契约 | OpenAPI 3.1 + 错误/幂等语义 | `/api/processes` | 生成客户端 + 契约测试 |
| 流程契约 | 版本化 JSON 工作流定义 | `scrape-analyze-persist.v1.json` | 引擎 + Schema + CI |
| 任务/事件契约 | JSON Schema + 事件信封 | `task-report`、`event-envelope` | 平台校验 + 契约测试 |
| 领域数据契约 | 按边界定义的 JSON Schema | `scrape-completed`、`persist-result` | 输出校验 + 版本策略 |

**JSON 只约束形状；语义靠测试守住**：幂等、顺序、超时、错误、空值、副作用、权限，必须写在契约说明并配测试。

### 3.2 页面契约

Web / 桌面使用 **Amis**（Apache-2.0）作为成熟 JSON 页面引擎。Amis 通过 JSON 配置生成页面，内置 120+ 组件，支持 CRUD、表单、详情、图表、向导、事件动作和自定义组件注册。Demo 的 `/api/pages/processes` 返回：

```json
{
  "pageId": "processes",
  "schemaVersion": 1,
  "schema": {
    "type": "page",
    "title": "订单分析",
    "body": ["...Amis schema..."]
  }
}
```

约束：

- **页面 JSON 不放任意脚本/表达式**；默认只允许表单、列表、详情、条件显示、跳转、刷新等声明式动作。
- 页面模板先覆盖 `list` / `form` / `detail` 三类，复杂页走扩展。
- 页面 Schema 单独版本化；模板变更必须跑 E2E 和截图回归。
- **Amis 是 Web 引擎**，移动端由共享的 `template-schema` 语义映射到 RN 渲染器，或移动端使用 DivKit / 独立页面实现；不承诺同一份 Amis JSON 直接跑原生 App。
- 移动端 Amis 只是 Web 响应式适配（根据页面宽度切换），不能替代原生 App。

### 3.3 扩展契约

Amis 支持 `registerRenderer` 自定义组件和事件/动作扩展；Demo 用 React 扩展页演示「模板覆盖不了的交互用代码解决」。扩展必须满足：

```json
{
  "key": "process-timeline",
  "version": "1.0.0",
  "hostApi": "1",
  "title": "任务详情",
  "description": "自定义 React 扩展页，通过类型化 host API 读取平台契约",
  "permissions": ["process:read"]
}
```

宿主给扩展的接口是**稳定契约**，不是内部实现：

```ts
interface ExtensionHostApi {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}
```

规则：

- 扩展清单登记 key/version/宿主 API 版本/权限/属主；版本不兼容直接拒绝加载。
- 宿主用 ErrorBoundary 包裹；扩展失败只降级自己，不白屏。
- 扩展不能修改渲染器、不能直接访问数据库/内部 store、不能绕过平台 API。
- **Web SaaS**：可以按需动态加载已签名/版本化的远程模块，必须配 CSP、完整性校验。
- **桌面 / 移动**：扩展编译期打包，不动态下载执行代码（App Store / Play 审核与安全原因）。
- 第三方/租户上传代码时，必须上沙箱（服务端隔离执行、iframe/Worker 仅用于 UI 且仍校验权限）；内部团队扩展可用较薄隔离。
- 扩展治理：理由、属主、使用比例、API 破坏性变更记录；同类扩展出现 2～3 次就升格为模板。

### 3.4 API 契约

- 使用 **OpenAPI 3.1** 描述 HTTP 接口；客户端与类型从契约生成，不手抄。
- 租户/应用上下文由网关或凭证派生（Demo 用 `x-tenant-id` / `x-app-id` 模拟网关注入）；**永远不信任请求体里的 tenantId**。
- 写接口要求业务键/幂等键；错误结构统一：

```json
{ "status": 1, "code": "STALE_ATTEMPT", "msg": "...", "details": {} }
```

- 语义要写明：错误、可重试性、超时、幂等、空值、顺序、权限。
- Amis 响应使用 `{ status: 0, msg: "ok", data: ... }`；生产 API 也可保留该 envelope 或由适配层转换。

### 3.5 流程定义 JSON

Demo 定义：

```json
{
  "id": "scrape-analyze-persist",
  "version": 1,
  "title": "抓取 → Agent 分析 → 业务落库",
  "inputSchema": "workflow-input",
  "steps": [
    {
      "id": "scrape",
      "task": "scrape",
      "title": "A · 抓取数据",
      "outputSchema": "scrape-completed",
      "timeoutMs": 5000,
      "retry": { "maxAttempts": 2, "backoffMs": 100 },
      "next": "analyze"
    },
    {
      "id": "analyze",
      "task": "analyze",
      "outputSchema": "analyze-completed",
      "next": "persist",
      "timeoutMs": 5000,
      "retry": { "maxAttempts": 2, "backoffMs": 100 }
    },
    {
      "id": "persist",
      "task": "persist",
      "outputSchema": "persist-result",
      "next": null,
      "timeoutMs": 5000,
      "retry": { "maxAttempts": 1, "backoffMs": 0 }
    }
  ]
}
```

规则：

- 流程定义只描述编排：步骤、下一步、超时、重试；**不放脚本、表达式、业务规则**。
- 流程实例启动时**固定定义快照与版本**；运行中的实例不因 JSON 更新而改变；新版本影响新实例。
- v1 模板在流程根节点声明 `inputSchema`，每步按 `task` 路由到 Worker，按 `outputSchema` 校验结果；步骤不支持 `inputSchema`，运行时透传前一步输出。v2 模板默认使用能力 `use`、显式 `input` 字段绑定与发布期校验，具体见 [DESIGN-V1 案例](DESIGN-V1.md#贯穿案例)。
- `maxAttempts` 包含首次执行。v1 的 `persist` 只执行一次；v2 在具备[逻辑操作标识](DESIGN-V1.md#重试与主动重跑)回执复用后设为 2，并把主动重跑识别为新 `businessKey`。
- 条件分支/并行/人工审批等复杂能力优先使用引擎原生能力（Conductor 的 SWITCH / FORK_JOIN / HUMAN / sub-workflow）；不要自创图灵完备 DSL。
- 流程 JSON 变更必须过 JSON Schema、工作流定义校验、契约测试、CI；破坏性变更新增版本。

### 3.6 任务、回报与事件

**平台 → Worker 的任务**：

```json
{
  "id": "task-uuid",
  "processId": "process-uuid",
  "stepId": "scrape",
  "taskType": "scrape",
  "attempt": 1,
  "input": { "orderId": "ORD-1", "sourceUrl": "https://..." },
  "deadlineAt": "2026-12-23T00:00:05.000Z",
  "traceId": "trace-uuid",
  "workflowId": "scrape-analyze-persist",
  "workflowVersion": 1
}
```

**Worker → 平台的回报**：

```json
{
  "attempt": 1,
  "status": "SUCCEEDED",
  "output": { "orderId": "ORD-1", "contentRef": "object://...", "contentHash": "..." }
}
```

失败回报带 `{ code, message, retryable }`。

语义：

- **至少一次投递**；Worker 必须幂等。
- 回报必须带 `attempt`；平台拒绝旧 attempt（409 `STALE_ATTEMPT`）。
- 重复成功回报幂等返回 duplicate，不重复推进流程/不重复写事件。
- 平台校验输出是否符合 `outputSchema`；不合规按契约违规失败并记录审计。
- 重试采用指数退避；超时由平台扫描租约到期并触发失败/重试。
- 大 payload（爬取 HTML、Agent 中间产物）写对象存储，任务与事件只传引用（`contentRef` / `analysisRef`）。
- 事件信封：

```json
{
  "eventId": "uuid",
  "type": "task.succeeded",
  "schemaVersion": 1,
  "tenantId": "tenant-a",
  "appId": "app-a",
  "processId": "process-uuid",
  "traceId": "trace-uuid",
  "occurredAt": "2026-12-23T00:00:00.000Z",
  "payload": {}
}
```

### 3.7 DTO 策略

不要每个服务复制一份 DTO，也不要一个 `OrderDTO` 走天下。

| 层 | 归属 | 共享方式 |
|---|---|---|
| 领域模型（内部实体） | 每个服务自己 | 不共享 |
| 持久化模型 | 每个服务自己 | 不共享，禁止当 DTO |
| 边界契约（命令/查询/事件 DTO） | 按边界定义一次 | 共享 Schema/包，生成 TS/Python/Java 类型 |
| 大对象 | 对象存储 | 契约里只传引用 |

同一个业务对象在不同步骤可以有不同的边界契约，这是正常的，不是重复：

```text
ScrapeCompleted  { orderId, sourceUrl, contentRef, contentHash, bytes }
AnalyzeCompleted { orderId, contentRef, analysisRef, summary, score }
PersistResult    { orderId, analysisRef, recordId, persistedAt }
```

- 生产方是契约属主；消费方只依赖生成类型，不读生产方实现。
- 变更时按[兼容性检查](DESIGN-V1.md#兼容性检查)验证新旧双方。旧接收方可能拒绝新增可选字段。破坏性变更新增版本或路径，语义变化同步更新说明与契约测试。
- 不同意图（Create/Update/Query/Event）按需分开定义，按[业务能力组织 DTO](DESIGN-V1.md#数据契约的组织方式)。
- 生产流程上下文保留调度、恢复和字段绑定所需的数据及受控引用。每步只获授权输入，业务事实仍由[权威写入方](DESIGN-V1.md#业务数据所有权)维护。

---

## 4. 后端平台方案

### 4.1 形态：一个门面，多个能力

对外：一个 Platform API / SDK（认证、租户、限流、契约校验、工作流入口、页面 Schema 出口统一）。
对内：模块化拆分，故障域/伸缩/合规不同：

- 平台控制面（API Gateway / SDK / 租户与应用注册 / 页面 Schema / 流程定义注册）
- 工作流引擎（Conductor OSS / Orkes）
- 消息/事件（NATS JetStream）
- 身份（Keycloak / Zitadel）与授权（OpenFGA）
- 领域网关（通知 Novu、支付适配器、外部集成适配器）
- 数据（PostgreSQL、Valkey、S3）
- 可观测（OTel + SigNoz/Grafana）

**不要**把这些塞进一个进程成一个超级服务；也不要在 MVP 阶段拆成十几个微服务。

### 4.2 组件选择与备选

| 能力 | 推荐 | 说明 / 备选 |
|---|---|---|
| JSON 流程编排 | **Conductor OSS** | Apache-2.0；版本化 JSON 工作流；多语言 Worker；5 种持久化、6 种消息中间件；Saga、人工任务、LLM/MCP、向量/agent 任务；企业 RBAC/SSO/应用密钥用 Orkes 商业版或平台自建 |
| 代码优先流程 | **Temporal** | 持久化执行和多租户模式成熟（公平队列、按租户队列、按租户 Namespace）；无原生 JSON 工作流 DSL，需自建门面/解释层 |
| BPMN/人工审批 | Camunda 8 | 业务人员建模强；自托管生产需许可；不是 JSON-first 首选 |
| 事件总线 | **NATS JetStream** | accounts 隔离租户主题空间；轻量；大规模流式分析/生态需求再选 Redpanda/Kafka；RabbitMQ 仅工作队列 |
| 数据库 | **PostgreSQL** | 平台状态、租户配置、审计；多租户可先共享库 + tenant_id + RLS，大客户独立 schema/库 |
| 缓存 | **Valkey/Redis** | 缓存、限流、锁；不是唯一状态存储 |
| 对象存储 | S3 兼容（云 S3 / MinIO） | 爬取结果、Agent 产物、导出；只存引用 |
| 身份 | **Keycloak** 或 **Zitadel** | Keycloak Apache-2.0、协议成熟、已有 Organizations；Zitadel B2B 多租户/组织更直接但 AGPL-3.0，商用评估商业许可 |
| 细粒度授权 | **OpenFGA** | Zanzibar 风格 ReBAC；简单 RBAC 可用 Casbin 库/OPA |
| 通知 | **Novu** | 开源多渠道通知基础设施、统一 API/Inbox；核对许可和企业功能 |
| 支付 | **Stripe Connect / Adyen for Platforms**（国内微信/支付宝服务商） | 独立支付领域服务，管好幂等/回调验签/对账/退款；不造通用支付平台 |
| 外部集成 | API 网关 + 每系统适配器 | n8n/Activepieces 只做内部自动化，不放核心流程路径 |
| 可观测 | **OpenTelemetry** + SigNoz/Grafana | 日志/指标/链路带租户/流程/trace 标识 |
| API 网关 | Kong / Envoy / Traefik 或平台自带 | 认证、限流、租户路由，不放业务逻辑 |

### 4.3 流程运行语义

**状态**：`RUNNING / COMPLETED / FAILED / CANCELLED`；任务：`QUEUED / LEASED / SUCCEEDED / FAILED / TIMED_OUT / CANCELLED`。

必须实现的语义（Demo 已实现并测试）：

1. **幂等启动**：`(tenantId, appId, workflowId, businessKey)` 唯一；相同输入返回同一 processId；同键不同输入返回冲突。
2. **平台唯一转移**：只有平台能把任务从 QUEUED → LEASED → 终态，把流程从 RUNNING → 终态。
3. **版本固定**：启动时保存工作流定义快照；运行中定义更新不影响实例。
4. **租约与超时**：poll 领取任务设置 deadline；平台扫描到期任务，按重试策略重排或失败。
5. **重试与退避**：失败错误可重试且 attempt < maxAttempts 时，生成 attempt+1 新任务，按指数退避；不可重试直接失败流程。
6. **回报校验**：`attempt` 必须匹配；输出必须过 `outputSchema`；违约失败并记录事件。
7. **重复/过期回报**：重复成功返回 duplicate；旧 attempt 返回 409；不重复推进。
8. **取消**：只能取消 RUNNING；排队/租约任务标记取消；后续回报冲突。
9. **审计时间线**：每个状态变化写事件；可完整还原。
10. **大对象引用**：任务/事件不搬运大 payload。

**生产迁移**：将 `WorkflowRuntime` 的语义映射到 Conductor 的 workflow/ task API：
- 流程定义 JSON 注册到 Conductor（versioned definition）。
- Worker 用 Conductor SDK poll 任务并回报；`taskReferenceName` 对应步骤。
- 启动时显式指定已发布的流程定义版本。保存引擎实例标识、关联标识及平台依赖快照，按业务键做幂等查询与唯一约束。另行记录[每次尝试实际使用的代码、配置和模型版本](DESIGN-V1.md#执行版本与模型评估)。
- 超时/重试/退避使用 Conductor task definition 的 timeout/retry policy；仍保留平台侧输出 Schema 校验。
- 多租户用 task domain / 独立队列 / 任务域 + 凭证隔离；需要企业 RBAC/SSO 时评估 Orkes 商业版。
- 平台 API 保留统一 envelope 与契约，不让业务服务感知引擎差异。

### 4.4 多应用与多租户

**身份模型**：`App → Tenant → User`，外加服务身份（Worker/CI）。`tenantId/appId` 由网关/令牌派生，**不信请求体**。

| 层 | MVP（共享） | 进阶（隔离） |
|---|---|---|
| 数据 | 共享 PostgreSQL + `tenant_id` + RLS/强制查询过滤 | 大客户独立 schema / 数据库 / 实例 |
| 事件 | NATS account + subject ACL，或 strict subject 前缀 | 重点客户独立 account/cluster |
| 流程 | Conductor task domain/queue 按租户分；共享集群 | 重点客户独立 Worker 池/集群 |
| 身份 | Keycloak realm/Organizations 或 Zitadel instance/organization | 独立 IdP/实例 |
| 密钥 | 每应用/租户独立凭证；集中密钥管理 | BYOK/客户托管 |
| 限流 | 每租户 API/流程并发/模型配额 | 独立配额与优先级 |
| 审计 | 事件表/审计日志按租户可查询；不可篡改存储 | 独立审计导出 |

硬规则：

- 跨服务只经 API/事件；业务服务各自拥有数据，禁止共享业务表。
- 日志和事件记录可信应用、租户与追踪上下文，涉及流程时关联 `processId`。指标按[资源与故障隔离](DESIGN-V1.md#资源与故障隔离)需要聚合，避免把每个实例标识用作指标标签。
- 审计/事件表 append-only；日志不记录支付凭证、模型密钥、密码。
- 平台自身状态和业务数据分离；平台不成为数据湖。

### 4.5 可靠性与安全

- **Outbox**：业务服务写本地事务 + outbox 后再发事件，避免双写不一致。
- **DLQ / 人工介入**：重试耗尽进入死信/失败态，可查询、可人工重试/取消。
- **卡住流程告警**：按 processId 超时、队列积压、错误率告警。
- **SLO/备份**：平台状态库定期备份与恢复演练；引擎/消息/身份分别定义可用性预算。
- **安全**：OIDC/OAuth2；最小权限；服务间 mTLS/签名；密钥定期轮换；扩展/租户代码沙箱；依赖与镜像扫描。
- **合规例外**：安全、并发、金额、数据迁移仍需人读实现；不能只靠契约证明。

---

## 5. 前端方案

### 5.1 技术选择

| 端 | 推荐 | 备注 |
|---|---|---|
| Web SaaS | React 18/19 + TypeScript + Vite + **Amis** | 后台/控制台 JSON 页面；公开营销页可单独 Next.js；Vite SPA 利于 Tauri 与快速迭代 |
| 桌面 | **Tauri 2** 包同一 Web 构建 | 小体积、低内存、系统 WebView；需要重型 Node 原生模块时才考虑 Electron；测试目标系统 WebView 兼容性 |
| 移动 | **Expo + React Native** | 与 Web 共享 contracts/design tokens/domain/template schema；不共享 DOM 渲染实现；若移动只是附属内部功能可用 Capacitor 包 Web |
| 跨端统一 UI（备选） | Flutter | 移动/桌面/Web 单 UI 代码；但 Web/SaaS 生态、扩展生态、AI 代码生成熟悉度需权衡；不是默认选型 |
| 统一 JSON SDUI（评估） | DivKit | Apache-2.0，JSON 布局，Android/iOS/Web 客户端；适合移动端动态布局；不是完整 B 端表单/CRUD 低代码平台，需要自管下发/版本 |
| 表单专项 | Formily / JSONForms | Formily 支持 React/RN/Vue；JSONForms 基于 JSON Schema；偏表单，不等于整页低代码 |

### 5.2 页面分层与扩展层级

1. **模板页**：列表 / 表单 / 详情 / 看板（后续）；JSON 配置。
2. **模板插槽 / 自定义组件 / 自定义动作**：仍由宿主提供导航、权限、壳子、数据服务。
3. **自定义页面扩展**：整页 React 组件（Demo 的流程时间线），编译期注册或 SaaS 受控动态加载。
4. **外部微应用**：独立部署/隔离需求最后才考虑。

优先停在较低层级。自定义页面必须能运行在统一壳、统一鉴权、统一设计 token 下。

### 5.3 前端治理与质量

- **状态矩阵**：每个页面/组件定义 loading / empty / error / disabled / permission / success 及 E2E 用例；不能只做 happy path。
- **Schema 预算**：只暴露有限字段/组件/动作；避免成为 JS 脚本语言的 JSON 翻版。
- **自定义页面预算**：例如目标自定义页面 < 20%、扩展数量可监控；持续上升说明模板缺失，要补模板而非继续加后门。
- **视觉/交互**：遵循仓库中的 `design/UIUX-design-universal.md`；与共享设计 token 对齐。
- **测试**：Playwright 做真实点击/状态验证 + 截图；移动端 Detox/Maestro；桌面 Tauri 冒烟。
- **性能**：Amis 体积大（Demo 构建包含大量按需 chunk）；生产可裁剪组件/按路由懒加载；监控首屏与交互延迟。
- **安全**：扩展 CSP；不渲染未信任 HTML；权限由后端校验；动态加载内容版本化/签名。

### 5.4 为什么选 Amis 而不是自研薄渲染器

- Amis 成熟、组件丰富、CRUD/表单/事件/动作开箱可用，能显著减少开发量。
- 自研薄渲染器只有在需要跨端 UI 一致性、严格设计系统、深度扩展隔离、模板 DSL 可控性时才值得；成本是自研一个小型低代码平台。
- 结论：**Web/桌面先用 Amis**；移动端按需独立渲染器/DivKit；自研渲染器作为有明确缺口的备选，而不是起点。

---

## 6. AI 协作规则

> **工程重构先行**　按 [EA-1 目录与依赖设计](ENGINEERING-ARCHITECTURE.md)和 [R0～R7 重构任务书](ai/REFACTOR.md)在本地迁移现有代码、构建、模板与工具。允许调整跨模块路径并保留原行为，过程不启动 V1.2，不接入生产环境。事务、权限和数据兼容边界在合入前复核。

> **V1.2 本地模板例外**　[连续开发任务](ai/V1.2.md)允许 AI 在模板内按已列明的本地范围完成实现和隔离测试，按阶段自动推进。下述单卡分工与实现限制仍适用于其他任务。真实身份、生产数据、密钥和部署不在本次范围内，敏感实现合入前须人工复核。

### 6.1 分工

| 任务 | 执行者 | 说明 |
|---|---|---|
| 领域/问题定义、风险判断、平台边界 | 人（或强模型辅助） | 不外包 |
| 架构、契约、页面 Schema、流程定义评审 | 人 + 模型辅助 | 人签字 |
| 页面 JSON、业务 Handler、单测、局部修复 | AI（如 flash） | 有模板/契约/测试约束 |
| 安全、并发、金额、迁移、权限核心 | 人 | 例外区必须读实现 |
| 平台引擎/身份/支付核心 | 人 | 禁止 AI 直接生成/修改 |
| 扩展定制页面 | 人/强模型 + 测试 | 必须过扩展契约和状态矩阵 |

### 6.2 给 AI 的任务包

- 目标：单页/单步骤/单契约；列出允许修改的文件；明确禁止修改的目录/文件。
- 契约和验收：附 JSON Schema、流程定义、状态矩阵、失败场景、可执行测试命令。
- 约束：不得新增依赖/抽象/层；如必须，先停下报告；不得绕过平台 API；不得改契约。
- 输出：小 diff + 运行结果；不贴长篇解释。
- 一轮一页/一状态/一接口；用失败测试和截图驱动修复，不追求一轮完成整模块。

### 6.3 禁止

- AI 修改流程引擎、鉴权、支付、密钥、迁移脚本、安全策略。
- AI 自创 DSL 关键字/表达式或扩大页面 JSON 能力。
- AI 在业务服务中直接连其他服务 DB/Redis/MQ 绕过平台。
- 无契约/无测试的新增抽象。

---

## 7. 技术栈与工程基线

### 7.1 推荐组合

| 层 | 基线 |
|---|---|
| 前端 | React + TypeScript + Vite；Amis；TanStack Query/Table（自定义扩展按需）；React Hook Form + Zod（表单扩展/非 Amis 页面） |
| 桌面 | Tauri 2（同一 Web 构建） |
| 移动 | Expo / React Native；共享 `contracts`、`design-tokens`、`domain`、`template-schema` 包 |
| 平台/业务服务 | TypeScript + Fastify/NestJS（Demo 用 Fastify 保持轻量）；Python FastAPI + Conductor SDK 做爬取/Agent Worker |
| 契约 | OpenAPI 3.1 + JSON Schema + CloudEvents；生成 TS/Python/Java 客户端 |
| 流程 | Conductor OSS；备选 Temporal / Orkes |
| 事件 | NATS JetStream |
| 数据 | PostgreSQL；Valkey/Redis；S3 兼容对象存储 |
| 身份/授权 | Keycloak 或 Zitadel + OpenFGA |
| 通知/支付 | Novu；Stripe Connect / Adyen for Platforms（地区适配） |
| 可观测 | OpenTelemetry + SigNoz / Grafana LGTM |
| 测试/质量 | Node test + Playwright（Web）+ Detox/Maestro（移动）+ 契约/失败注入 + 架构测试 + 依赖方向检查 |
| 工程 | pnpm workspace + Turborepo；CI：类型检查/单测/契约测试/E2E/Schema 校验/依赖审计/密钥扫描 |

### 7.2 CI 门禁

1. 类型检查、lint/format。
2. JSON Schema 校验（页面、API、事件、流程定义）。
3. 契约测试（每个实现过同一套；输入/输出/错误/幂等）。
4. 状态矩阵 E2E（Web Playwright，至少覆盖正常/空/错/权限/禁用）。
5. 架构测试：业务模块不得直接依赖其他服务实现；禁止绕过 SDK。
6. 依赖方向检查、死代码检查、依赖许可检查。
7. 工作流定义 lint：步骤引用、唯一终态、超时/重试策略、版本固定。
8. 安全：密钥扫描、依赖漏洞、镜像/扩展完整性。
9. 变更预算：diff 范围/新依赖/新抽象告警；扩展/契约破坏性变更必须显式标记。

### 7.3 度量指标（复利）

- 模板覆盖率 = 模板页数 / 总页数；自定义页面占比。
- 契约变更触达 = 一个业务变更改动的契约文件数（目标 0～1）。
- 契约变更频率、语义漂移事件数。
- 盲实现提问数（只给契约让 AI 实现时的缺口）。
- 失败注入通过率、契约测试通过率、E2E 稳定率。
- 新应用上线时间、复用资产数、平台依赖数、MTTR。
- 租户隔离测试（跨租户访问必须 404/403）。

---

## 8. 分阶段落地路线

### Phase 0 — 验证骨架（本仓库 Demo）

交付：契约 Schema + 流程定义 + 本地状态机运行时 + Amis 页面 + React 扩展 + 测试。
出口标准：`pnpm verify` 通过；正常/重试/失败/超时/重复回报/租户隔离均有证据；页面可通过 JSON 渲染并启动真实流程。

### Phase 1 — 单应用 MVP（建议 2～4 周，视团队）

- 单应用/单租户（预留 tenant_id/app_id），Web 端 Amis 模板 + 1 个自定义扩展。
- 本地状态机适配器 → **Conductor OSS**；PostgreSQL 持久化；NATS JetStream。
- Keycloak（或 Zitadel）接入 OIDC；API 网关派生租户上下文。
- OpenTelemetry 埋点 + 基础看板；错误/卡住流程告警。
- CI 门禁全部生效；1 个真实业务流程上线灰度。

### Phase 2 — 多应用/多租户平台

- 第二应用接入，提取共享平台 SDK；PostgreSQL RLS/租户隔离。
- NATS accounts / Conductor 任务域/队列配额；OpenFGA 细粒度授权。
- 审计导出、租户配额、密钥管理、备份恢复演练。
- 扩展治理：注册表、版本兼容、指标看板；同类扩展升格模板。
- 评估 Orkes 商业版（RBAC/SSO/运维）vs 自建。

### Phase 3 — 多端与商业化

- 桌面 Tauri 2 打包；移动 Expo RN 核心流程；扩展编译期打包。
- Novu 通知；支付适配器（Stripe Connect/Adyen/区域服务商）；外部集成适配器。
- 设计系统/组件包共享；移动端 JSON 映射或 DivKit 评估。
- 评估容量、SLO、成本、许可；按指标决定是否引入 Kafka/Redpanda、Temporal、Zitadel 等。

### 停止/回退规则

- 自定义页面占比持续上升 → 停扩展审批，补模板。
- 流程定义出现条件表达式/业务脚本 → 停，改用引擎原生节点或服务代码。
- 同一平台能力出现第二个实现 → 收敛到契约/适配器，禁止继续复制。
- 新依赖/新服务无法说明故障域与属主 → 不加。

---

## 9. 风险与反模式

| 风险 | 表现 | 对策 |
|---|---|---|
| 范围失控 | 同时建低代码平台+工作流平台+支付+多端 | 分期；先单应用；后置支付/通知/插件市场 |
| DSL 膨胀 | 页面/流程 JSON 变成脚本语言 | 禁止表达式/脚本；复杂逻辑回 Worker；用引擎原生节点 |
| 扩展变后门 | 所有页面都「自定义」 | 比例指标、理由/属主、升格模板、评审 |
| 多租户串数据 | 共享 DB 漏 tenant 过滤 | RLS + 强制上下文 + 跨租户测试 + 独立库选项 |
| 流程分叉 | 服务自己决定下一跳/直接互调 | 平台唯一状态机；服务只回报；架构测试 |
| AI 熵增 | 新增层/依赖/大 diff | 固定脚手架、小切片、scope 限制、CI 预算 |
| 平台运维过重 | 小团队维护多个中间件 | 先成熟托管/单机；按真实规模升级；Orkes/Temporal 等评估 |
| 许可风险 | Camunda 生产许可、Zitadel AGPL、Orkes 企业功能 | 落地前核对许可证与商业条款 |
| 跨端分裂 | 三端各写一套 | 共享 contracts/tokens/domain/schema；渲染器各自实现；E2E 矩阵 |
| 动态代码安全 | 扩展/租户代码越权 | manifest/permissions、沙箱、CSP、签名、审计 |

---

## 10. 模板/参考应用说明与验收

模板位于 [templates/base/](../templates/base/)，既作为可运行参考应用，也是 `create-ains-app` 复制的脚手架模板；用最少外部依赖演示蓝图核心闭环：

- **前端模板层**：Amis 从 `/api/pages/processes` 获取页面 JSON，渲染表单+列表；页面 JSON 内还嵌入了通过 `registerRenderer` 注册的自定义 React 组件 `process-state-summary`（实时状态汇总），验证「模板 + 受控代码扩展」在同一页面组合。
- **前端整页扩展**：React 扩展页 `process-timeline` 展示任务重试和审计时间线。
- **后端**：Fastify 平台 API；本地 `WorkflowRuntime` 实现「平台唯一流程状态机」全部语义；SQLite（Node 内置）仅用于本地演示，生产替换为 PostgreSQL + Conductor。
- **Worker**：独立进程轮询任务，模拟 A 抓取 / B Agent 分析 / C 落库；大内容写对象存储目录并传引用；业务记录写服务自有目录。
- **租户**：`x-tenant-id` / `x-app-id` 模拟网关注入；所有查询/流程/任务按租户和应用隔离。

### 运行

```bash
# 仓库根目录
pnpm install:template
pnpm demo        # 构建前端，启动平台 API + Worker，打开 http://127.0.0.1:8787
# 或开发模式（Vite 5173 + API + Worker）
pnpm dev

# 从模板创建新项目
pnpm create:app ../my-app --title "My App"
```

### 验收

```bash
pnpm verify               # 仓库全量：模板 verify + CLI 单测 + 生成项目冒烟
# 或在模板目录内：
cd templates/base && pnpm verify   # typecheck + 契约/流程单测 + 前端构建 + API/Worker E2E + Playwright UI 验证
```

手动体验：

- 订单号 `ORD-1001`：正常 A→B→C 完成。
- 订单号 `retry-1002`：A 首次失败后自动重试成功。
- 订单号 `agent-fail-1003`：B 不可重试失败，流程进入 FAILED。
- 切换到「任务详情」查看结论、摘要与进度；展开“技术详情”查看流程定义快照、任务尝试与审计事件。
- 相同业务单号重复提交：幂等返回同一 processId。

**Demo 明确模拟/未包含**：真实 Conductor/PostgreSQL/NATS/Keycloak/OpenFGA/Novu/OTel；真实 LLM/爬虫；桌面/移动壳；生产级鉴权/支付/多区域高可用。这些在蓝图对应章节给出替换路径。

### 文件结构

```text
docs/PLATFORM-BLUEPRINT.md
docs/SCAFFOLD.md
templates/base/
  contracts/
    schemas/        # 页面、工作流、任务回报、事件等 JSON Schema
    workflows/      # 版本化工作流定义 JSON
    pages/          # Amis 页面 JSON 契约
    JSON-GUIDE.md   # JSON 字段注释导读
  server/src/
    contracts.ts    # Schema 加载/校验、工作流注册表
    db.ts           # SQLite 演示持久化（生产替换）
    workflow.ts     # 平台唯一流程状态机
    server.ts       # 平台 API + 静态前端
    worker.ts       # A/B/C 模拟 Worker
  web/src/
    pages/AmisPage.tsx
    extensions/     # 扩展注册表 + React 时间线扩展
    extensions/amis/ # registerRenderer 自定义组件 process-state-summary
  tests/            # 流程与 API 契约测试
  scripts/          # demo 启动 / E2E / UI 验证脚本
packages/create-ains-app/  # 脚手架 CLI + 单测 + 生成冒烟
docs/artifacts/     # 验收截图证据（docs/VERIFICATION.md）
```

---

## 11. 决策记录（ADR 摘要）

| 决策 | 选择 | 备选 | 原因 |
|---|---|---|---|
| JSON 页面引擎 | Amis（Web/桌面） | 自研薄渲染器 / Formily / DivKit / NocoBase | 成熟、JSON 原生、可扩展、Apache-2.0；自研成本高；移动另解 |
| 流程引擎 | Conductor OSS | Temporal / Camunda 8 / Step Functions | JSON 定义、API 版本化、多语言 Worker、Agent 任务；Temporal 代码优先备选 |
| 事件总线 | NATS JetStream | Kafka/Redpanda/RabbitMQ | 多租户 accounts 隔离、轻量；大流式再升级 |
| 身份 | Keycloak（或 Zitadel） | Auth0/WorkOS/自研 | Keycloak 许可稳妥；Zitadel B2B 多租户体验更好但 AGPL |
| 授权 | OpenFGA | Casbin/OPA | 关系型多租户权限；简单场景可降级 |
| 跨端 | React+Tauri+Expo | Flutter / Capacitor | 共享核心不共享 UI；Web/桌面复用；移动原生体验 |
| 演示持久化 | Node SQLite | 直接 Postgres | 零依赖本地可跑；生产替换明确 |
| 集成/支付 | 成熟网关/适配器 | 自研万能平台 | 合规/幂等/对账复杂；只做适配层 |

---

## 12. 参考与延伸

- [CODE-universal.md](CODE-universal.md)（契约先行、接缝、契约测试、盲实现）
- [design/UIUX-design-universal.md](design/UIUX-design-universal.md)（管理后台 UI/UX 规范）
- [Amis 官方文档](https://baidu.github.io/amis/) · [Amis GitHub](https://github.com/baidu/amis) · [Amis 移动端](https://baidu.github.io/amis/zh-CN/docs/extend/mobile)
- [DivKit FAQ](https://divkit.tech/docs/en/concepts/faq) · [Tauri 2](https://v2.tauri.app/) · [Expo Docs](https://docs.expo.dev/) · [Flutter supported platforms](https://docs.flutter.dev/reference/supported-platforms)
- [Conductor OSS FAQ](https://docs.conductor-oss.org/devguide/faq.html) · [Conductor versioning](https://docs.conductor-oss.org/devguide/how-tos/Workflows/versioning-workflows.html) · [Conductor best practices](https://docs.conductor-oss.org/devguide/bestpractices.html)
- [Temporal multi-tenant patterns](https://docs.temporal.io/best-practices/multi-tenant-patterns) · [Camunda licensing](https://docs.camunda.io/docs/next/reference/licenses/)
- [NATS accounts & multitenancy](https://docs.nats.io/learn/security/accounts-and-multitenancy)
- [Keycloak Server Administration](https://www.keycloak.org/docs/latest/server_admin/) · [Zitadel licensing FAQs](https://help.zitadel.com/zitadel-licensing-faqs) · [Casbin comparison](https://casbin.apache.org/zh/docs/comparison/)
- [Novu Docs](https://docs.novu.co/platform/what-is-novu) · [Stripe Connect](https://docs.stripe.com/connect) · [OpenTelemetry](https://opentelemetry.io/)
- [Deno: Your Low Code Solution Needs an Escape Hatch](https://deno.com/blog/low-code-needs-an-escape-hatch)

> 版本、许可和产品能力以实际落地时官方文档为准；本蓝图中的版本选择用于本地验证，不替代采购/合规审查。
