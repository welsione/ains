# 脚手架使用手册

配套蓝图：[PLATFORM-BLUEPRINT.md](PLATFORM-BLUEPRINT.md)
参考实现：[templates/base](../templates/base/)
CLI 源码：[packages/create-ai-native-app](../packages/create-ai-native-app/)

---

## 1. 脚手架包含什么

```text
仓库根目录（脚手架发行物）
├── templates/base/                 # 可运行模板：复制给每个新项目
├── packages/create-ai-native-app/  # 生成 CLI + 单测 + 生成项目冒烟验证
├── docs/                           # 蓝图、规范、手册、验收、设计规范
├── .github/workflows/ci.yml        # 根仓库 CI
└── package.json                    # pnpm create:app / demo / verify
```

**模板本身就是一个可运行的参考应用**：Amis JSON 模板页、Amis 自定义渲染器、整页 React 扩展、平台唯一流程状态机、A/B/C Worker、契约测试、API/Worker E2E、浏览器 UI E2E、CI 全部已经接好。

它不是完整的低代码平台，不是生产中间件发行版；它把**契约边界、扩展点、质量门禁和可替换位置**固定下来，业务和基础设施在其上替换/扩展。

---

## 2. 环境与命令

要求：Node.js >= 24、pnpm 10、Git。
浏览器验证需要本机 Chromium/Chrome 或 Playwright 缓存；无浏览器 CI 使用 `verify:core`。

```bash
# 在脚手架仓库根目录
pnpm install:template     # 安装模板依赖（首次）
pnpm demo                 # 运行模板参考应用：http://127.0.0.1:8787
pnpm verify:template      # 模板全量验收（含 UI E2E）

pnpm create:app ../my-app --title "My App"
# 等价于 node packages/create-ai-native-app/bin/create-ai-native-app.mjs ../my-app --title "My App"

pnpm test:scaffold        # CLI 单元测试
pnpm verify:scaffold      # 生成全新项目 -> 安装 -> typecheck/test/build/API+Worker E2E
pnpm verify               # 以上全部
```

在新项目里：

```bash
pnpm install          # CLI 默认已执行；--no-install 时手动执行
pnpm demo             # 启动 API + Worker + 静态前端（8787）
pnpm dev              # Vite 5173 + API + Worker（开发）
pnpm verify           # 全量验收
pnpm verify:core      # 不含浏览器
```

环境变量见模板 `.env.example`：

| 变量 | 默认 | 作用 |
|---|---|---|
| `PORT` | `8787` | 平台 API / 静态前端端口 |
| `DEMO_DB` | `demo/data/demo.sqlite` | SQLite 文件（生产替换 PostgreSQL） |
| `DEMO_DATA_DIR` | `./data` | 对象存储目录 / 业务记录目录 |
| `PLATFORM_URL` | `http://127.0.0.1:8787` | Worker 回调平台地址 |
| `E2E_PORT` | `8799` | E2E 独立端口，避免占用运行中的 demo |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE` | 自动查找 | 指定 Chrome/Chromium 可执行文件 |

---

## 3. 生成器行为

`create-ai-native-app` 做四件事：

1. 复制 `templates/base`，排除 `node_modules/`、`dist/`、`data/`、`artifacts/`、`.DS_Store`、`VERIFICATION.md`；
2. 把 `package.json` 的 `name` 改为 `--name` 或目标目录名（转小写 kebab-case）；
3. 把 `README.md` 首标题、页面 `<title>`、应用壳品牌标题里的 `AI 原生交付平台 Demo` 替换为 `--title`（默认由包名生成）；
4. 除非 `--no-install`，在目标目录执行 `pnpm install`。

安全与边界：

- 目标目录存在且非空时**拒绝覆盖**，不会删用户文件；
- 只用 Node 内置模块，无生成器运行时依赖；
- 生成结果仍拥有自己的 `pnpm-lock.yaml`、`node_modules`、`.git`（由用户自行 `git init`）；
- 当前 CLI 面向仓库内分发；若未来发布 npm 包，需要将模板随包打包（目前模板在仓库 `templates/base`）。

生成后的验证由 `pnpm verify:scaffold` 执行：临时生成项目 → `pnpm install --frozen-lockfile --prefer-offline` → `pnpm verify:core`，确保新项目不依赖模板原目录也能运行。

---

## 4. 生成项目的结构

```text
my-app/
├── package.json            # 脚本：demo/dev/verify/verify:core
├── pnpm-lock.yaml          # 锁文件
├── .env.example            # 环境变量说明
├── .github/workflows/ci.yml# 新项目自带 CI
├── contracts/
│   ├── schemas/            # JSON Schema 契约（API/任务/事件/DTO）
│   ├── workflows/          # 版本化流程定义 JSON
│   ├── pages/              # Amis 页面 JSON
│   └── JSON-GUIDE.md       # 逐字段注释导读
├── server/src/
│   ├── contracts.ts        # Schema 校验 + 流程定义注册表
│   ├── db.ts               # SQLite 本地适配器
│   ├── workflow.ts         # 平台唯一流程状态机（参考实现）
│   ├── server.ts           # Fastify API 网关 / 静态资源
│   └── worker.ts           # A/B/C Worker
├── web/src/
│   ├── App.tsx             # 页签：Amis 模板页 / React 扩展页
│   ├── api.ts              # 平台 API 客户端 + 子路径 API 前缀
│   ├── pages/AmisPage.tsx  # 拉取页面 JSON，Amis 渲染
│   └── extensions/
│       ├── registry.tsx    # 扩展 manifest + host API + 注册表
│       ├── ProcessTimeline.tsx
│       └── amis/           # registerRenderer 自定义组件
├── tests/
│   ├── workflow.test.ts    # 12 个流程语义测试
│   └── api.test.ts         # API 契约/租户测试
└── scripts/
    ├── demo.sh             # 同端口旧实例自动清理后再启动
    ├── e2e.sh / e2e-check.mjs
    └── ui-e2e.sh / ui-check.mjs
```

---

## 5. 契约边界与自由度（定稿）

### 5.1 契约边界：必须版本化，变更必须通知对方

| 边界 | 固定内容 | 模板落点 | 允许替换什么 |
|---|---|---|---|
| **页面契约** | `pageId`、`schemaVersion`、页面 JSON 允许的组件/字段/动作 | `contracts/pages/*.json`、`GET /api/pages/:pageId` | 渲染器实现、端壳、组件库 |
| **扩展契约** | manifest（key/version/hostApi/permissions/属主）、host API、错误边界 | `extension-manifest.schema.json`、`extensions/registry.tsx` | 扩展 UI/逻辑/样式内部 |
| **API 契约** | 路径、方法、请求/响应、错误结构、幂等键、超时语义 | `/api/processes`、`run-workflow-request` | Fastify/Spring/Go/Python 等 API 实现 |
| **租户上下文契约** | `tenantId`/`appId`/用户身份由网关/令牌派生，不信任请求体；所有查询/任务/事件带上下文 | `x-tenant-id`/`x-app-id`（生产 OIDC claims） | Keycloak/Zitadel/Auth0/WorkOS 等 IdP |
| **流程定义契约** | 流程 `id/version/inputSchema/steps/outputSchema/timeoutMs/retry/next`；启动固定版本 | `contracts/workflows/*.json`、`workflow-definition.schema.json` | 流程引擎实现（需映射语义） |
| **任务/回报契约** | `taskId/processId/stepId/taskType/attempt/input/deadlineAt/traceId`；回报 `attempt/status/output/error` | `/api/tasks/poll`、`/api/tasks/:id/report`、`task-report.schema.json` | Worker 语言、框架、部署；传输实现 |
| **领域数据契约** | 跨边界 DTO JSON Schema、空值、版本、大对象引用 | `workflow-input`、`*-completed`、`persist-result` | 服务内部领域模型/ORM/数据库 |
| **事件契约** | `eventId/type/schemaVersion/tenantId/appId/processId/traceId/occurredAt`、payload Schema；至少一次+幂等 | `event-envelope.schema.json`、审计事件 | NATS/Kafka/RabbitMQ 等总线 |
| **平台状态机语义** | 状态枚举、只由平台转移、幂等启动、租约/超时、重试退避、重复/过期回报、取消、版本固定、审计 | `server/src/workflow.ts` 语义；生产 Conductor | 存储/引擎实现；**不能换掉平台唯一状态机归属** |
| **外部端口契约** | 通知/支付/集成的请求/错误/幂等/回调/对账语义 | 蓝图中的 Novu、Stripe/Adyen、集成适配器 | 具体 Provider/Adapter |

### 5.2 可以任意替换/自定义

- **业务服务 A/B/C**：语言、框架、内部领域模型、数据库、算法、爬虫、Agent、落库实现全部自由；只通过任务/回报、API、事件契约交互，必须幂等并带租户上下文。
- **Worker**：任意语言；轮询/队列消费任意；只要满足 attempt、超时、回报格式、错误 `retryable` 语义。
- **平台 API 实现**：任意语言/框架，只要 OpenAPI/JSON Schema、错误 envelope、幂等和租户语义一致、契约测试通过。
- **流程引擎实现**：Conductor OSS ↔ Orkes ↔ Temporal 等可评估；**不是直接复制 JSON**，需要引擎适配映射，且不能改变平台状态机语义。
- **前端渲染器/端壳**：Amis、自研渲染器、RN、DivKit 等；当前页面 JSON 是 Amis 方言，替换必须兼容该子集，或新增薄页面协议。
- **模板页配置**：只能在允许的字段/动作内配置；不能写任意脚本/表达式；超出走扩展。
- **扩展组件/页面**：任何 React 实现、设计、可视化；必须走 manifest/host API、具备权限与错误隔离；桌面/移动端编译期打包。
- **数据库/队列/缓存/对象存储/部署**：PostgreSQL/SQLite、NATS/Kafka/RabbitMQ、Valkey、S3/MinIO、单体/微服务/云环境；必须保留隔离、幂等、持久化、可观测语义。
- **身份/授权/通知/支付/集成/AI 模型**：Provider 可换；认证/授权/幂等/安全/对账/审计语义不能省；模型放在 Worker 或 AI 网关后。

### 5.3 红线（模板和生成项目都不应突破）

1. 平台是唯一流程状态机；业务服务不能改流程状态或决定下一跳。
2. 契约变更必须版本化；破坏性变更新增版本/路径，不悄悄改语义。
3. 页面/流程 JSON 禁止任意脚本、任意表达式、任意代码。
4. 租户上下文由认证/网关派生，不信任请求体。
5. 业务服务不能绕过平台直连其他服务 DB/缓存/MQ。
6. 大对象（爬取内容、Agent 产物）写对象存储，事件/任务只传引用。
7. 支付、安全、并发、迁移核心必须人审；AI 不得直接改。
8. 任何跨边界 DTO 必须有 Schema、契约测试、版本策略；内部模型不共享。

---

## 6. 扩展开发配方

### 6.1 加一个模板页面

1. 在 `contracts/pages/` 加 `xxx.page.v1.json`，保持 Amis Schema 严格 JSON；说明用 `title` / `description` 字段（不要写 `//` 注释）。
2. 前端通过 `apiPageSchema('xxx')` 拉取并交给 Amis；权限/租户由平台 API 与页面数据源处理。
3. 运行 `pnpm verify:core`，页面 JSON 变更也需同步 UI E2E。

### 6.2 加一个 Amis 自定义组件

1. 在 `web/src/extensions/amis/` 写 React 组件，使用 `registerRenderer({ type: 'xxx', component })` 注册。
2. 页面 JSON 中用 `"type": "xxx"` 引用；组件只依赖平台 API 契约与传入 props。
3. 组件应处理 loading / empty / error / 成功态；在 `ui-check.mjs` 增加断言与截图。

### 6.3 加一个整页扩展

1. 写组件与 `ExtensionManifest`（key/version/hostApi/title/description/permissions）。
2. 在 `extensions/registry.tsx` 注册；宿主只注入类型化 `ExtensionHostApi`，不暴露内部 store。
3. 宿主用错误边界与权限校验；桌面/移动壳应在构建期注册，不动态下载代码。

### 6.4 加/改一个流程

1. 新增版本文件（如 `contracts/workflows/scrape-analyze-persist.v2.json`），不要修改运行中版本；`version` 递增。
2. 涉及新输入/输出时，新增 `contracts/schemas/*.json`，在步骤 `inputSchema/outputSchema` 引用；注册表会校验引用与唯一终态。
3. 在 Worker 增加 `taskType` 处理，输出必须通过 Schema；失败返回 `{code,message,retryable}`。
4. 在 `tests/workflow.test.ts` 加失败注入/幂等/超时用例；`pnpm verify` 通过后发布定义。

### 6.5 新增跨服务 DTO

- 先写 JSON Schema，再写实现与契约测试；按边界共享，内部模型各自维护。
- 变更规则：追加可选字段兼容；破坏性变更新建版本；语义变化必须更新说明 + 契约测试。
- 大对象字段使用 `*Ref` 引用；不要把业务大对象塞进任务/事件。

### 6.6 生产替换路线

按阶段进行（细节见蓝图 §8）：

1. 本地模板验证契约 → 接真实 Conductor OSS（JSON 工作流、Worker SDK）+ PostgreSQL + NATS JetStream。
2. 接 Keycloak/Zitadel（OIDC）+ OpenFGA（细粒度授权）；平台 API 从网关注入租户上下文。
3. 通知 Novu、支付 Stripe Connect/Adyen（或区域服务商）、外部集成适配器。
4. OpenTelemetry + SigNoz/Grafana；CI 增加契约兼容、架构依赖、密钥/漏洞扫描。
5. 桌面 Tauri 2、移动 Expo/RN 独立渲染器，共享 contracts/tokens/domain；扩展编译期打包。

---

## 7. 质量门禁

模板 `pnpm verify` 顺序：

1. `tsc --noEmit`：严格类型检查。
2. `node --import tsx --test tests/*.test.ts`：12 个测试覆盖正常、幂等、跨租户、重试、不可重试失败、契约违约、过期/重复回报、超时、取消、版本固定。
3. `vite build --config web/vite.config.ts`：Amis 前端构建。
4. `scripts/e2e.sh`：真实 server + worker；独立端口 `8799` + 临时数据目录；验证幂等启动、正常流程、重试流程、失败流程、业务记录落盘、页面 Schema。
5. `scripts/ui-e2e.sh`：Playwright 打开真实浏览器：Amis 表单提交、自定义组件 `process-state-summary` 可见并从 0 → 1、React 扩展页时间线/完成态、无 page/console error。

根仓库 `pnpm verify` 还包含：

6. CLI 单元测试（生成、命名、拒绝覆盖、`.github`/契约文件齐全）；
7. 生成冒烟：`pnpm create:app` 到临时目录 → `pnpm install --frozen-lockfile` → `pnpm verify:core`。

CI 位置：

- 根仓库 `.github/workflows/ci.yml`
- 模板/生成项目 `.github/workflows/ci.yml`（随 `create:app` 复制）

---

## 8. 排障

| 现象 | 原因 / 处理 |
|---|---|
| `EADDRINUSE: 127.0.0.1:8787` | 同端口旧 demo 占用。`scripts/demo.sh` 会识别 `platform-demo` 健康检查并自动停止同目录旧实例；若是其他程序，用 `PORT=8788 pnpm demo`。 |
| `verify` 的 UI 步骤失败 | 无可用 Chromium：`pnpm exec playwright-core install chromium`，或设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE`。`verify:core` 不需要浏览器。 |
| 页面能打开但资源 404（子路径部署） | 当前 Vite 构建使用相对 base `./`，API 用运行时子路径前缀；不要把构建 base 改回 `/` 后直接放子路径。 |
| Amis 构建有大 chunk / `eval` 警告 | Amis 及其可选编辑器/图表依赖特性；不是构建失败。生产应裁剪组件、按路由懒加载并做安全评审。 |
| CSS minify 报 `@media ... 0\0` | Amis 6.x 旧 IE hack 与 LightningCSS 冲突；模板设置 `cssMinify: false` 规避。 |
| 生成项目没有 `node_modules` | 用了 `--no-install`；进入项目执行 `pnpm install`。 |
| 生成项目目标已存在且非空 | 生成器拒绝覆盖；换一个空目录或先备份。 |

---

## 9. 演进与维护

- 模板是唯一来源，生成项目复制后独立演进；升级模板时不要反向覆盖业务项目，按契约变更流程合并。
- 新增模板能力顺序：先改 `templates/base` → 更新契约/测试/E2E → 更新 CLI（如需）→ 跑 `pnpm verify` → 更新 docs/VERIFICATION。
- 复利机制：同类模式出现 2 次提炼为模板/契约，出现 3 次固化进共享包/门禁；每次事故补回归测试或契约约束。
- 保留历史：设计规范位于 `docs/design/`，版本标签与旧引用保持；旧 URL 兼容性由当前仓库归属维持。

---

## 10. 当前非目标

- 不做拖拽式低代码设计器、不做通用流程引擎、不做万能集成/支付平台。
- 不把本地 SQLite/Fastify 演示实现当生产平台；生产引擎与基础设施按蓝图替换。
- 不强制一套 UI 代码覆盖 Web/桌面/移动；共享契约/领域/token，渲染器各自实现。
