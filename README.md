# AINS

**AI Native Scaffold** — 一个**可生成、可运行、可验证**的 AI 原生应用开发脚手架：用 JSON 定义页面和流程，把业务代码限制在受控边界内，由平台统一维护流程状态。

适合用来起步内部工具、B 端 SaaS、数据处理/Agent 流水线等「多页面 + 多服务 + 可追踪流程」的应用。

![AI Native Scaffold demo](docs/artifacts/ui-after-submit.png)

> 截图来自仓库内置模板：Amis JSON 页面、自定义 React 组件、流程列表都由同一套平台契约驱动。

## 这个项目解决什么问题

AI 能很快生成代码，但直接让 AI 写完整应用常常会遇到：

- 前端只写正常路径，加载、空数据、错误、禁用、权限等状态缺失；
- 后端每次加需求就多一层 Service/DTO/包装器，代码越来越难维护；
- 流程状态散落在各个服务里，重试、超时、幂等和排查靠人记；
- 页面、接口、事件、流程各说各话，换个实现就要全链路重写。

这个仓库给出一套**能直接跑起来的最小答案**：

- 页面用受限 JSON 描述；模板覆盖不了的交互，通过受控的 React 扩展补足；
- 平台是唯一流程状态机；业务服务只做单步工作并回报结果；
- 前后端通过 JSON Schema / OpenAPI 契约交互；
- 生成的新项目自带契约测试、端到端测试、构建与 CI；
- 模板和规范本身是可复用的资产，不绑定某一种后端语言或基础设施。

## 快速开始

要求：**Node.js >= 24**、**pnpm 10**。

### 1. 运行参考应用

```bash
pnpm install:template
pnpm demo
```

打开 <http://127.0.0.1:8787>。

体验流程：

- 「模板页（Amis JSON）」：填写单号与 URL，启动 `A 抓取 → B 分析 → C 落库` 流程；
- 页面顶部「自定义组件 · 实时状态汇总」：由注册到 Amis 的 React 渲染器实时渲染；
- 「流程时间线（React 扩展页）」：查看定义快照、任务重试和审计事件；
- 业务单号用 `retry-` 开头可演示失败重试，用 `agent-fail-` 开头可演示不可重试失败。

### 2. 创建新项目

```bash
pnpm create:app ../my-app --title "My App"
cd ../my-app
pnpm demo
pnpm verify
```

`pnpm create:app` 会复制 `templates/base`，替换项目名与标题并安装依赖；不会覆盖非空目录。支持 `--name`、`--title`、`--no-install`。

### 3. 验收

```bash
pnpm verify
```

根目录会依次执行：

1. 模板完整验收（TypeScript、12 个流程/API 测试、前端构建、API/Worker E2E、Playwright 浏览器 E2E）；
2. 脚手架 CLI 4 个单元测试；
3. 生成一个全新项目并安装依赖，执行 `pnpm verify:core`。

模板目录内也可单独运行：

```bash
cd templates/base
pnpm verify       # 全量（含浏览器 UI E2E）
pnpm verify:core  # 不含浏览器
```

需要 Chromium 才能跑 `ui:e2e`：先执行 `pnpm exec playwright-core install chromium`，或设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE`。

## 模板包含什么

- **前端**：React + TypeScript + Vite + Amis 6；页面 JSON 由平台 API 下发；支持 Amis 自定义渲染器和整页 React 扩展；
- **后端**：Fastify + Ajv（JSON Schema 校验）；本地用 Node 内置 SQLite 演示持久化；
- **平台状态机**：幂等启动、流程定义版本固定、任务租约、超时扫描、重试退避、输出契约校验、重复/过期回报、取消、审计时间线、多租户隔离；
- **Worker**：独立进程轮询任务，模拟 A 抓取 / B 分析 / C 落库；大对象写对象存储并只传引用；
- **契约**：`templates/base/contracts/` 下有页面 JSON、流程定义、任务/事件/领域 Schema，以及逐字段注释的 `JSON-GUIDE.md`；
- **质量门禁**：测试、E2E、UI E2E、模板 CI、生成项目 CI 都已接好；
- **脚手架 CLI**：`packages/create-ains-app/`（`create-ains-app`），无运行时依赖。

## 工作方式

```text
Web (Amis 页面 JSON + React 扩展)
        │  页面契约 / API 契约
        ▼
平台 API + 流程状态机（唯一状态所有者）
        │  任务 / 回报契约
        ▼
A/B/C Worker（任意语言；只做单步业务并幂等回报）
```

核心约定：

- 页面 JSON 只描述布局、组件和允许的交互；复杂交互走扩展；
- 流程定义只描述步骤、超时、重试和下一步；业务逻辑在 Worker；
- 平台决定流程状态和下一跳，服务不互相直接调用，也不保存「流程走到哪」；
- 跨边界数据用 JSON Schema 约束，大对象传引用；内部领域模型各自维护。

更完整的架构、技术选型和落地路线见 [docs/PLATFORM-BLUEPRINT.md](docs/PLATFORM-BLUEPRINT.md)。

## 契约边界

| 部分 | 性质 | 说明 |
|---|---|---|
| 页面契约 | 稳定边界 | `pageId`、`schemaVersion`、页面 JSON 允许的组件/动作 |
| 扩展契约 | 稳定边界 | manifest、host API 版本、权限、错误边界 |
| API / 租户上下文契约 | 稳定边界 | 请求/响应、错误、幂等、由网关派生租户身份 |
| 流程定义 / 任务回报契约 | 稳定边界 | 步骤、版本、`attempt`、输出 Schema、重试/超时语义 |
| 领域 DTO / 事件契约 | 稳定边界 | 按边界共享 Schema，版本化；大对象引用 |
| 渲染器 / 前端壳 | 可替换 | Amis、自研、RN、DivKit 等需适配页面契约 |
| 后端语言 / 框架 | 可替换 | 只需实现同一 API、错误和幂等语义 |
| Worker / 业务服务 | 可替换、可自定义 | 任意语言和内部实现，遵守任务/回报契约 |
| 数据库 / 队列 / 对象存储 / 身份 / 通知 / 支付 / 模型 | 可替换 | 通过适配器/端口接入，保留隔离与幂等语义 |
| 流程引擎 | 可替换 | Conductor / Temporal 等可换，需映射同一流程语义；平台唯一状态机归属不变 |

完整规则和开发配方见 [docs/SCAFFOLD.md](docs/SCAFFOLD.md)。

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm install:template` | 安装模板依赖 |
| `pnpm demo` | 运行参考应用（8787）；自动清理同端口旧 demo |
| `pnpm dev` | 开发模式：Vite 5173 + API + Worker |
| `pnpm create:app <目录>` | 从模板生成新项目 |
| `pnpm verify:template` | 模板全量验收（含 UI E2E） |
| `pnpm test:scaffold` | CLI 单元测试 |
| `pnpm verify:scaffold` | 生成全新项目、安装并跑核心验收 |
| `pnpm verify` | 以上全部 |

## 仓库结构

```text
.
├── docs/
│   ├── PLATFORM-BLUEPRINT.md       # 架构蓝图：契约、选型、阶段、风险
│   ├── CODE-universal.md           # 契约先行开发规范
│   ├── SCAFFOLD.md                 # 脚手架使用手册
│   ├── VERIFICATION.md             # 验收记录
│   ├── artifacts/                  # 验收截图
│   └── design/                     # 控制台 UI/UX 规范 v2.6 + AntD 附录
├── templates/base/                 # 可运行模板 / 参考应用
│   ├── contracts/                  # JSON Schema、流程定义、Amis 页面 JSON
│   ├── server/src/                 # 平台 API、流程状态机、Worker
│   ├── web/src/                    # Amis 页面 + React 扩展
│   ├── tests/                      # 流程/API 契约测试
│   ├── scripts/                    # demo / E2E / UI E2E
│   └── .github/workflows/ci.yml    # 生成项目自带 CI
├── packages/create-ains-app/  # 脚手架 CLI、测试、生成冒烟
├── .github/workflows/ci.yml        # 仓库 CI
└── package.json
```

## 文档

- [平台蓝图](docs/PLATFORM-BLUEPRINT.md)：为什么这样设计、技术选型、多租户、分阶段路线、风险与门禁
- [脚手架手册](docs/SCAFFOLD.md)：生成、运行、扩展页面/组件/流程、契约边界、CI、排障、生产迁移
- [契约开发规范](docs/CODE-universal.md)：接缝、签名/语义、契约测试、盲实现
- [JSON 导读](templates/base/contracts/JSON-GUIDE.md)：模板里的页面与流程 JSON 逐字段注释
- [UI/UX 规范](docs/design/README.md)：管理后台设计规范 v2.6（含 Ant Design 附录）
- [验收记录](docs/VERIFICATION.md)：本地与 CI 的测试/构建/浏览器验收证据

## 当前边界

这是一个**可运行模板和脚手架**，不是开箱即用的生产平台：

- 模板用 Node 内置 SQLite + 本地状态机，方便零 Docker 验证语义；生产替换为 PostgreSQL + Conductor OSS（备选 Temporal）+ NATS JetStream 等，见蓝图。
- 未包含真实鉴权、支付、通知、外部集成、Tauri 桌面壳和移动端渲染器。
- 当前页面 JSON 是 Amis 方言；如果要让渲染器完全可替换，需按蓝图拆一层薄页面协议，再让 Amis/RN/DivKit 做适配器。
- 生产使用前请核对第三方组件许可（Orkes、Camunda、Zitadel 等）并补充安全、压测与合规审查。

## 仓库历史

这个仓库最初是「设计规范集」，现在定位为 **AI 原生开发脚手架**；原有设计规范仍然保留并继续维护：

- [控制台与管理后台 UI/UX 通用设计规范 v2.6](docs/design/UIUX-design-universal.md)
- [Ant Design 实现附录 v1.2](docs/design/antd-implementation.md)
- 历史版本标签：`uiux-v2.4` … `uiux-v2.6`（旧仓库 `design-guidelines` / `ai-native-scaffold` URL 自动重定向到新仓库）
