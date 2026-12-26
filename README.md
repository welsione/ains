<p align="center">
  <img src="docs/artifacts/ains.svg" alt="AINS · AI Native Scaffold" width="100%">
</p>

<h1 align="center">AINS · AI 原生模块化应用框架与运行时</h1>

<p align="center">
  契约先行、模块自包含、自动化验收门禁。<br>
  用一份 JSON Schema 驱动类型、表单、列表和 API 校验；用版本化工作流编排后台任务。
</p>

<p align="center">
  <img alt="版本 0.1.0" src="https://img.shields.io/badge/version-0.1.0-0f766e">
  <a href="https://github.com/welsione/ains/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/welsione/ains/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/Node.js-24%2B-237754">
  <img alt="pnpm 10.30.3" src="https://img.shields.io/badge/pnpm-10.30.3-b45e08">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178c6">
  <img alt="单机参考实现" src="https://img.shields.io/badge/runtime-single--node%20reference-334155">
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#受控盲测">受控盲测</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#ai-协作工作流">AI 协作</a> ·
  <a href="#本地控制台">本地控制台</a> ·
  <a href="#服务治理与工作流">服务与工作流</a> ·
  <a href="#仓库结构">仓库结构</a> ·
  <a href="#命令参考">命令参考</a> ·
  <a href="#验证要点">验证要点</a> ·
  <a href="#当前边界与生产路线">当前边界</a> ·
  <a href="#开发文档">开发文档</a>
</p>

---

**AINS（AI Native Scaffold）** 是面向内部工具、业务管理后台和多步骤数据处理应用的 **AI 原生模块化应用框架 / 运行时**。当前版本 **v0.1.0**，交付形态是可在本机跑通的单机参考实现：TypeScript、Fastify、React、Amis，以及 Node 内置 SQLite（`node:sqlite`）。

它要解决的问题很具体：编码助手能很快写出实现，但缺少稳定契约、模块边界和可重复验收时，改动面会扩散，回归成本会回到人身上。AINS 把每个业务模块的契约、页面、路由、Worker 处理器和测试放在同一目录，要求先读模块上下文，再用同一条命令验证改动。

| 你现在得到的 | 你现在还得不到的 |
| --- | --- |
| 可生成、可独立建仓的应用骨架，含 `vendor/ains` 运行包快照 | 生产级 OIDC / SSO、PostgreSQL 与迁移框架 |
| 契约生成、四套 TypeScript 检查、架构导入图审计 | 多实例共享数据库、备份与发布流水线 |
| 同步记录 API、版本化能力与本地流程状态机 | 生产可观测性栈与远程控制台访问 |
| 默认关闭的本机控制台（只读，可显式打开受控管理） | 对已生成应用自动升级 `vendor/ains` |

## 快速开始

### 环境要求

- **Node.js >= 24**
- **pnpm 10.30.3**（仓库 `packageManager` 已锁定）
- **Git**
- 浏览器 UI 验收需要本机 Chrome / Chromium，或执行 `pnpm exec playwright-core install chromium`；也可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指定路径

### 创建第一个独立应用

下面会在仓库外生成「客户工作台」。公开检出不含本地订单示例；`create:app` 在缺少 `examples/order-analysis/modules` 时会按空白业务目录交付。加上 `--no-examples` 可把这一行为写明确。无需外部数据库或模型密钥。

```bash
git clone https://github.com/welsione/ains.git
cd ains
pnpm install --frozen-lockfile

# 首次会自动构建 dist/local-kit，并装入新应用的 vendor/ains
pnpm create:app ../customer-app --title 客户工作台 --no-examples

cd ../customer-app
pnpm create:module customer --title 客户管理
pnpm verify:module customer
pnpm dev
```

启动后打开终端给出的 Vite 地址。默认 Web 为 [http://127.0.0.1:5173](http://127.0.0.1:5173/)，API 为 `http://127.0.0.1:8787`。在「客户管理」中新增一条记录，刷新后再试搜索、编辑和删除。

![生成的客户管理模块，包含查询、新增、编辑、删除和分页操作](docs/artifacts/customer-module.png)

生成后的应用独立维护自身源码与 `vendor/ains` 快照。平台仓库后续更新不会自动改写既有应用。需要同时拉起编译后的 API 与 Worker 时，在应用目录使用 `pnpm demo`（默认 `http://127.0.0.1:8787`）。

## 受控盲测

2026-12-25 做了一轮 **v2 受控 A/B 盲测**：对照臂是 Plain React + Fastify + SQLite，实验臂是 AINS。模型 `deepseek-v4.1-flash`，agent `pi`，4 路并发。3 个任务 × 3 轮 = 每臂 9 次，合计 18 次，人工介入 0。原始汇总文件未纳入本公开分支，下列数字按该轮已核对结果给出。

任务分别是：T1 客户字段扩展与 422 / 浏览器校验；T2 建档规则、枚举与两条业务规则；T3 同名筛选 / 删除复核，并新增 `contacts` 模块。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/artifacts/ab-bench-scorecard-dark.svg">
    <img src="docs/artifacts/ab-bench-scorecard.svg" alt="AINS 与 Plain 的 v2 受控盲测记分卡：功能通过率、首次验收、墙钟时间与改动规模" width="100%">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/artifacts/ab-bench-cost-dark.svg">
    <img src="docs/artifacts/ab-bench-cost.svg" alt="AINS 与 Plain 的平均总 diff 与纯业务代码 diff 对照" width="100%">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/artifacts/ab-bench-elapsed-dark.svg">
    <img src="docs/artifacts/ab-bench-elapsed.svg" alt="AINS 与 Plain 的平均与中位墙钟时间对照，以及 AINS 从 v1 到 v2 的变化" width="100%">
  </picture>
</p>

| 指标（v2 平均） | Plain | AINS | 读数 |
| --- | ---: | ---: | --- |
| 黑盒功能通过率 | 9/9 | 9/9 | 双方越界文件均为 0 |
| 严格首次全量验收 | 9/9 | 8/9 | 见下方口径 |
| 墙钟时间 | 230.3 s（中位 176 s） | 251.0 s（中位 229 s） | 整体接近；AINS 相对 v1 的 425.3 s 下降 41% |
| 总 diff 行数 | 691.8 | 385.6 | AINS 少 44% |
| 纯业务 / 生产代码 diff（`prod`） | 313.0 | 36.7 | AINS 少 88% |
| 内置 `pnpm verify` | 3.2 s | 8.1 s | AINS 门禁更重 |

| 分任务平均（v2） | Plain 耗时 / 总 diff / prod | AINS 耗时 / 总 diff / prod |
| --- | --- | --- |
| T1 字段扩展 | 174.0 s / 341.7 / 102.7 | 215.0 s / 204.7 / 13.0 |
| T2 建档规则 | 156.3 s / 362.3 / 76.7 | 258.3 s / 402.0 / 36.0 |
| T3 同名复核 + `contacts` | 360.7 s（中位 348 s） / 1371.3 / 759.7 | 279.7 s（中位 229 s） / 550.0 / 61.0 |

**口径**

- 严格首次全量验收以第一次 `pnpm verify` 为准。AINS 唯一失败样本是 `ains-t1-r3`：内置 E2E 在 `record-check.mjs:1011` 发生焦点竞态超时，当时检查 16/17。不改代码的独立复检通过 17/17。
- T2 上 AINS 更慢，总 diff 也高于对照臂（402.0 vs 362.3）；业务代码 diff 仍更低（36.0 vs 76.7）。
- T3 上 AINS 平均快 22%，总 diff 少 60%，prod 少 92%。
- AINS 臂从 v1 到 v2：平均耗时 425.3 s → 251.0 s（−41%），平均总 diff 683.2 → 385.6 行（−44%）。
- 这是单机、单模型、18 次运行的对照，用来观察改动面和验收成本，不构成生产吞吐或通用首过率结论。当前交付仍是 v0.1.0 单机参考实现。

## 核心能力

| 维度 | 设计与实现 |
| --- | --- |
| **契约先行** | JSON Schema 是权威来源。生成器写出 TypeScript 类型、表单 / 列表元数据、服务端校验和各端静态注册表。`pnpm check:contracts` 拒绝缺失、过期或被手改的生成物 |
| **模块化硬边界** | 按业务纵向切分。宿主通过静态注册表装配 Web / API / Worker。导入图审计与四套独立 `tsconfig` 阻断前后端误用和跨模块私有导入 |
| **流程与服务治理** | 平台持有唯一流程状态机。能力按 `key@version` 绑定，启动时固定契约摘要。支持租约、重试、策略变更影响预览与审计 |
| **独立应用交付** | `pnpm create:app` 生成独立源码、锁文件、CI 和 `vendor/ains` 运行包，可脱离平台仓库建仓演进 |
| **单模块验收闭环** | `pnpm context <module>` 输出边界，`pnpm verify:module <module>` 重算契约、检查漂移、做类型检查并跑该模块测试 |

## AI 协作工作流

固定的单模块改动顺序：

```text
pnpm context <module>  →  修改权威契约 / 模块代码  →  pnpm generate:contracts  →  pnpm verify:module <module>
```

在刚创建的 `customer-app` 中，可以把下面的任务交给编码助手，或手动执行：

> 先运行 `pnpm context customer`，只修改 `modules/customer`。给客户增加可选的「城市」字段，最多 64 个字符。补上省略字段、64 字符和超长输入的 API 测试。运行 `pnpm generate:contracts` 和 `pnpm verify:module customer`，汇报测试结果。不要改动 `.ains/`、`vendor/` 或已有用户数据。

核心改动是在 `modules/customer/contracts/schemas/customer-input.v1.schema.json` 的 `properties` 中新增一个属性，并保留原有字段：

```json
{
  "city": { "type": "string", "title": "城市", "maxLength": 64 }
}
```

重新生成契约并重启开发服务后，列表与表单会展示「城市」，服务端会拒绝超过 64 字符的输入。公开仓库的 `pnpm verify:public` 会在一次性应用里复现这条字段扩展路径。

新增必填字段、修改已有字段类型或删除字段时，需要单独处理历史数据。生成器不会自动迁移已有记录。详见 [快速开发手册](docs/RAPID-DEVELOPMENT.md)。

## 本地控制台

控制台与业务端隔离，默认关闭，只监听 `127.0.0.1`。在 `customer-app` 中停止开发服务后：

```bash
AINS_CONSOLE_ENABLED=true pnpm dev
```

打开 [http://127.0.0.1:9090/_ains/](http://127.0.0.1:9090/_ains/)，从终端提示的临时凭据文件读取登录令牌。进入「模块」可查看 `customer` 的路由、模型字段与装配状态。

当前交付覆盖 **C0～C8**：默认只读，外加受控管理模式。包括总览、服务 / 能力 / 工作流双向拓扑、任务稳定游标分页与筛选、实例历史定义图、时间窗运行指标、独立只读连接采集，以及受控管理与适配器接入。下图来自装载了订单示例的本地环境；同步 CRUD 模块不会产生后台工作流任务。

![AINS Console 总览，展示已装配模块、在线服务、Worker 和最近执行的流程](docs/artifacts/console-overview.png)

受控管理需要同时设置 `AINS_CONSOLE_MODE=management` 和 `AINS_CONSOLE_IDENTITIES_FILE`。缺少合法身份文件或命令服务时，管理模式启动失败；原查看令牌仍保持只读。部署 / 观测适配器由宿主注入。开发命令默认关闭，生产环境禁止源码写入。控制台身份是本机 JSON 文件加 Bearer 令牌，不是生产 IdP。完整范围与限制见 [控制台实施记录](docs/ai/CONSOLE.md)。

## 服务治理与工作流

资料维护可以直接走同步 API。多步骤串行 / 异步执行、失败重试、超时和结果追踪，应拆成带版本号的能力，由 Worker 按契约领取并回报。

以订单分析为例：抓取步骤接收来源地址，分析步骤接收内容引用，最后一步把分析结果与订单号一起落库。流程启动时固定每一步的能力版本与契约摘要。失败或超时后，可在控制台「任务与执行」中查看尝试次数、租约状态和事件。公开仓库不含订单示例模块；完整示例只存在于本地 `examples/order-analysis`。

| 核心问题 | 负责模块 |
| --- | --- |
| 哪个服务提供该能力版本？当前有哪些实例在线？ | [服务治理](modules/governance/) 维护能力目录、服务视图与任务统计 |
| 哪个实例具备接单资格？超时、取消或重试如何流转？ | [流程编排](modules/orchestration/) 持有会话、租约、调度策略、状态机与审计 |
| Worker 如何心跳、领取任务并幂等回报结果？ | [Worker 运行时](foundation/runtime/worker/) 处理会话心跳、轮询与回报 |

A01～A20 验收记录见 [V1.2 验证记录](docs/ai/V1.2-RESULTS.md)。本地示例中的抓取与分析是模拟实现。

## 仓库结构

```text
ains/
├── apps/                        # 三端运行宿主：server（Fastify）、web（React + Amis）、worker
├── foundation/
│   ├── runtime/                 # 核心原语、契约校验、服务端 / 前端 / Worker 公共运行时
│   ├── console/                 # 独立本地控制台（后端采集、契约、静态前端）
│   ├── development/             # 契约生成器、模块 CLI、脚手架生成器与架构检查
│   └── config/                  # Web / Server / Worker / Test 独立 TypeScript 配置
├── modules/
│   ├── governance/              # 服务治理、能力目录与运行管理页面
│   └── orchestration/           # 唯一流程状态机、会话调度、策略管理与只读观测
├── templates/application/       # create:app 使用的新应用骨架与白名单清单
├── packages/create-ains-app/    # 兼容入口，转发到 foundation/development/scaffold
├── tests/                       # 架构边界、代码生成、集成、E2E 与压测套件
├── scripts/                     # demo.sh、verify-public.sh
├── tools/flash/                 # 探针与阶段验收辅助脚本
├── docs/                        # 架构、契约、UI/UX 规范与阶段验收文档
├── .ains/                       # 自动生成（类型、注册表、清单），可随时重建
└── dist/                        # 编译输出（web / server / worker / local-kit）
```

`examples/` 仅保留在本地，不进入远程仓库。完整 `pnpm verify` 依赖这份可选示例。

## 命令参考

### 生成的应用目录（如 `customer-app`）

| 命令 | 用途 |
| --- | --- |
| `pnpm create:module <id> --title <标题>` | 生成业务模块骨架（契约、前后端入口与测试）并注册 |
| `pnpm context <module>` | 输出单模块上下文，供人工或编码助手定位边界 |
| `pnpm generate:contracts` | 从权威契约生成 `.ains/` 类型、清单与注册表 |
| `pnpm check:contracts` | 只读检查生成物是否缺失、过期或被手改 |
| `pnpm verify:module <module>` | 重算契约、校验漂移、类型检查并执行单模块测试 |
| `pnpm dev` | 启动 Web、API、Worker，并监听契约与模块清单变化 |
| `pnpm demo` | 构建 Web，启动 API 与 Worker（默认 `http://127.0.0.1:8787`） |
| `pnpm verify` | 类型检查、API 测试、Web 构建与浏览器 E2E 验收 |

### 平台仓库：契约、类型与构建

| 命令 | 用途 |
| --- | --- |
| `pnpm generate:contracts` | 从权威契约生成 `.ains/` 类型、清单与各端注册表 |
| `pnpm check:contracts` | 只读重算并检查生成物漂移 |
| `pnpm typecheck` | Web / Server / Worker / Test 四套类型检查 |
| `pnpm test:architecture` | 校验模块清单、导入图边界与资源冲突 |
| `pnpm build` | 构建 `dist/{web,server,worker,local-kit}` |
| `pnpm create:app <dir>` | 在目标目录生成独立应用；可用 `--title`、`--name`、`--no-examples`、`--no-install` |

### 平台仓库：运行与验收

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 启动平台 Web、API、Worker，并监听契约变化 |
| `pnpm demo` | 构建 Web 并启动 API + Worker |
| `pnpm test` | 运行架构、生成、模块与集成测试 |
| `pnpm test:console` | 控制台只读集成测试 |
| `pnpm test:console:ui` | 控制台 Chromium 验收，含管理模式 |
| `pnpm test:console:load` | 10 万条合成任务下的控制台采集开销测量 |
| `pnpm verify:public` | 复现 [公开仓库 CI](.github/workflows/ci.yml)：类型、构建、空白应用创建与控制台验证（需 Bash） |
| `pnpm verify` | 完整回归套件；额外依赖本地 `examples/order-analysis` |

## 验证要点

这些结论都能在本仓库的命令、CI 或阶段记录中核对：

- 公开 CI 在 Ubuntu、Node.js 24 上执行 `pnpm install --frozen-lockfile`、安装 Chromium，然后运行 `pnpm verify:public`。仅当检出中存在 `examples/order-analysis/modules/**/module.json` 时，才追加完整 `pnpm verify`。
- `pnpm verify:public` 会生成空白应用、创建 `customer` / `contacts` 模块、扩展字段、跑应用验收，并检查控制台空白入口。
- 契约漂移由 `pnpm check:contracts` 拦截；模块边界由 `pnpm test:architecture` 与失败夹具覆盖。
- 控制台 C0～C8 的交付范围、本机身份限制和压测方法见 [docs/ai/CONSOLE.md](docs/ai/CONSOLE.md)。V1.2 的 A01～A20 见 [docs/ai/V1.2-RESULTS.md](docs/ai/V1.2-RESULTS.md)。RD2 快速开发验收见 [docs/ai/RD2-RESULTS.md](docs/ai/RD2-RESULTS.md)。
- 上方 A/B 盲测是独立对照实验，不替代仓库内的 `verify:public` / `verify` 门禁。

## 当前边界与生产路线

v0.1.0 是单机参考实现，用来验证契约、模块边界、本地流程状态机和控制台，不是生产平台。

| 现状 | 生产前需要补齐 |
| --- | --- |
| Node 内置同步 SQLite（`node:sqlite`）与本地文件存储；控制台与业务宿主同进程 | PostgreSQL、迁移框架、备份与恢复演练；控制台查询与业务进程分离 |
| 演示环境用 `x-tenant-id` / `x-app-id` 请求头模拟租户与应用；控制台仅回环访问，管理模式依赖本机身份文件 | 真实 OIDC / SSO、细粒度授权、密钥轮换与审计落地 |
| 源码启动默认把数据放在工程 `data/`；编译版 API / Worker 要求部署目录之外的绝对路径 | 部署拓扑、进程守护、配置管理、备份 `DEMO_DB` / `DEMO_WORKER_DB` / `DEMO_DATA_DIR` |
| 本机日志、控制台快照与合成压测 | 指标、链路、告警与远程观测；当前控制台不能直接暴露到公网 |
| 生成应用锁定交付时的 `vendor/ains` 快照 | 明确的运行包升级路径、兼容性检查与回归，避免手工覆盖 |

复用已有数据前，先备份平台库、Worker 回执库与对象目录，并核对 `DEMO_DB`、`DEMO_WORKER_DB`、`DEMO_DATA_DIR`。标准记录模块目前不提供跨记录唯一性、主从表、自动迁移、软删除或生产鉴权。

## 开发文档

| 关注点 | 文档 | 源码入口 |
| --- | --- | --- |
| 创建项目与业务模块 | [脚手架手册](docs/SCAFFOLD.md) · [快速开发手册](docs/RAPID-DEVELOPMENT.md) | [应用模板](templates/application/) · [生成器](foundation/development/generators/) |
| 页面、字段与契约 | [JSON 指南](docs/JSON-GUIDE.md) · [契约规范](docs/CODE-universal.md) | [契约运行时](foundation/runtime/contracts/) |
| 架构边界与运行时 | [工程架构](docs/ENGINEERING-ARCHITECTURE.md) · [服务与能力设计](docs/SERVICE-CAPABILITY-DESIGN.md) | [宿主](apps/) · [公共运行时](foundation/runtime/) · [治理与编排](modules/) |
| 控制台与界面设计 | [控制台设计](docs/CONSOLE-DESIGN.md) · [UI/UX 规范](docs/design/) | [控制台](foundation/console/) |
| 验证与参与开发 | [验收指南](docs/VERIFICATION.md) · [AI 协作指南](docs/ai/README.md) · [平台蓝图](docs/PLATFORM-BLUEPRINT.md) | [测试套件](tests/) · [开发工具](tools/flash/) |
