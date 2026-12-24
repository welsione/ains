# DeepSeek 一次性工程重构任务书

**本轮只交付工程重构 R0～R7。** 按 [EA-1 工程架构](../ENGINEERING-ARCHITECTURE.md)把当前工作区迁到目标目录。S01 已完成，保留其修复。暂停 V1.2 业务开发，所有 B 阶段留到重构后另一次任务。旧单卡的文件限制、逐卡暂停及 V1.2 检查器的旧路径均不约束本轮。

## 执行总则

1. 从仓库根运行 `node tools/flash/refactor.mjs start` 获取当前阶段。`plan` 可查看全文。直接检查代码、编写测试并修改文件。每阶段完成后运行 `node tools/flash/refactor.mjs check R0`，编号换为当前阶段。通过就执行输出的下一阶段，不等用户回复。只有 R7 通过才汇总交付。
2. 同一时间只有一个写入者。先读架构文档的“设计决策与本次范围”“工程布局”，再按当前任务阅读对应章节。先查现有实现，优先移动、提取、委托和消除重复。禁止重写业务逻辑、以空目录或再导出包装冒充迁移、跳过旧测试、放宽权限或顺手开发新业务。
3. 允许在本地调整工程源码、包配置、锁文件、CI、模板、生成器、测试、路径、文档及现有开发工具。保持当前 Node、pnpm 与技术栈。新增构建依赖须说明现有工具不能满足的原因，锁定版本并验证全新安装。禁止修改本任务书及 `tools/flash/refactor.mjs` 来绕过检查。
4. 工作树含大量未提交及未跟踪内容。保留这些内容和 S01，不使用旧 HEAD 代替现状。不执行 Git 暂存、提交、推送、重置、清理或切分支。不覆盖他人并发改动，不操作实际业务数据、外部服务、生产环境或运行中的 Demo。只可移除本轮已迁移并验证的重复源码和自己创建的临时文件。保留历史验收截图与记录。
5. 在 `docs/ai/REFACTOR-RESULTS.md` 逐阶段追加真实证据，标题示例 `## R0 基线`。每节至少有四个独立非空行，分别以“变更 ”“验证 ”“结果 ”“风险 ”开头。记录文件映射、实际命令和退出码、关键断言、未验证项和下一步。阶段卡住仍要保留现场并记下最小反例。检查器的命令只是最低复核，正文列出的集成验证也要执行。
6. 检查失败先定位最小原因，修复后重跑。重复失败时缩小变更、对照 R0 快照，换实现方式并完成其他独立工作。不要因一次失败或上下文压缩重新初始化工程。只有需要外部权限或真实业务决定且无独立工作可做时才统一报告阻塞。中断后在同一工作区重跑 `start` 并核对当前差异。
7. 工作记录与检查点分开。检查器在 Git 本地元数据 `ains-flash/refactor/` 下记录命令结果和已验证阶段，不接入 DeepSeek、不自动提交、不自动恢复文件。发现检查点与工作树不符，核对结果文档后重新验证。R7 前必须再跑一次从干净副本开始的完整演练。

## R0 保存工作树与行为基线

**目标**　后续任何一次移动都能回答原文件在哪里、原行为由哪条测试证明。此时不改产品代码。

- 记录 `git status --short --branch`、`git rev-parse HEAD`、`node -v` 和 `pnpm -v`。用 `git ls-files -co --exclude-standard -z` 列出跟踪与未忽略的新增文件。仅复制实际存在的项目源码、模板、工具、配置、锁文件、说明和测试到本机仓库外独立临时目录。记录已删除条目，不能把已删除的旧页面再恢复。保存文件摘要与相对路径，拒绝越界链接。不要包含真实环境文件、库、密钥、依赖缓存或运行目录。备份路径只保存在本机。
- 在隔离副本以当前锁文件安装依赖。旧副本从根运行 `pnpm install:template`、`pnpm verify`，另在 `templates/base` 跑 `node --import tsx ../../tools/flash/S01.probe.mjs`。使用空闲 E2E_PORT、临时数据根，移除指向真实数据的环境覆盖。禁止对共享环境执行 demo 清理脚本。保留浏览器和 API/Worker 的基线输出。
- 盘点测试名称与断言。写方案时为模板 29 项、CLI 4 项，实际执行重新读取。保留流程 v1/v2、幂等、字段绑定、资源预留和取消、隔离、回报丢失后原回执复用、同步资料与 Outbox、订单快照、服务统计、页面限制、扩展权限和目录反查。
- 建一个最小的旧库测试夹具，使用临时数据跑出已完成、排队、持租约和已落库记录。保存脱敏的业务键、流程版本、attempt、operationId、契约快照摘要与回执，供 R4 和 R7 对比。不要读取用户真实库。
- 记下旧路径耦合点。根脚本与两套 CI、包管理、tsconfig/Vite 根、模板复制/替换标题、`import.meta.url`、静态资源、当前工作目录、demo 进程识别、测试发现、S01 探针与 V1.2 范围检查均需处理。

**放行**　有可恢复的源码副本、旧版测试清单、旧库夹具和完整基线记录。检查器另跑 S01 探针、模板测试与 CLI 测试。若实际基线与上述数量不同，先对照差异，保留新增的真实测试。

## R1 先封住脚手架复制缺陷

**目标**　在结构变化前固定交付行为。对应 EA06、EA07。优先读 `packages/create-ains-app/src/create.mjs`、`test/create.test.mjs` 和 `scripts/verify-scaffold.mjs`。

- 使用临时模板写两个原行为反例。`modules/demo/backend/data/reader.ts` 必须被交付；根与子目录的 `.env`、`.env.local`、`.env.production` 必须拒绝，根 `.env.example` 必须保留。断言临时数据库、运行目录、日志、密钥、链接到工程外的文件、目标路径越界均不能混入。测试只写占位值。
- 引入显式交付清单与受控复制函数。运行目录按路径识别，禁止仅按目录段 `data` 一刀切。验证路径与冲突后再交付。脚手架只允许写入安全目标。用户已有非空目录、模板来源及无关文件必须保持原样。
- 保留可自定义包名、标题和默认命名，增加含空格、引号及特殊字符的显示名测试。不要在整个源码树做任意字符串替换。R6 可复用此安全复制逻辑。

**放行**　新增反例已观察旧实现失败和新实现通过。根 `pnpm test:scaffold`、`pnpm verify:scaffold` 均通过，原 4 个 CLI 行为保留。

## R2 工作区、基础设施与构建边界

**目标**　先建立新代码落点，避免一次搬空旧目录。读架构“工程布局”“依赖与构建边界”。对应 EA01、EA02。

- 建立根 pnpm 工作区及锁文件。根工程承载共享编译与应用依赖，CLI 保留独立包名。`foundation/config` 维护基础配置，按 Web、API、Worker、测试分开类型检查。只纳入实际工作区包。旧模板作为临时独立工程保留，旧 CLI 生成仍可用。避免根工作区在过渡期错误接管旧模板安装。
- 建立 `foundation/runtime/{core,contracts,server,web,worker}` 的真实公共部分。将纯 Schema 加载校验与工作流绑定校验分开，消除 `contracts.ts ↔ capabilities.ts` 相互依赖。把数据库连接与事务原语从具体建表逻辑中抽离。建立应用根路径和运行数据路径配置，禁止在多处通过向上跳固定层数定位资源。
- 新建模块清单校验、拓扑排序、静态注册生成和架构检查。输入是指定模块根与启用列表，输出按宿主分开。用最小夹具证明新增一个模块只需声明入口和选择启用，无需同时编辑各宿主。至少一个合法夹具及相对路径越界、别名跨端、私有深导入、重导出、循环、重复 ID、重复路由的失败夹具。
- 保持旧入口可用。可用短期适配器或隔离旧副本做回归；生成项目不能通过相对导入逃出模板。记录所有过渡适配器及撤除阶段。若旧模板还在自包含发货，先使用临时组装目录，R6 必须消除重复维护。

**放行**　新增根脚本 `pnpm test:architecture` 和 `pnpm test:scaffold` 通过。新架构规则仅对已迁移区域和测试夹具生效，R7 扩展到所有正式源码。

## R3 以服务管理做一次完整迁移

**目标**　验证垂直模块、自动生成与独立测试能一起工作。读架构“模块的最小约定”“契约与代码生成”。对应 EA01、EA03、EA05。

| 现有来源，均相对 `templates/base/` | 迁移去向与处理 |
|---|---|
| `server/src/management.ts` 服务视图、`catalog.ts` | `modules/governance/backend`。服务视图保留原字段与统计，流程管理部分 R4 归编排 |
| `server/src/capabilities.ts` | 能力注册和目录归治理，纯协议解析归运行时，依赖工作流语义的绑定检查归编排 |
| `web/src/pages/ServiceNodesPage.tsx`、`extensions/CatalogPage.tsx` | `modules/governance/frontend`，通过模块入口贡献页面和扩展 |
| `web/src/api.ts` 与 `management.ts` 的重复服务类型 | `modules/governance/contracts` 单一版本化响应定义，前后端引用同一派生类型 |
| `tests/management.test.ts`、`tests/service-counts.test.ts` | 模块内测试与跨模块 HTTP 测试按职责分别迁移，原断言保持；测试路径纳入发现 |
| `scripts/generate-contracts.mjs`、`server/src/generated/contracts.ts` | 生成器归 `foundation/development/generators`，产物移到 `.ains/generated`，旧类型按明确 @1 映射过渡 |

- `modules/governance/backend/public.ts` 暴露窄入口，按作用域与精确版本注入只读任务统计。禁止直接跨模块写入。现有 S01 断言必须同时覆盖两版同属一个服务和各属一个服务。将 S01 独立探针的导入、夹具构造改到新公开入口，不更改预期，提供根命令 `pnpm test:s01`。
- 为 `crawler.fetch@1` 和临时 `@2` 验证不同类型与索引并存，不能依赖扫描顺序。生成到临时目录后切换，覆盖首次生成、输入未变、删除来源、失败保留原产物、缓存为空、错误定位与手动篡改被检查拒绝。不得向真实目录添加虚构第 2 版。
- 运行宿主加载治理模块，复现原服务页和开发工具，证明 UI 真正消费新接口。阶段检查应运行实际模块，不能只验证旧模板。模块测试需包含独立于宿主启动的只读投影用例。

**放行**　根 `pnpm test:module governance`、`pnpm test:s01`、`pnpm test:architecture`、`pnpm test:codegen` 通过。检查新增或修改的 DTO 只剩一个手写权威来源。若试点失败，先修生成、装配或边界规则再扩大迁移。

## R4 迁移流程、Worker、示例与三类宿主

**目标**　根目录成为唯一实际开发入口。读架构“数据与事务”。对应 EA01、EA02、EA05、EA07。按下表逐条移动并验证，单次只切换一个入口。

| 原路径，除特别说明均相对 `templates/base/` | 新位置和不可丢失的行为 |
|---|---|
| `server/src/workflow.ts`、`types.ts` 中流程状态、任务与预留 | `modules/orchestration/backend`。先原样迁入再按职责提取，保留一次事务、固定契约版本、原重试策略和幂等键 |
| `server/src/contracts.ts` 中流程验证、`management.ts` 中流程视图 | `modules/orchestration`。治理数据通过注入查询取得，不创建反向依赖 |
| `server/src/db.ts` | `foundation/runtime/server` 管连接与事务，表定义和兼容升级按所有权进入模块 `database`，宿主显式装配 |
| `server/src/server.ts`、`errors.ts` | `apps/server` 保留启动、装配、静态资源及生命周期。HTTP 适配与错误基础类型归运行时；业务路由进入所属模块 |
| `server/src/worker.ts` | `foundation/runtime/worker` 提供执行循环，`apps/worker` 负责配置和启动，`examples/order-analysis/modules/orders/workers` 实现 A/B/C、旧任务及回执存储 |
| `server/src/domain.ts` | `examples/order-analysis/modules/profile/backend`。保持资料更新、事件重试与订单地址快照独立于流程 |
| `contracts/schemas` | 基础协议归运行时，模块业务 Schema 归模块。逐一核对 $id、title、引用、字段、枚举与校验行为 |
| `contracts/capabilities` 与 `contracts/workflows` | 示例 `orders/contracts`。两版流程和三项能力仅在此维护，勿把流程版本当作能力版本 |
| `contracts/pages/processes.page.v2.json`、`profile.page.v1.json` | 对应示例的 `frontend/pages`，保留页面 ID、版本、受控绑定和扩展白名单 |
| `web/src/pages/WorkflowManagerPage.tsx` | `modules/orchestration/frontend`。继续显示版本、服务链和实例状态 |
| `web/src/extensions/ProcessTimeline.tsx`、`amis/ProcessStateSummary.tsx`、`amis/ProfileEventPanel.tsx` | 前两项归示例 orders，后一项归 profile；扩展通过模块注册表加载 |
| `web/src/pages/AmisPage.tsx`、`extensions/registry.tsx`、`extensions/amis/register.ts` | `foundation/runtime/web` 维护渲染与扩展约束，业务注册由清单生成，保留宿主权限检查 |
| `web/src/App.tsx`、`main.tsx`、`api.ts`、`styles.css`、Vite 配置 | `apps/web` 管壳与导航，API 传输和公共样式进运行时，业务 API 和样式归各模块，保持现有交互 |
| `tests/*.test.ts`、`scripts/*e2e*`、`scripts/ui-check.mjs`、`scripts/catalog.ts` | 模块内测试、`tests/integration`、`tests/e2e` 和治理 CLI。递归发现嵌套测试并排除产物，保留旧场景名称及断言 |

- 生成统一的模块和契约索引，Web、API、Worker、目录命令与测试共用来源。确认页面和能力版本均能查询。不要让运行查询临时扫描旧模板。类型循环、跨层 import 和运行时资源路径逐个验证。
- 使用 R0 夹具副本从旧库打开，再次启动，回报或重试，核对业务键、操作标识、任务归属、回执与预留。对原先已存在的默认数据目录提供明确的兼容定位或显式配置提示。找不到旧库且存在历史目录时不能静默创建另一个空库。
- 保留 `DEMO_DB`、`DEMO_DATA_DIR`、`DEMO_WORKER_DB`、`PLATFORM_URL`、`PORT`、`E2E_PORT` 等配置语义。更新 demo 入口对进程的识别，只管理当前项目启动的进程。测试中使用临时端口与每次运行独有的日志路径。

**放行**　根 `pnpm verify:core` 覆盖新结构的生成、类型、全部应用测试、Web 构建、真实 API 与 Worker 端到端。另跑 `pnpm test:s01` 和 `pnpm catalog contentRef`。对照 R0 列出测试去向及结果，禁止以总数相同替代逐项比对。

## R5 完成开发体验和独立构建

**目标**　手写、持续生成和编译产物完全分开。对应 EA02、EA03、EA04。

- 固定 `.ains/{generated,manifests,cache}` 和 `dist/{web,server,worker,local-kit}`。根与生成项目的忽略规则都要排除本地生成目录。只按根路径忽略运行目录，不能吞掉模块的正常源文件。旧源码中的持续生成文件在所有导入迁完、干净生成成功后撤下。
- 统一 `generate:contracts`、`check:contracts`、`dev`、`typecheck`、`test`、`build`、`demo`、`clean`。`dev` 能监听契约和清单变化。用临时副本实际修改有效字段、再制造非法定义、再修复，观察类型更新、错误可定位、恢复后应用正常。故意破坏派生物，先跑只读检查证明失败，再显式重建。
- 编译 API 与 Worker 的 JS 启动入口和运行依赖。具备必要的 JSON 资源、静态文件路径、部署依赖清单与启动说明。Web 不携带 Node 私有依赖。检查目标目录彼此独立，最后一次构建不会删除另一目标。只在自己创建的副本试验清理。
- 新增 `pnpm test:artifacts`。只带编译产物和声明的依赖进入临时目录，脱离源码、`.ains`、工作区链接和 tsx，实际启动 API 与 Worker，加载 Web、读取页面、执行订单分析至完成并核对回执。再用前后端分开启动验证 API 地址配置。任何依赖原仓库绝对路径的做法判失败。

**放行**　`pnpm build`、`pnpm test:artifacts`、`pnpm test:codegen`、`pnpm test:architecture` 通过。保存空缓存启动、增量生成和独立运行的直接证据。

## R6 切换脚手架、清理旧路径并接回 V1.2

**目标**　证明新业务项目离开仓库仍能运行。对应 EA06、EA07、EA08。

1. 将 `packages/create-ains-app` 的逻辑迁至 `foundation/development/scaffold`，保留包名、bin 与根命令。可保留薄兼容转发，禁止双份实现。使用 `templates/application` 的骨架与清单。保留 `AI_NATIVE_SCAFFOLD_TEMPLATE` 的受控覆盖或明确拒绝不兼容清单，不允许绕过 R1 的安全检查。
2. 按架构“脚手架与交付”生成版本化运行包，排除示例源码与用户配置。把平台编译后的 Web、API、Worker 公共入口、类型、协议、生成工具按白名单放进交付项目的 `vendor/ains`。只交付一次业务源码，薄宿主加载项目自己的模块。禁止把整个仓库、开发工作区、平台 TypeScript 源码或链接复制给新项目。
3. 新应用交付匹配的独立锁文件和第二套 CI。验证自定义身份、默认身份、带空格和中文的目标路径、冲突保护、`--no-install`、真实安装与独立启动。生成到工作区外，断开模板路径和本地包解析环境，冻结安装后跑 `pnpm verify:core` 与浏览器验证。修改新项目的一份订单契约并重新生成，原仓库无变化。
4. 根 `pnpm install:template` 兼容委托到根冻结安装。`verify:template:core`、`verify:template` 兼容委托到新根应用验收，禁止循环调用 `verify`。保留 `test:scaffold` 和 `verify:scaffold`。根 CI 切到根锁文件，生成项目 CI 使用自己的锁。更新 `scripts/demo.sh` 的参数、端口识别和启动位置。
5. 切换 `tools/flash/{task,v12}.mjs`、`S01.probe.mjs` 及对应文档的旧路径。保留稳定命令，复用新工作区发现、测试发现和隔离复制规则。V1.2 的 `B1～B7`、`A01～A20`、已批准改动区域、S01 独立断言、跳步拦截及累计验收全部保留。单卡工具的重放应在临时副本中使用新根和新测试路径。旧记录保留，路径不兼容时显式说明并使用独立版本的检查点。不要抹除用户已有进度。
6. 用 `node tools/flash/v12.mjs plan` 验证功能任务仍可读取。在临时副本测试下一阶段显示、跳步拒绝、越界拒绝和中断恢复。禁止在真实工作区启动 B1。完成所有消费者切换后才撤去旧的 `templates/base` 源码副本。留在旧目录的用户数据、未识别文件和本地环境文件原地保留，严禁递归删除旧目录。
7. 更新当前入口 README、脚手架手册、工程命令、架构索引、V1.2 当前路径和 AI 提示词。历史验收保持原貌并注明适用版本。检查相对链接。原模板路径只可作为历史说明、兼容入口、迁移定位或测试反例。

**放行**　`pnpm test:scaffold`、`pnpm verify:scaffold`、`pnpm test:s01`、`node tools/flash/v12.mjs plan` 通过，保留独立生成应用的验证报告。旧 CLI 测试只可更新路径和不再适用的内部脚本字面断言，逐条映射为同等或更强的交付行为断言。

## R7 干净重建、回退演练与总交付

**目标**　按 EA01～EA08 逐项交付证据。R7 验收覆盖所有已迁移源码。

- 在源码仓库外，从当前文件清单重建不含 `node_modules`、`.ains`、`dist`、未授权数据和秘密的临时副本。使用和 CI 相同的 Node 版本范围、根锁文件冻结安装，准备 Chromium。不得通过复制原依赖目录、链接到原仓库或预放生成文件通过最终验证。
- 根 `pnpm verify` 必须真正覆盖架构反例、生成可重复性、类型、全体旧测试和新增测试、独立产物、API/Worker E2E、浏览器 UI、CLI 与新生成项目。不能只串联旧模板脚本。验证开发和生产入口均不依赖旧模板。确认脚手架烟测不会递归调用根验收。
- 对比 R0 的页面、接口、目录、错误语义、持久化与 S01 证据。保留实际浏览器截图和错误输出，说明哪些仅验证了本地 SQLite。检查 `git status`、文件清单、旧路径引用和所有原始文件去向，确认未吞掉用户改动。模拟无关端口被占用时退出，原监听进程仍在。
- 在隔离副本恢复 R0 源码与匹配依赖，利用旧夹具副本验证旧入口仍可运行。回退正式改动只允许逐文件核对本轮差异，对同一文件的用户新增改动做合并；禁止恢复旧数据库覆盖新业务记录。发现迁移不兼容时保留两份证据，先解决兼容性。
- 在 `docs/ai/REFACTOR-RESULTS.md` 列出 EA01～EA08 逐项状态及证据、源文件去向、测试清单、回退结果、已知限制和待人工复核的事务边界。记录后执行 `node tools/flash/refactor.mjs check R7`。通过后向用户一次汇总，注明 V1.2 入口已适配、功能开发尚未启动。停止在重构交付，不发布、不提交。

**完成条件**　从干净目录能重建平台和示例，生成应用能脱离仓库开发和运行，原行为与 S01 保留，工程规则有实际失败反例，无未解释的验收失败。任何未满足项必须明确标为未完成，不能用“已迁移目录”代替交付。
