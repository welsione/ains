![AINS · AI Native Scaffold](docs/artifacts/ains.svg)

<h1 align="center">AINS · 面向 AI 协作的全栈应用脚手架</h1>

<p align="center">
  契约先行、模块自包含、自动化门禁——用一份 JSON Schema 驱动表单、列表和 API 校验，用版本化工作流编排后台任务。
</p>

<p align="center">
  <a href="https://github.com/welsione/ains/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/welsione/ains/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/Node.js-24%2B-237754">
  <img alt="pnpm 10.30.3" src="https://img.shields.io/badge/pnpm-10.30.3-b45e08">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178c6">
</p>

<p align="center">
  <a href="#核心能力">核心能力</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#ai-协作工作流">AI 协作</a> ·
  <a href="#实测数据">实测数据</a> ·
  <a href="#本地控制台">本地控制台</a> ·
  <a href="#服务治理与工作流">服务与工作流</a> ·
  <a href="#仓库结构">仓库结构</a> ·
  <a href="#常用命令">常用命令</a> ·
  <a href="#开发文档">开发文档</a>
</p>

---

**AINS（AI Native Scaffold）** 面向内部工具、业务管理后台与多步骤数据处理应用，基于 TypeScript、Fastify、React、Amis 与 Node 内置 SQLite 构建。

在 AI 参与编码的协作模式下，实现成本下降，**定义清晰的契约边界与可重复的自动化验证**才是关键。AINS 将每个业务模块的契约、前端页面、后端路由、Worker 处理器与测试组织在同一目录下，让开发者和编码助手先读取模块上下文，再通过单条命令验证改动。

## 核心能力

| 维度 | 设计与实现 |
| --- | --- |
| **契约先行** | 以 JSON Schema 作为唯一权威来源，自动生成 TypeScript 类型、表单/列表元数据、服务端校验与各端静态注册表；`check:contracts` 防止生成物遗漏、过期或被手改 |
| **模块化硬边界** | 按业务纵向切分模块，宿主通过静态注册表装配 Web / API / Worker；内置依赖导入图审计与四套独立 `tsconfig`，阻断前后端误用与跨模块私有导入 |
| **流程与服务治理** | 平台持有唯一流程状态机，支持 `key@version` 能力版本绑定、契约摘要校验、租约与重试调度、策略变更影响预览与审计 |
| **独立应用交付** | 通过 `create:app` 生成包含独立源码、锁文件、CI 与 `vendor/ains` 运行包的完整应用，支持脱离平台仓库独立建仓和演进 |

## 快速开始

### 环境要求

- **Node.js >= 24**
- **pnpm 10.30.3**
- **Git**（运行浏览器 UI 验收时额外需要本机 Chrome / Chromium 或通过 `pnpm exec playwright-core install chromium` 安装）

### 创建第一个独立应用

以下命令会在本机创建一个「客户工作台」应用，包含可运行的查询、新增、编辑、删除页面、REST API 以及数据隔离与并发写入测试——无需外部数据库或模型密钥：

```bash
git clone https://github.com/welsione/ains.git
cd ains
pnpm install --frozen-lockfile

# 在仓库外创建独立应用（首次会自动构建 dist/local-kit 并装入 vendor/ains）
pnpm create:app ../customer-app --title 客户工作台 --no-examples

# 进入新应用，生成业务模块、运行验收并启动开发服务
cd ../customer-app
pnpm create:module customer --title 客户管理
pnpm verify:module customer
pnpm dev
```

启动后打开终端显示的 Vite 地址（默认 Web 为 [http://127.0.0.1:5173](http://127.0.0.1:5173/)，API 为 `http://127.0.0.1:8787`），在「客户管理」中新增记录，刷新后测试搜索、编辑与删除。

![生成的客户管理模块，包含查询、新增、编辑、删除和分页操作](docs/artifacts/customer-module.png)

> **说明**：公开仓库不包含本地订单示例，`--no-examples` 会从空白业务目录起步，仅装配平台治理与编排基础能力。生成后的应用独立维护自身源码与 `vendor/ains` 快照，平台仓库的后续更新不会自动改写既有应用。

## AI 协作工作流

AINS 为编码助手设计了固定的单模块改动闭环：

```text
pnpm context <module>  →  修改权威契约/模块代码  →  pnpm generate:contracts  →  pnpm verify:module <module>
```

在刚创建的 `customer-app` 中，可以直接把下面的任务交给 AI 编码助手（或手动执行）：

> 先运行 `pnpm context customer`，只修改 `modules/customer`。给客户增加可选的「城市」字段，最多 64 个字符。补上省略字段、64 字符和超长输入的 API 测试。运行 `pnpm generate:contracts` 和 `pnpm verify:module customer`，汇报测试结果。不要改动 `.ains/`、`vendor/` 或已有用户数据。

核心改动仅需在 `modules/customer/contracts/schemas/customer-input.v1.schema.json` 的 `properties` 中新增一个属性（保留原有字段）：

```json
{
  "city": { "type": "string", "title": "城市", "maxLength": 64 }
}
```

重新生成契约并重启开发服务后，列表与表单会自动展示「城市」字段，服务端 API 会拒绝超过 64 字符的输入。

> 如需新增必填字段、修改已有字段类型或删除字段，请另行处理历史数据迁移；生成器不会自动迁移已有记录。详见[快速开发手册](docs/RAPID-DEVELOPMENT.md)。

## 实测数据

2026-12-25 的受控 A/B 复测（v2，基线 `702c5f5`）：在完成数值输入修复、AMIS 按需打包解耦、验收提速以及内置 `AGENTS.md` / Skills 后，用同一模型（DeepSeek V4.1 Flash）和首轮相同的 3 道盲测题，在 **AINS 应用**与**普通 React + Fastify 工程**上各跑 3 轮（每臂 9 次独立会话，过程人工介入 0 分钟）。每次会话由同一版冻结判定脚本验收：改动范围审计、应用自带 `pnpm verify`、黑盒 API 与真实 Chrome（1440×900 / 375×812）浏览器验收。

![AINS 与普通工程对照计分卡：v2 复测 8 项指标的方向与倍数](docs/artifacts/ab-bench-scorecard.svg)

**怎么读这张图**：左侧是指标与方向（越高 / 越短 / 越少越好），中间是两臂数值，右侧给出 AINS 相对普通工程的结论与倍数（绿色为 AINS 更优，琥珀色为 plain 更优）。
- **优势**：业务代码改动中位数少 2.66 倍（38 vs 101 行；9 次累计 330 vs 2,817 行，少 8.5 倍），总 diff 少 1.27 倍（372 vs 473 行）；新增完整模块任务（T3）快 1.52 倍（229s vs 348s）且总 diff 少 2.64 倍（573 vs 1,513 行）。相比优化前首轮（v1），AINS 会话中位耗时从 408s 降至 229s（降 44%），外部判定从 15.2s 降至 8.2s（降 46%），分叉标准 UI 页从 3/9 降至 0/9，重复手写 E2E 从 4/9 降至 0/9。
- **代价与抖动**：简单改字段/加规则任务（T1/T2）仍慢于普通工程，全部任务中位耗时 229s vs 176s（1.30 倍），外部判定 8.2s vs 4.1s（2.00 倍，因 `pnpm verify` 额外包含契约校验与内置真实浏览器验收）。黑盒功能验收两臂均 9/9 通过、越界文件均 0；严格首次整体验收 AINS 为 8/9（唯一失败的 `ains-t1-r3` 命中内置 `record-check.mjs:1011` 并发抢焦超时，未改源码复判 17/17 通过，现已根因修复并通过 24/24 并发压测）。

**边界**：对照的普通工程已预置记录模块、租户隔离、乐观锁与浏览器验收能力，因此本实验仍衡量「同等起步能力下的收益与开销」。每臂 n=9，仅覆盖标准单表记录模块、保存前业务规则与新增模块；使用合成数据、临时 SQLite 与单一 Chromium 浏览器；耗时含最长约 8 秒轮询误差与 4 路并发负载，不代表复杂主从表、存量数据迁移或生产鉴权场景。

v1→v2 对比、18 次运行明细与并发抖动修复记录见 [RD2 验证记录](docs/ai/RD2-RESULTS.md)，原始数据见 [ab-bench-2026-12-25-v2.json](docs/ai/ab-bench-2026-12-25-v2.json)（首轮见 [ab-bench-2026-12-25.json](docs/ai/ab-bench-2026-12-25.json)），图表由 `node scripts/ab-bench-charts.mjs` 生成。

## 本地控制台

AINS 内置与业务端隔离的本地只读控制台（默认关闭）。在 `customer-app` 中按 `Ctrl+C` 停止开发服务，使用环境变量开启：

```bash
AINS_CONSOLE_ENABLED=true pnpm dev
```

访问 [http://127.0.0.1:9090/_ains/](http://127.0.0.1:9090/_ains/)，从终端提示的临时凭据文件读取登录令牌。进入「模块」即可查看 `customer` 的路由、模型字段与装配状态。

当前控制台已交付 **C0～C8（默认只读 + 受控管理模式）**：总览、服务/能力/工作流双向拓扑、任务稳定游标分页与筛选、实例历史定义图、时间窗运行指标、独立只读连接采集，以及受控管理与适配器接入。下图来自装载了订单示例的本地环境（同步 CRUD 模块不会产生后台工作流任务）：

![AINS Console 总览，展示已装配模块、在线服务、Worker 和最近执行的流程](docs/artifacts/console-overview.png)

> 控制台仅监听 `127.0.0.1` 回环地址，请勿直接暴露到公网。需要受控管理时可设置 `AINS_CONSOLE_MODE=management` 并提供 `AINS_CONSOLE_IDENTITIES_FILE` 指向本机身份文件；没有合法身份文件和命令服务时管理模式会启动失败，原查看令牌仍保持只读。部署/观测适配器由宿主注入，开发命令默认关闭且生产禁止源码写入。完整交付范围与限制见[控制台实施记录](docs/ai/CONSOLE.md)。

## 服务治理与工作流

常规资料维护可以直接使用同步 API；当业务涉及多步骤串行/异步执行、失败重试、超时控制或结果追踪时，可以拆分为带版本号的能力，由 Worker 按契约领取并回报。

以订单分析为例：抓取步骤接收来源地址，分析步骤接收内容引用，最后一步把分析结果与订单号一起落库。流程在启动时固定每一步的能力版本与契约摘要；执行失败或超时后，可在控制台的「任务与执行」中追踪尝试次数、租约状态与完整事件。

| 核心问题 | 负责模块 |
| --- | --- |
| 哪个服务提供该能力版本？当前有哪些实例在线？ | [服务治理](modules/governance/) 维护能力目录、服务视图与任务统计 |
| 哪个实例具备接单资格？超时、取消或重试如何流转？ | [流程编排](modules/orchestration/) 持有会话、租约、调度策略、状态机与审计 |
| Worker 如何心跳、领取任务并幂等回报结果？ | [Worker 运行时](foundation/runtime/worker/) 处理会话心跳、轮询与回报 |

实现细节与 A01～A20 验收记录见 [V1.2 验证记录](docs/ai/V1.2-RESULTS.md)（本地示例中的抓取与分析为模拟实现）。

## 仓库结构

```text
ains/
├── apps/                        # 三端运行宿主：server（Fastify）、web（React + Amis）、worker
├── foundation/
│   ├── runtime/                 # 核心原语、契约校验、服务端/前端/Worker 公共运行时
│   ├── console/                 # 独立本地控制台（后端采集、契约、静态前端）
│   ├── development/             # 契约生成器、模块 CLI、脚手架生成器与架构检查
│   └── config/                  # Web / Server / Worker / Test 独立 TypeScript 配置
├── modules/
│   ├── governance/              # 服务治理、能力目录与运行管理页面
│   └── orchestration/           # 唯一流程状态机、会话调度、策略管理与只读观测
├── templates/application/       # create:app 使用的新应用骨架与白名单清单
├── tests/                       # 架构边界、代码生成、集成、E2E 与压测套件
├── tools/flash/                 # 探针与阶段验收辅助脚本
├── docs/                        # 架构、契约、UI/UX 规范与阶段验收文档
├── .ains/                       # 自动生成（类型、注册表、清单），可随时重建
└── dist/                        # 编译输出（web / server / worker / local-kit）
```

## 常用命令

### 在生成的应用目录中（如 `customer-app`）

| 命令 | 用途 |
| --- | --- |
| `pnpm create:module <id> --title <标题>` | 生成新业务模块骨架（契约、前后端入口与测试）并注册 |
| `pnpm context <module>` | 输出单模块精简上下文，供人工或 AI 快速了解边界 |
| `pnpm verify:module <module>` | 重算契约、校验漂移、类型检查并执行单模块测试 |
| `pnpm dev` | 启动 Web、API、Worker，监听契约与模块清单变化 |
| `pnpm verify` | 运行类型检查、API 测试、Web 构建与浏览器 E2E 验收 |

### 在 AINS 平台仓库根目录

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 启动平台 Web、API、Worker 并监听契约变化 |
| `pnpm generate:contracts` | 从权威契约生成 `.ains/` 类型、清单与各端注册表 |
| `pnpm check:contracts` | 只读重算并检查生成物是否缺失、过期或被手改 |
| `pnpm typecheck` | 执行 Web / Server / Worker / Test 四套类型检查 |
| `pnpm test:architecture` | 校验模块清单、导入图边界与资源冲突 |
| `pnpm build` | 构建 `dist/{web,server,worker,local-kit}` |
| `pnpm verify:public` | 复现[公开仓库 CI](.github/workflows/ci.yml)：类型、构建、空白应用创建与控制台验证（需 Bash） |
| `pnpm verify` | 完整回归套件（额外依赖本地 `examples/order-analysis` 私有示例） |

## 当前边界与生产须知

- **单机存储与运行规模**：当前参考实现基于 Node 内置同步 SQLite（`node:sqlite`）和本地文件存储，控制台与业务宿主同进程运行，适用于本机开发、验证与单机小规模场景。
- **持久化路径隔离**：编译版 API 和 Worker 要求将业务数据存放在部署目录之外；复用已有数据前请先备份平台库、Worker 回执库与对象目录，并核对 `DEMO_DB`、`DEMO_WORKER_DB`、`DEMO_DATA_DIR`。
- **身份与权限**：演示环境通过请求头模拟租户与应用上下文，本地控制台仅限回环访问（默认只读，受控管理模式需显式配置本机身份文件）；上线生产前必须替换为可信身份认证、细粒度授权与审计体系。
- **平台快照与演进**：生成应用依赖交付时的 `vendor/ains` 运行包快照，平台升级不会自动同步到既有项目。

## 开发文档

| 关注点 | 文档 | 源码入口 |
| --- | --- | --- |
| 创建项目与业务模块 | [脚手架手册](docs/SCAFFOLD.md) · [快速开发手册](docs/RAPID-DEVELOPMENT.md) | [应用模板](templates/application/) · [生成器](foundation/development/generators/) |
| 页面、字段与契约 | [JSON 指南](docs/JSON-GUIDE.md) · [契约规范](docs/CODE-universal.md) | [契约运行时](foundation/runtime/contracts/) |
| 架构边界与运行时 | [工程架构](docs/ENGINEERING-ARCHITECTURE.md) · [服务与能力设计](docs/SERVICE-CAPABILITY-DESIGN.md) | [宿主](apps/) · [公共运行时](foundation/runtime/) · [治理与编排](modules/) |
| 控制台与界面设计 | [控制台设计](docs/CONSOLE-DESIGN.md) · [UI/UX 规范](docs/design/) | [控制台](foundation/console/) |
| 验证与参与开发 | [验收指南](docs/VERIFICATION.md) · [AI 协作指南](docs/ai/README.md) · [平台蓝图](docs/PLATFORM-BLUEPRINT.md) | [测试套件](tests/) · [开发工具](tools/flash/) |
