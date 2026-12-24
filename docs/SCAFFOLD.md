# AINS 脚手架使用手册

架构背景：[ENGINEERING-ARCHITECTURE.md](ENGINEERING-ARCHITECTURE.md) · 历史设计：[PLATFORM-BLUEPRINT.md](PLATFORM-BLUEPRINT.md)

> EA-1 工程重构后，脚手架发行物来自 `templates/application`、`foundation/development/scaffold` 与平台构建出的 `dist/local-kit/`。旧 `templates/base` 源码副本已撤下，仅保留历史说明与兼容入口。

[快速开发手册](RAPID-DEVELOPMENT.md) 包含无业务示例创建、模型字段、接口与编译版持久化配置。编译入口要求显式提供部署目录外的 DEMO_DATA_DIR 绝对路径。

## 1. 环境

- Node.js >= 24
- pnpm 10.30.3
- Git；浏览器验收需要本机 Chromium/Chrome 或 Playwright 缓存

## 2. 仓库根命令

```bash
pnpm install              # 安装根工程依赖（根锁文件 pnpm-lock.yaml）
pnpm generate:contracts   # 从模块契约生成 .ains/generated 与 .ains/manifests
pnpm check:contracts      # 独立重算并检查生成物漂移/篡改/孤儿
pnpm typecheck            # Web / API / Worker / 测试四套类型检查
pnpm test                 # 递归运行架构、生成、模块、集成测试
pnpm create:module customer --title 客户管理
pnpm context customer
pnpm verify:module customer
pnpm test:codegen         # 生成器与 watch 测试
pnpm test:architecture    # 依赖边界与模块清单/资源冲突测试
pnpm test:console         # 控制台只读集成测试（分页、关联、历史、指标、采集隔离）
pnpm test:console:ui      # 控制台 Chromium 浏览器验收
pnpm test:console:load    # 10 万条合成任务下控制台开关前后业务延迟与采样开销
pnpm test:s01             # S01 独立探针
pnpm dev                  # Vite + API + Worker 开发，监听契约与清单变化
pnpm demo                 # 构建 Web 并启动 API + Worker（http://127.0.0.1:8787）
pnpm build                # 构建 dist/{web,server,worker,local-kit}
pnpm test:artifacts       # 脱离源码启动编译产物 API/Worker/Web 并验证分离部署
pnpm test:ui              # 1400×1000 桌面浏览器全流程验收（截图到 artifacts/）
pnpm test:scaffold        # 脚手架 CLI 单元测试
pnpm verify:scaffold      # 生成独立项目 -> 冻结安装 -> 修改契约重建 -> verify:core -> UI
pnpm verify               # 根仓库全量验收
pnpm catalog contentRef   # 治理目录 CLI 查询
pnpm clean                # 只清理 .ains 与 dist/{web,server,worker}
pnpm create:app <目标目录> [--name <包名>] [--title <显示名>] [--no-examples] [--no-install]
```

环境变量语义与 `.env.example` 一致：`PORT`、`DEMO_DB`、`DEMO_DATA_DIR`、`DEMO_WORKER_DB`、`DEMO_MODEL_TOKEN_BUDGET`、`PLATFORM_URL`、`E2E_PORT`、`WEB_DIST_DIR`（API 静态根）、`AINS_SERVE_STATIC=false`（仅 API）、`PLAYWRIGHT_CHROMIUM_EXECUTABLE`。

历史兼容入口（不循环调用 `verify`）：`pnpm install:template` 委托根冻结安装；`pnpm verify:template:core` 委托 `pnpm verify:core`；`pnpm verify:template` 委托根应用核心+UI 验收；`node packages/create-ains-app/bin/create-ains-app.mjs` 为薄兼容转发。

## 3. 脚手架组成

```text
foundation/development/scaffold/   生成算法、安全复制、本地运行包与示例模块复制、自身测试
templates/application/             新应用骨架、template.manifest.json 显式交付清单、身份占位符
examples/order-analysis/modules/   被复制一次的示例业务模块 orders/profile 权威源码
dist/local-kit/                    平台构建的版本化本地运行包（vendor/ains 来源）
```

- 平台运行时代码只在 `foundation/runtime` 与平台模块 `modules/{governance,orchestration}` 维护；本地运行包由唯一源码构建，不手工同步第二份业务源码。
- `vendor/ains/` 含平台编译后的 Web/API/Worker 公共入口、公共类型 `.d.ts`、协议资源与生成工具；不含示例源码、测试、用户配置或平台 TypeScript 实现源码。
- 新项目初始化时从平台示例复制一次 `orders/profile` 到 `modules/`，并把相对导入受控重写到 `vendor/ains` 与项目 `.ains/generated`；之后项目独立演进，不回写平台。

## 4. 生成器行为与安全

`create-ains-app`：

1. 读取模板显式清单 `template.manifest.json` 的 `files` 逐文件白名单；
2. 校验路径不越界、不重复；拒绝真实 `.env*`（仅根 `.env.example` 允许）、数据库/日志/密钥、`.git`/`node_modules`、运行目录（按根路径识别，不误删 `modules/x/backend/data/reader.ts` 之类源码）、符号链接与模板内目标；
3. 用同文件系统暂存目录复制，按 `identity` 规则对 JSON（`package.json` 字段）、HTML `<title>`、JSX 文本、Markdown 标题分别正确编码显示名（支持空格、引号、中文及特殊字符）；完成后原子切换到目标；
4. 若模板清单声明 `delivery.localKit`，校验 `dist/local-kit/kit-manifest.json`（`format: 1`、`name: "ains-local-kit"`、文件白名单与字节/SHA-256 摘要，拒绝越界、符号链接与篡改），把白名单文件装入 `vendor/ains/`；
5. 若模板清单声明 `delivery.modules`，从 `delivery.exampleModulesRoot` 复制示例模块一次并重写平台导入路径；
6. 除非 `--no-install`，在目标目录执行 `pnpm install`；
7. 任何失败只清理本次创建的暂存内容；目标已存在且非空时拒绝覆盖并保持原样。

`AI_NATIVE_SCAFFOLD_TEMPLATE` 可指向受控模板副本，但仍须通过显式清单与安全检查；`AINS_LOCAL_KIT` 可显式指定兼容本地运行包；缺失或不兼容时明确拒绝。目标目录可包含空格与中文。

生成失败排查：

| 现象 | 处理 |
|---|---|
| `本地运行包不存在` / `不兼容` | 在根仓库运行 `pnpm build`（至少 `pnpm build:local-kit`），或检查 `AINS_LOCAL_KIT` |
| `模板交付清单` 报错 | 检查 `template.manifest.json` 的 `files`/`identity`/`delivery`，不要绕过安全检查 |
| `目标目录已存在且非空` | 换一个空目录或先备份；不会删除已有文件 |
| `pnpm install` 失败 | 检查网络/锁文件；项目包含独立 `pnpm-lock.yaml`，不会使用平台 workspace |

## 5. 生成项目使用

```bash
cd ../my-app
pnpm install          # 默认已安装；--no-install 时执行
pnpm demo             # 构建 Web + API + Worker
pnpm dev              # 开发并监听契约/模块清单
pnpm generate:contracts
pnpm check:contracts
pnpm typecheck
pnpm test
pnpm build:web
pnpm test:e2e         # 真实 API + Worker E2E（临时端口/数据）
pnpm test:ui          # 浏览器 UI 验收
pnpm verify:core      # 生成 + 检查 + 类型 + 测试 + Web 构建 + E2E
pnpm verify           # 以上 + 浏览器 UI
pnpm catalog contentRef
pnpm clean            # 只清 .ains 与 dist/{web,server,worker}，保留 vendor/ains
```

生成项目结构：

```text
my-app/
├── apps/{server,worker,web}/     薄宿主：读取 .ains/generated/registry 加载项目模块
├── modules/{orders,profile}/     示例业务源码、契约、页面与 Worker
├── vendor/ains/                  版本化本地运行包（clean 不删除）
├── scripts/demo.sh               当前项目进程识别与端口保护
├── tests/                        API/契约集成测试与 E2E/UI 脚本
├── .github/workflows/ci.yml      使用项目自身锁文件
├── ains.config.json              moduleRoots(含 vendor/ains/modules)、启用模块、baseSchemaDirs
├── tsconfig*.json                Web/API/Worker/测试类型检查
├── package.json / pnpm-lock.yaml / .env.example / README.md
```

在项目内修改 `modules/orders/contracts` 下的权威契约后运行 `pnpm generate:contracts`，只更新该项目的 `.ains/`；平台仓库副本保持不变。

## 6. 契约与开发约定

- 页面配置只允许登记的组件与白名单数据源，禁止脚本/任意表达式；交互超出模板走扩展。
- 能力与流程按 `key@version` / `id@version` 维护；v2 流程步骤必须显式绑定输入字段；同一能力/流程版本只允许一个权威定义。
- Worker 必须按能力声明输入输出和错误码，幂等副作用由操作标识保证；平台独占流程状态转移。
- 生成物禁止手改；`pnpm check:contracts` 会拒绝手改、缺失与孤儿文件，重新生成用 `pnpm generate:contracts`。

## 7. 演进与历史

- 平台新能力顺序：改模块契约 → 更新实现/测试/E2E → `pnpm generate:contracts` → `pnpm verify` → 更新文档。
- 历史 V1.1 模板路径与验收记录保留在 [VERIFICATION.md](VERIFICATION.md)；EA-1 重构逐阶段证据见 [REFACTOR-RESULTS.md](ai/REFACTOR-RESULTS.md)。
- 原 `templates/base` 路径仅作为历史说明、兼容入口、迁移定位或测试反例出现；其中用户数据、未识别文件与本地环境文件原地保留，未做递归删除。
