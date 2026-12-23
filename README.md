# AI 原生开发脚手架

**Contract-first（契约先行）· JSON 驱动的低代码前端 + 平台唯一流程状态机 + 可生成项目与自动化验收。**

这个仓库已从「设计规范集」升级为 **AI 原生应用开发脚手架**：
它把第一性原理（实现变便宜、注意力最稀缺）和复利原理（把已验证的判断沉淀为契约/模板/测试/门禁）落成了一套可以**直接运行、复制、验证、扩展**的工程底座。

设计规范仍然保留并继续维护，位于 [docs/design](docs/design/README.md)；历史 Git 标签（`uiux-v2.6` 等）保持不变。

## 30 秒开始

要求：**Node.js >= 24**、**pnpm 10**。

```bash
# 1) 安装模板依赖，运行参考应用
pnpm install:template
pnpm demo
# 打开 http://127.0.0.1:8787

# 2) 从模板创建一个新项目
pnpm create:app ../my-app --title "My App"
cd ../my-app
pnpm demo
pnpm verify
```

`pnpm create:app` 默认复制模板后直接安装依赖；可用 `--no-install` 只生成目录。它拒绝覆盖非空目录。

## 这套脚手架是什么

不是只有一份蓝图文档。仓库存放的是**一个经过验证的模板 + 一个生成 CLI + 可执行的契约与门禁**：

| 组成 | 位置 | 作用 |
|---|---|---|
| 可运行参考应用 / 模板 | [templates/base](templates/base/) | 完整最小闭环：Amis JSON 页面 + 自定义 React 渲染器 + 整页扩展 + 平台唯一流程状态机 + A/B/C Worker |
| 脚手架 CLI | [packages/create-ai-native-app](packages/create-ai-native-app/) | 复制模板、替换项目名/标题、安装依赖；含单元测试与生成应用冒烟测试 |
| 平台蓝图 | [docs/PLATFORM-BLUEPRINT.md](docs/PLATFORM-BLUEPRINT.md) | 架构、契约、技术选型、分阶段路线、风险与门禁 |
| 契约开发规范 | [docs/CODE-universal.md](docs/CODE-universal.md) | 接缝、契约签名/语义、契约测试、盲实现等第一性原理 |
| 脚手架使用手册 | [docs/SCAFFOLD.md](docs/SCAFFOLD.md) | 生成、运行、扩页面/扩展/流程、契约边界、CI、排障、生产迁移 |
| 设计规范 | [docs/design](docs/design/README.md) | 控制台与管理后台 UI/UX v2.6 + Ant Design 实现附录 v1.2 |
| 验收记录 | [docs/VERIFICATION.md](docs/VERIFICATION.md) | 测试、构建、浏览器验收结果与截图（[docs/artifacts](docs/artifacts/)） |

## 模板里已经有什么

- **前端**：React + TypeScript + Vite + **Amis 6.13**（Apache-2.0）。页面 JSON 由 `GET /api/pages/processes` 下发；页面内嵌 `process-state-summary` 自定义 Amis 渲染器；第二个标签页是整页 React 扩展 `process-timeline`。
- **后端平台**：Fastify + Ajv（JSON Schema 校验）+ Node 内置 SQLite（仅本地演示）。平台实现**唯一流程状态机**：幂等启动、流程版本固定、任务租约、超时扫描、重试退避、输出契约校验、重复/过期回报、取消、审计时间线、租户/应用隔离。
- **Worker**：独立进程轮询任务，模拟 A 抓取 / B Agent 分析 / C 业务落库；大内容写对象存储目录并只传引用；业务记录归服务自己。
- **契约**：`contracts/schemas`（页面/API/任务回报/事件/DTO）、`contracts/workflows`（版本化流程定义）、`contracts/pages`（Amis 页面 JSON）、`contracts/JSON-GUIDE.md`（逐字段注释）。
- **质量门禁**：TypeScript 严格检查；12 个流程/API 测试（正常、幂等、租户隔离、重试、不可重试失败、契约违约、过期/重复回报、超时、取消、版本固定）；API/Worker E2E；真实浏览器 Playwright UI E2E；端口/数据隔离；同端口旧实例自动清理。
- **CI**：根仓库与模板各自带 GitHub Actions；根 CI 运行模板全量验收 + CLI 单测 + 生成项目安装与验证。

## 契约边界（哪些可变，哪些不能动）

```text
渲染器/端壳(可替换)
   │ 页面契约(固定/版本)
平台 API(实现可替换)
   ├─ API / 租户上下文契约(固定)
   ├─ 扩展契约(固定) ──▶ 扩展组件/页面(可自定义)
   ├─ 流程定义契约(固定语义) ──▶ 流程引擎(实现可替换，需适配映射)
   │                                └─ 任务/回报契约(固定) ──▶ Worker(任意语言)
   ├─ 领域/事件契约(固定) ──▶ 事件总线、其他服务(实现可替换)
   └─ 端口契约(通知/支付/集成) ──▶ Provider/Adapter(可替换)
```

- **契约边界**：页面/扩展/API/租户上下文/流程定义/任务回报/领域 DTO/事件信封/平台状态机语义/外部端口。
- **可替换或自定义**：前端渲染器/端壳、后端语言与框架、Worker 语言与实现、数据库/队列/对象存储、身份/授权/通知/支付/集成 Provider、部署拓扑、AI 模型/Prompt（放在 Worker 或网关后）、模板页配置与受控扩展。
- **红线**：平台是唯一流程状态机；业务服务不决定下一跳/不绕过平台；契约变更必须版本化；JSON 禁止任意脚本；租户上下文由认证/网关派生；大对象只传引用；支付/安全/并发/迁移核心必须人审。

完整对照表与替换规则见 [docs/SCAFFOLD.md](docs/SCAFFOLD.md) 和 [docs/PLATFORM-BLUEPRINT.md](docs/PLATFORM-BLUEPRINT.md)。

## 仓库结构

```text
.
├── docs/
│   ├── PLATFORM-BLUEPRINT.md         # 完整架构蓝图
│   ├── CODE-universal.md             # 契约先行开发规范
│   ├── SCAFFOLD.md                   # 脚手架使用手册
│   ├── VERIFICATION.md               # 验收记录
│   ├── artifacts/                    # 验收截图
│   └── design/                       # UI/UX 设计规范 + AntD 附录
├── templates/base/                   # 可运行模板 / 参考应用（独立 pnpm 项目）
│   ├── contracts/                    # Schema / 页面 / 流程定义 / JSON 导读
│   ├── server/src/                   # 平台 API + 流程状态机 + Worker
│   ├── web/src/                      # Amis 页面 + React 扩展
│   ├── tests/                        # 流程/API 契约测试
│   ├── scripts/                      # demo / E2E / UI E2E
│   └── .github/workflows/ci.yml      # 生成应用自带 CI
├── packages/create-ai-native-app/    # 脚手架 CLI、测试、生成冒烟脚本
├── .github/workflows/ci.yml          # 仓库根 CI
└── package.json                      # 根脚本：demo / create:app / verify
```

## 验收命令

```bash
# 模板（完整：含浏览器 UI E2E）
pnpm verify:template

# 脚手架 CLI 单元测试
pnpm test:scaffold

# 生成一个全新项目 + 安装 + 核心验证（typecheck / 单测 / 构建 / API+Worker E2E）
pnpm verify:scaffold

# 全部
pnpm verify
```

模板本地也提供：

```bash
cd templates/base
pnpm verify       # 全量
pnpm verify:core  # 不含浏览器
```

验收基于独立端口 `8799` 与临时数据目录，不会污染正在运行的 `pnpm demo`（8787 / `data/`）。

## 当前边界（模板，不是生产系统）

- 模板用本地状态机和 SQLite 验证平台契约与语义；生产替换路径（Conductor OSS / Orkes、Temporal、PostgreSQL、NATS JetStream、Keycloak/Zitadel、OpenFGA、Novu、Stripe/Adyen、OTel）见蓝图。
- 不含 Tauri 桌面壳与移动 Expo 渲染器，不含真实爬虫/LLM/支付/通知/鉴权。
- 模板页面 JSON 当前使用 Amis 方言；若要让渲染器完全可替换，应按蓝图新增薄页面协议再让 Amis/RN/DivKit 做适配器。
- 许可证、生产许可（如 Orkes/Camunda/Zitadel）安全审查与压测需在落地前按官方文档核对。

## 历史

设计规范集的内容与版本标签继续保留：

- [控制台与管理后台 UI/UX 通用设计规范 v2.6](docs/design/UIUX-design-universal.md)
- [Ant Design 实现附录 v1.2](docs/design/antd-implementation.md)
- 版本标签：[`uiux-v2.6`](https://github.com/welsione/design-guidelines/tree/uiux-v2.6) 等

仓库 GitHub URL 暂保持 `welsione/design-guidelines` 以兼容旧链接与标签；对外定位、README、描述与内容结构已切换为 AI 原生开发脚手架。
