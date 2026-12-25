# AINS Console 开发计划与接手记录

## 直接发给 DeepSeek 的提示词

```text
在当前 AINS 工作树接续开发控制台。先读 docs/CONSOLE-DESIGN.md、docs/ai/CONSOLE.md、docs/ENGINEERING-ARCHITECTURE.md，再核对 git status、未跟踪文件、测试和实际源码。不要根据旧提交恢复文件。保留其他人改动、S01、旧测试与所有数据。不提交、不推送、不启动 V1.2 任务，不清理原工作区。

先读 docs/ai/CONSOLE.md 末尾运行记录，复核已通过项目。当前接手点为 C6.1，若已有后续记录则从第一个未完成项开始。一次连续做到 C6.5，不要逐项等我回复。每步先写会失败的反例，最小实现后复跑，核对模块边界和数据作用域，更新 docs/ai/CONSOLE.md 的运行记录，再连续执行下一项。不要将已完成项重写一遍。不得通过弱化断言、假数据、假按钮、跳过交付项目或复制当前仓库依赖来过关。不访问真实数据库和线上服务。所有端口、旧库和故障实验用临时副本、临时端口和合成数据。不要把令牌、日志原文、绝对路径、业务输入输出写入报告。若上次任务中断，先复核改动和最后一个通过的命令。

本次可连续完成 C0～C6 的本地只读工作。管理写入 C7、外部部署和源码修改 C8 仅在另行明确授权相应阶段后实施。只读查询不可触发 sweepTimeouts、心跳、派发、重试或写库。管理端默认关闭，与业务 Web/API 独立，失败时不能抢占端口或中断业务。保持主工程、编译产物、默认生成项目及 --no-examples 项目一致。完成前在仓库外从当前源码清单重新冻结安装，跑 pnpm verify 和所有新增验收，报告真实结果、限制和未完成项。
```

**后续授权记录**　2026-12-24 已在用户明确要求“先把所有的都开发一下，然后先验证一下我们的构想，再开发中发现问题”后完成 C7（受控管理）与 C8（适配器与开发工具），实现、配置和验收证据见文末“C7 / C8 受控管理与适配器”。

## 实施顺序

| 阶段 | 工作范围与产出 | 放行条件 |
|---|---|---|
| C0 设计与基线 | 确认现有 API、治理公开入口、编排事务、生成资源清单，记录使用边界 | 对照 AC-1，识别带副作用的读入口，保留现有回归 |
| C1 生命周期 | foundation/console、API 宿主与模板入口，默认关闭、配置优先级、回环地址、认证、启动失败隔离、关闭 | T01～T04 |
| C2 投影 | 编排模块公开 SELECT、治理只读投影、宿主适配器、快照与详情协议 | T05～T08 |
| C3 浏览器 | 独立静态壳、总览、拓扑、模块、服务、能力、流程、任务及事件下钻 | T09～T11，用真实浏览器核对宽窄布局 |
| C4 交付 | 白名单资产进入 dist/server、dist/local-kit 与 vendor/ains。默认与无示例两种应用均可用 | T12～T14，业务 Web 和 Worker 不引入管理端 |
| C5 集成 | 文档、测试命令、全量回归、复核交接记录 | T15～T16，记录每类运行入口的实际覆盖 |
| C6 只读增强 | 任务筛选与稳定游标、按时间窗指标、拓扑消费者检索、历史定义图、独立采集和过载保护 | 同时间戳跨页不漏不重，跨域拒绝。历史不读当前版本。指标有分母和时间窗。以 10 万条合成任务测量开关前后 API 延迟及采样开销 |
| C7 受控管理 | 先做身份、授权、审计与命令账本，再接真实暂停、排空、恢复、重试命令 | 只有对应状态机与权限可用才开放。通过 AC-1 第 7 节全部反例。未授权前只做设计，禁止上线 |
| C8 适配器与开发工具 | 外部观测、部署适配器、工程检查和可预览的开发命令 | 逐个接入，数据与命令渠道分离。生产禁写源码，零任意脚本执行，模拟失败与恢复 |

## 验收清单

- T01 不配置及显式关闭不产生监听、凭据或业务管理路由。环境关闭优先于文件开启。
- T02 非法端口、路径、模式或短令牌失败关闭。指定端口占用时原监听器和业务请求不受影响。
- T03 启用后地址只在回环，静态壳无数据。有效密钥可读，缺失、伪造、错误 Origin 或 Host 被拒；写方法无业务效果。
- T04 一键开启的随机令牌只写私有文件，日志无值。应用关闭释放端口、凭据和轮询。
- T05 两租户、两应用，即使请求头、查询串指定其他域也不能改变范围。跨域详情与不存在返回同一结果。
- T06 对过期租约等夹具反复读取，total_changes 不变，任务、事件、预留、心跳不变。
- T07 能力版本、应用级模块清单、工作流步骤与真实服务投影一致。Worker 去重，不能把无观测显示为零错误率。
- T08 最近列表和详情有上限及截断指示，不返回载荷、错误详情、业务键、配置密钥和源码绝对路径。
- T09 页面支持登录、导航、刷新、退出，令牌不进入 URL 或浏览器持久存储。
- T10 从流程实例查看任务、版本、尝试次数和真实事件。自定义模块、零实例和无业务示例可浏览。
- T11 异常反馈可见、刷新失败保留过期提示、宽窄屏可操作、无意外浏览器错误。
- T12 编译版只带声明依赖在仓库外启动控制台，业务页面、Worker 与分离部署仍可用。
- T13 默认生成项目冻结安装并添加新模块，控制台显示新增模型和接口。
- T14 无示例生成项目不出现示例服务和流程，不依赖模板路径，开关和权限等价。
- T15 根验收自动包含控制台断言，原测试、S01、旧数据、脚手架与浏览器回归全部通过。
- T16 核对源码清单、文档链接、运行指南和证据，明确未验证的平台和未实现能力。无真实部署。

## C6 连续开发任务

依次执行，保持原有 `GET /api/v1/snapshot` 和详情兼容。每完成一项在下方记录触及的文件、失败反例、实际命令、结果和下一项。不以截图代替接口断言。

| 编号 | 先证明的反例 | 最小交付 |
|---|---|---|
| C6.1 任务查询 | 同一毫秒内 130 条记录跨页，夹有其他租户和应用的数据。查询第一页后插入新任务、更新旧任务 | 在编排公开查询中增加只读分页，以稳定的创建时间与 ID 排序。限定每页上限、筛选条件和游标作用域。主键和排序字段不可变。文档说明并发状态变化时重新查询的语义。任务页能按状态、精确能力版本和 Worker 查找 |
| C6.2 关联检索 | 同 key 的两个版本分别被不同流程消费，旧流程只声明任务名 | 由完整版本引用建立双向索引，模块、服务、能力、工作流和任务之间允许跳转并返回原筛选。旧任务名无法确定版本时展示未绑定 |
| C6.3 历史流程 | 实例创建后替换当前定义，旧版本已移除、历史定义损坏、事件截断 | 按作用域读取实例固定定义的白名单字段。按 next 绘图并区分已执行步骤和当前步骤。禁止返回定义原文、映射表达式或业务输入。无历史定义时退回事件视图 |
| C6.4 时间窗指标 | 固定时钟覆盖边界时刻、零样本、取消、重试和迟到心跳 | 按服务与能力设计的统计口径分别显示排队、退避、过期、尝试与流程成功率，标出窗口、分子、分母、更新时间及未知原因。缺少事实的指标保留未知 |
| C6.5 采集隔离 | 10 万条合成任务、多个并发标签、数据库繁忙和慢查询 | 先记录关闭时的业务基线，再测开启和并发读取。建立只读连接、独立采集、限频、缓存与过期标记。记录采样耗时、返回体积、业务 P50/P95、处理量和错误数，证明关闭后无残留。根据实测说明适用规模 |

**代码入口**　配置、鉴权、监听在 `foundation/console/backend/server.ts`。协议在 `foundation/console/contracts/snapshot.ts`。前端由 `foundation/console/frontend/` 三个独立静态文件组成。宿主在 `apps/server/src/console.ts` 注入查询。只读 SQL 在 `modules/orchestration/backend/observations.ts`，通过 `public.ts` 导出。新增资产时同步修改 `foundation/development/generators/local-kit.mjs` 的交付清单并检查编译包。

**复核入口**　先运行 `pnpm test:console` 和 `pnpm test:console:ui`，再跑 `pnpm test:architecture`。浏览器使用 Playwright 可找到的 Chromium，也可通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指定。C6.5 的 10 万条合成任务开关前后测量用 `pnpm test:console:load`，报告写入 `artifacts/console/load-report.json`；`pnpm verify` 已包含该基准。完整交付用 `pnpm verify`，其内含编译版、默认模板与无示例模板验收。查看 `artifacts/scaffold-verify.json` 的 `exampleConsole` 和 `blankConsole`，两者均须包含 `CONSOLE_PASS`。

## 运行记录

### 首版本机只读控制台

C0～C5 已实现。仓库外冻结安装与完整回归通过。下一项从 **C6.1** 开始。首版没有暂停、恢复、重试、部署、在线编辑和用户权限管理；C7、C8 当时尚未开发（已由后续 C7/C8 记录补充）。没有生产或远程访问验收。

| 检查 | 最终复核证据 |
|---|---|
| T01～T04 | 集成测试覆盖开关、文件与环境优先级、端口冲突、非法模式、来源与凭据、无写路由。源码版真实子进程用自动令牌登录，SIGTERM 后确认令牌文件已删除 |
| T05～T08 | 临时内存库验证跨租户和跨应用详情统一 404，过期租约连续采样前后 total_changes 不变。50 条列表、100 条详情截断、事件顺序、敏感字段过滤、503 错误脱敏均已核对 |
| T09～T11 | Chromium 在 1440 和 375 像素宽度浏览七个页面。源码与编译入口核对测试 Worker 领任务、实例下钻、503 保留旧数据、401 清空、重新登录与退出。截图由命令生成到 `artifacts/console/`，数据为一次性合成样本 |
| T12～T14 | 编译包在临时目录仅安装声明依赖，控制台通过，Worker 包无管理端。默认应用新增 customer 和 city 字段可见。无示例应用可见 contacts，示例服务及工作流为空。四种入口分别得到 CONSOLE_PASS source、artifact、example、blank |
| T15～T16 | macOS，Node 26.11.1，pnpm 10.30.3。仓库外按工作树源码清单复制并 `pnpm install --frozen-lockfile`，最终 `pnpm verify` 退出码 0。主测试 66/66，脚手架 CLI 9/9，S01_PROBE_PASS，API、Worker、Web、交付物及新生成应用回归通过。新增文档相对链接已检查 |

限制保留在交接范围内。浏览器仅测 Chromium。没有验证其他操作系统、大数据量、多租户切换或生产鉴权。同步采样与业务共享事件循环。旧 Worker 心跳按任务类型上报，不能据此保证特定版本一定可以执行。业务 Web 构建仍有既有的依赖和分包体积提示。

### C6 只读增强进行记录

#### C6.1 任务查询

触及文件：`modules/orchestration/backend/observations.ts`（新增 `readTaskPage`、游标签名与作用域绑定、`capabilityRef` 投影）、`modules/orchestration/backend/public.ts`、`modules/orchestration/database/schema.ts`（scope 组合索引与任务主键/创建时间不可变触发器）、`foundation/console/contracts/snapshot.ts`、`foundation/console/backend/server.ts`（`GET /api/v1/tasks`）、`apps/server/src/console.ts`、`foundation/console/frontend/console.js`、`foundation/console/frontend/console.css`、`tests/integration/console-c6.test.ts`、`tests/e2e/console-check.mjs`、`docs/CONSOLE-DESIGN.md`。

失败反例先写：同毫秒 130 条跨页漏重、夹入其他租户/应用任务、第一页后插入新任务并更新旧任务、篡改/跨作用域/换筛选复用游标、非法上限与筛选、读取写库、修改 `id`/`created_at`。运行 `pnpm test:console` 初次 2 项失败（404/无 items），实现后 6/6 通过；`pnpm test:console:ui` 输出 `CONSOLE_PASS source`，验证任务筛选与清除。下一项 C6.2。

#### C6.2 关联检索

触及文件：`apps/server/src/console.ts`（新增 `buildAssociations`，模块/服务/能力/工作流双向索引；仅完整 `key@version` 建边）、`foundation/console/contracts/snapshot.ts`、`foundation/console/frontend/console.js`（筛选保留、返回轨迹、实体跳转、未绑定展示）、`foundation/console/frontend/console.css`、`tests/integration/console-c6.test.ts`、`tests/e2e/console-check.mjs`。

失败反例先写：同 key 两版本被不同流程消费、旧流程只声明任务名、跨模块/服务/能力/工作流索引缺失、跳转返回丢失筛选。`pnpm test:console` 初次 C6.2 失败（`orders.capabilities is not iterable`），实现后 6/6 通过；`pnpm test:console:ui` 通过 `CONSOLE_PASS source`，验证服务→能力→任务→返回能力→工作流→返回能力→返回服务的筛选保留。下一项 C6.3。

#### C6.3 历史流程

触及文件：`modules/orchestration/backend/observations.ts`（按作用域读取实例固定 `definition_json`/`resolved_json`，白名单投影步骤、next 边、执行/当前/尝试状态；损坏或缺失时退回事件视图）、`modules/orchestration/backend/public.ts`、`foundation/console/contracts/snapshot.ts`、`foundation/console/frontend/console.js`（历史流程面板、next 连接、未绑定与移除版本展示）、`tests/integration/console-c6.test.ts`、`tests/e2e/console-check.mjs`。

失败反例先写：实例创建后替换为已移除定义且步骤顺序打乱、next 回环与分支边、定义损坏/缺失、映射表达式与业务输入泄漏、跨域访问。`pnpm test:console` 初次因缺少 `history` 失败，实现后 8/8 通过；`pnpm test:console:ui` 通过 `CONSOLE_PASS source`，确认详情页显示历史流程定义与当前步骤。下一项 C6.4。

#### C6.4 时间窗指标

触及文件：`modules/orchestration/backend/observations.ts`（`readMetricFacts` 时间窗与当前队列事实聚合）、`modules/orchestration/backend/public.ts`、`modules/orchestration/database/schema.ts`（更新时间索引）、`foundation/console/contracts/snapshot.ts`（`Metrics` 协议）、`foundation/console/backend/server.ts`（`GET /api/v1/metrics?window=`）、`apps/server/src/console.ts`（固定时钟注入、服务/能力/Worker 指标与未知原因）、`foundation/console/frontend/console.js`、`foundation/console/frontend/console.css`、`tests/integration/console-c6.test.ts`、`tests/e2e/console-check.mjs`。

失败反例先写：窗口起止边界含/不含、零样本显示未知而非 0%、取消不计入成功率分母、重试形成两次尝试、迟 1ms 心跳离线、旧任务名不进入能力版本、跨租户数据与只读。`pnpm test:console` 初次 404 失败，实现后 8/8 通过；`pnpm test:console:ui` 通过 `CONSOLE_PASS source`，验证总览运行指标与 5m 时间窗切换。下一项 C6.5。

#### C6.5 采集隔离

触及文件：`foundation/runtime/server/database.ts`（只读连接与忙等待超时）、`apps/server/src/app.ts`（暴露实际库路径）、`apps/server/src/console.ts`（惰性只读连接、全量指标/快照走只读库、关闭连接、程序化选项）、`foundation/console/contracts/snapshot.ts`（`SamplingInfo` 与采样元数据）、`foundation/console/backend/collector.ts`（后台采集、缓存、过期标记、慢采样退避、失败隔离与统计）、`foundation/console/backend/server.ts`（令牌桶限频、429、采集生命周期、关闭清理）、`foundation/console/frontend/console.js`（采样耗时/体积展示与过期提示）、`tests/integration/console.test.ts`（失败注入改到采集路径并保留 503 脱敏断言）、`tests/integration/console-c6.test.ts`、`tests/e2e/console-check.mjs`（等待后台采样刷新）、`tests/performance/console-load.mjs`、`package.json`、`docs/CONSOLE-DESIGN.md`。

失败反例先写：文件库直接打开只读连接写入失败；缓存窗口内并发标签共享一次采样；超过过期时间标 `stale`；采集提供者抛出 `SQLITE_BUSY` 脱敏为 503 且恢复后回到 200；低容量令牌桶 429 `RATE_LIMITED`；零预算慢采样标记 `slow` 并退避；关闭后定时器、端口和无写入残留；10 万条合成任务下开关前后业务延迟与采样耗时/体积/处理量/错误数。`pnpm test:console` 首次 C6.5 两项失败（只读连接未拦截写入、`handle.stats` 不存在），实现后 10/10 通过；`pnpm test:console:ui` 通过 `CONSOLE_PASS source`；`pnpm test:console:load` 实测：任务 100,000，业务关闭基线 P50/P95 128.5/136.9 ms，开启并 4 个并发标签读取时 171.9/181.2 ms（单次采样阻塞峰值约 1.1 s），快照耗时 142 ms、约 34.5 KB，完整采样周期约 500 ms，控制台读取 104 次 0 错误，业务库写入 0，关闭后样本数不再增加、端口不可达、延迟回落到 127.1/139.6 ms。`pnpm test:architecture` 14/14 通过，`pnpm typecheck` 四套配置通过。

适用规模与限制：当前控制台与业务宿主同进程运行，同步 SQLite 聚合会占用业务事件循环；10 万条任务下默认 5 秒采样周期会带来约 0.55 秒的同步采样周期停顿和单次请求约 0.75～1.1 秒的峰值。该实现适用于本机调试和单机小规模观察；持续高频观察或更大规模应拆分为独立查询进程/只读副本后再评估。采样间隔/预算/限频当前通过程序化选项注入验证，尚未提供配置文件或环境变量开关。截至 C6.5 时 C7 受控管理、C8 适配器与 V1.2 其他任务尚未实施（V1.2 已完成；C7/C8 已由文末后续记录补充）；没有真实生产或远程部署验收。

### C6 完成状态

C6.1～C6.5 已连续完成并保留 C0～C5 的只读边界。最终集成测试覆盖任务稳定分页与筛选、完整版本双向关联与未绑定、历史定义白名单与事件回退、固定时钟时间窗指标与未知原因、只读连接与采集缓存/限频/过期/退避/关闭无残留；浏览器在 1440 与 375 像素宽度验证筛选、跨实体跳转返回、历史流程面板、总览指标与时间窗切换。其后已按用户授权进入并完成 C7（身份、授权、审计、命令账本与受控管理）与 C8（适配器与开发工具），见文末记录。

#### C6 最终验收

| 检查 | 最终复核证据 |
|---|---|
| 仓库内完整回归 | macOS，Node 26.11.1，pnpm 10.30.3。`pnpm verify` 退出码 0：主测试 73/73（含新增 7 项 C6 集成测试），四套 typecheck 通过，架构检查 14/14，脚手架 CLI 9/9，`S01_PROBE_PASS`，编译产物与分离部署通过，四种入口分别得到 `CONSOLE_PASS source/artifact/example/blank`，`pnpm test:console:load` 得到 `CONSOLE_LOAD_PASS` |
| C6.5 10 万条压测（仓库内 verify 实测） | 业务关闭基线 P50/P95 133.7/136.4 ms；开启控制台并 4 个并发标签读取 184.0/188.9 ms（最大 751.6 ms）；快照 154.0 ms、34.5 KB；完整采样周期 563.9 ms；控制台读取 108 次、0 错误、0 限频；业务库写入 0；关闭后样本数保持 2 不变、端口不可达、业务延迟回落到 133.9/136.3 ms |
| 仓库外冻结安装 | 从当前工作树复制到数据盘外部空目录，`pnpm install --frozen-lockfile` 成功，随后完整 `pnpm verify` 退出码 0：主测试 73/73、脚手架 9/9、`S01_PROBE_PASS`、`CONSOLE_PASS source/artifact/example/blank`、`CONSOLE_LOAD_PASS`。该次压测基线 143.2/150.1 ms，开启并 4 标签 182.8/190.0 ms（最大 738.5 ms），快照 148.6 ms、34.5 KB，周期 554.4 ms，读取 109 次 0 错误/0 写入，关闭后 139.5/152.2 ms、无残留 |
| 未完成与风险 | 截至 C6 验收时 C7 受控管理和 C8 适配器/开发工具尚未实施（已由后续 C7/C8 记录补充）；无真实生产部署或远程访问验收。控制台与业务共享事件循环，大数据量下采样仍会造成同步停顿；仅验证 Chromium，未验证其他操作系统。采样配置尚无文件/环境变量入口；旧 Worker 心跳仍只按任务类型上报，不保证精确版本可派发 |


### C7 / C8 受控管理与适配器

**范围**　在保持默认关闭、默认 `readonly` 和原只读接口不变的前提下追加：

- 契约：`foundation/console/contracts/commands.ts`（角色、权限、会话、动作描述、预览/提交/结果/账本/审计类型）、`foundation/console/contracts/adapters.ts`（部署/观测/工程检查/开发命令协议）。
- 后端：`foundation/console/backend/identity.ts`（可信身份文件严格校验、Bearer 常量时间比较、作用域绑定）、`foundation/console/backend/adapters.ts`（观测源并发采集、超时/过期/体积/结构校验与局部降级）、`foundation/console/backend/server.ts`（管理模式启动门禁、`/session`、观测/部署/检查路由、命令预览/提交/查询、审计查询、开发命令预览/提交）。
- 领域：`modules/orchestration/backend/console-commands.ts`（`ConsoleCommandService`：策略/实例/流程/部署动作的预览、确认、幂等、命令账本与审计；复用 V1.2 的 `change_previews`、`console_commands`、`console_command_transitions` 与治理/编排处理器）、`modules/orchestration/backend/public.ts`。
- 宿主与前端：`apps/server/src/console.ts`（管理命令服务、默认工程检查、受控开发工具）、`foundation/console/frontend/console.js`（按 `/session` 的 `canManage` 与 `canViewManagement` 显示管理/只读审计入口，支持动作/目标/原因、影响预览、确认、结果、最近命令与审计；只读 viewer 看不到入口，auditor 仅进入只读审计页）、`foundation/development/generators/module-cli.mjs`（新增只读 `plan`）。
- 验收：`tests/integration/console-c7.test.ts`、`tests/integration/console-c8.test.ts`、`tests/integration/console-s02.test.ts`、`tests/e2e/console-management-check.mjs`、`package.json`（`test:console:ui` 追加管理浏览器验收）。

**管理模式配置**

```text
AINS_CONSOLE_ENABLED=true
AINS_CONSOLE_MODE=management
AINS_CONSOLE_TOKEN=<32～256 位只读 viewer 令牌>
AINS_CONSOLE_IDENTITIES_FILE=/absolute/path/identities.json
```

身份文件形如 `{"identities":[{"id":"ops-1","token":"<32～256 位令牌>","roles":["operator"],"scope":{"tenantId":"demo-tenant","appId":"demo-app"}}]}`。文件严格校验：ID 与令牌唯一、令牌匹配 `[A-Za-z0-9_-]{32,256}`、角色属于 `observer|operator|publisher|auditor|admin`，且至少有一个身份覆盖宿主作用域。管理模式缺少命令服务或合法身份文件时启动失败，不会降级为只读或抢占业务端口。viewer 令牌即使配置在管理模式下仍固定为 `observer` 只读。角色权限：`observer` 只有 `read`；`operator` 增加 `command.read`、暂停/恢复、排空/取消排空、取消流程；`publisher` 增加能力弃用/退役发布；`auditor` 增加 `audit.read`、`command.read`；`admin` 拥有全部权限与 `deployment.operate`、`dev.command`。每次请求同时校验令牌、角色权限和 tenant/app 作用域。

**C7 受控管理语义**

- 动作：`capability.pause`、`capability.resume`、`capability.deprecate`、`capability.retire`、`instance.drain`、`instance.undrain`、`process.cancel`；宿主注入部署适配器时追加 `deployment.restart`、`deployment.scale`、`deployment.rollout`。
- 预览无副作用；绑定操作人、作用域、动作、目标、参数、基础策略修订号与 5 分钟有效期，阻塞项持久化在 `change_previews.blockers_json`。提交在同一事务中重查权限/预览/修订号并复核原始与新增阻塞项，受阻时返回 `409 PREVIEW_BLOCKED`（`details.blockers`），不消费预览、不写命令账本、不执行副作用；复用治理/编排公开处理器写入领域状态、命令账本与审计，预审计写入失败整体回滚。
- 同一操作人、同一幂等键、相同请求摘要返回原回执（`duplicate=true`）且不重复写审计/领域状态；请求摘要不同返回 `409 IDEMPOTENCY_CONFLICT`；已被消费、过期或修订号变化的预览返回 `409 PREVIEW_STALE`。预览在首次成功提交时以 `consumed_at`/`consumed_command_id` 原子单次消费，部署、`process.cancel` 与策略动作的并发/换键重放均只允许一个成功，旧库迁移保留历史命令并阻止旧预览跨键重放；无权限返回 `403`，跨作用域或不存在统一 `404`。
- 外部部署动作在执行前已持久化 `RUNNING` 命令并写入 `deployment.command.started` 预审计；预审计不可写时回滚且不调用适配器。超时、抛错或返回未知结果记为 `PENDING_RECONCILIATION`（不伪造失败），结果只保留稳定错误码与脱敏摘要、不保存原始异常文本；若执行后结果审计、账本更新或转换写入失败，账本转 `PENDING_RECONCILIATION` 并记录 `AUDIT_WRITE_FAILED` 或 `LEDGER_WRITE_FAILED` 及完整 `recovery` 元数据（`commandId`、`previewId`、`adapterId`、`action`、`targetType`、`targetId`、`params`），尽力补写转换与 `command.outcome_unknown` 兜底审计；账本 UPDATE 自身失败则返回脱敏 503 并保留 `RUNNING` 供后续扫描恢复。超过部署超时（默认 5000ms，非法值归一化回默认）加 1 秒的陈旧 `RUNNING` 部署命令在启动、读取和同键重试时无需原幂等键自动恢复为待核对，恢复异常隔离并只记录脱敏警告。同幂等键重试只返回原命令，不自动重复外部执行。
- 命令账本记录 `ACCEPTED → RUNNING → SUCCEEDED|FAILED|PENDING_RECONCILIATION` 转换；审计查询按作用域、目标、类型和操作人过滤，只返回脱敏前后摘要；预览、命令与审计可选返回业务可读的 `targetLabel`（缺失时不猜测），前端主视图不回显流程 UUID。`/session` 返回 `canManage` 与 `canViewManagement`，前端据此控制写表单与只读审计入口，后端仍独立校验角色权限与作用域。管理页面的确认操作要求先预览，确认失败可重试但不会盲目重放外部动作。

**C8 适配器与开发工具**

- 观测源由宿主通过 `ConsoleOptions.observations` 注入；`GET /api/v1/observations` 并发采集，隐藏非当前作用域源，单源超时/异常/结构非法/超过 64KB 只影响该源，状态为 `OK|STALE|TIMEOUT|UNAVAILABLE|INVALID`，不返回底层异常原文。
- 部署适配器通过 `ConsoleOptions.deployments` 注入；动作白名单固定为 `restart|scale|rollout`，参数按动作白名单和类型校验，拒绝 `script`、`command`、任意脚本路径等字段；`GET /api/v1/deployments` 只列出当前作用域目标，执行结果未知转 `PENDING_RECONCILIATION`。
- 工程检查 `GET /api/v1/engineering/checks` 默认检查模块入口完整性（`module-manifest`）、流程能力引用（`capability-references`）和能力目录（`capability-catalog`），只读并返回 `PASS|WARN|FAIL`。
- 开发工具 `POST /api/v1/dev/commands/preview` 与 `POST /api/v1/dev/commands` 默认不挂载：仅当宿主注入启用的开发工具（`AINS_CONSOLE_DEV_TOOLS=true`）且处于 management 模式。提交端要求 `admin` 的 `dev.command` 权限、`devTools.sourceWrite`、`AINS_CONSOLE_SOURCE_WRITE=true`，且 `NODE_ENV`、`AINS_ENVIRONMENT`、`root.environment`、`options.environment` 四个来源去首尾空白并忽略大小写后均不为 `production`。任一来源为生产时预览仍返回影响信息但 `allowed=false`、`writes=false`、`reason=SOURCE_WRITE_DISABLED`，提交返回 `403 SOURCE_WRITE_DISABLED` 且不调用 `module-cli`。动作只有固定模板 `create_module`：先调用 `module-cli plan` 列出将生成文件，确认后调用 `module-cli create`；`plan` 输出严格提取并校验最后一个合法计划对象，不提供任意命令、任意模板、在线编辑或生产源码写入。

**验证证据**

- `pnpm test`：138/138 通过（33 个测试文件；含 `console-c7.test.ts` 7 项、`console-c8.test.ts` 14 项、`console-s02.test.ts` 8 项）。C7 覆盖管理模式启动门禁、身份/角色/作用域/伪造令牌、预览/确认/审计/账本/幂等/冲突/过期修订、策略/流程取消/部署预览原子单次消费与并发换键重放、旧库迁移、能力暂停与流程取消、审计写失败回滚、重启后命令账本保留；C8 覆盖观测源降级/作用域/超时/体积、部署目标/白名单/参数校验/预览与提交复核阻塞、未知结果待核对且不重放、审计预写与执行后审计/账本/transitions 失败转待核对、陈旧 `RUNNING` 无原键自动恢复与启动异常隔离、`recovery` 元数据、工程检查、开发命令预览/确认/生产禁用/无写入真实模块计划。S02 另有异常原文四处脱敏、四源生产禁写、SQLite 250ms 忙等待与非法值归一化、多进程 WAL 冷启动验证。
- `pnpm test:console:ui`：`CONSOLE_PASS source` + `CONSOLE_MANAGEMENT_PASS`。真实浏览器中 viewer 无管理/审计入口；auditor 进入只读审计页且无写控件；admin/operator 仅见各自可用动作；管理模式标识为“管理模式”而非“只读”；阻塞项、零样本、命令状态、动作、错误码与审计事件中文化，原始代码与 UUID 折叠在可展开技术详情中且自动刷新保持展开状态/焦点；`INPUT` 与 `TEXTAREA` 在 10 秒自动刷新后保持焦点、草稿与选区；375px 当前导航横向可见且自动刷新不改变纵向滚动位置；无页面异常与令牌泄漏。
- 完整 `pnpm verify` 退出码 0（macOS，Node v26.11.1，pnpm 10.30.3）：四套 typecheck、契约检查与 Web 构建通过；主测试 138/138（33 个测试文件）；`test:e2e` 通过；`ARTIFACTS_PASS API_WORKER_WEB_SPLIT`、`CONSOLE_PASS artifact`；浏览器 `CONSOLE_PASS source`、`CONSOLE_MANAGEMENT_PASS`、`V12_UI_PASS A19 A20`；`S01_PROBE_PASS`；脚手架 CLI 9/9 与 `verify:scaffold` 通过（`exampleConsole=CONSOLE_PASS example`、`blankConsole=CONSOLE_PASS blank`、`noExamples=passed`）。`CONSOLE_LOAD_PASS`：100,000 条合成任务，关闭基线 P50/P95 87.6/92.4 ms（最大 98.6 ms），开启控制台并 4 并发标签 134.8/143.9 ms（最大 515.7 ms），采样耗时 97.1 ms、快照 37,053 B、完整周期约 379.3 ms、控制台读取 90 次 0 错误/0 限频、业务库写入 0，关闭后回落 75.9/87.7 ms 且残留检查为 false；同树重复运行有正常波动（上一轮 123.7/133.6 → 185.4/195.0 ms）。V1.2 的隔离检查点 B7 与 `v12-b1`～`v12-b7` 集成测试随主测试通过；C7/C8/S0x 修改了 `tools/flash/v12.mjs` 检查点允许范围之外的控制台文件，因此未重跑 `tools/flash/v12.mjs check`。

**已知限制**

- 可信身份是本地 JSON 文件加 Bearer 令牌的参考实现，不是生产 IdP、SSO、RBAC 服务或密钥轮换系统；令牌权限变更需更新文件并重启。浏览器仅在 Chromium 1440/375 宽度验证，未覆盖其他浏览器、操作系统、真实移动设备或桌面/移动壳。
- 部署适配器参考实现由测试注入本地模拟/桩适配器验证，未接入真实 Kubernetes/云平台；外部动作的幂等与核对依赖适配器遵守协议，超时或写回失败后的 `PENDING_RECONCILIATION` 仅持久化恢复元数据与审计，尚无自动 reconciler 或人工核对界面，需后续人工/运维流程核对。
- 管理页面覆盖策略/实例/流程动作与审计记录；部署动作 `scale/rollout` 的参数表单、观测源原样查看、工程检查与开发命令目前通过 API 验收，未提供完整页面表单；前端对已知错误码有中文化映射，未知错误码回退为通用提示并把原始代码放入技术详情。开发命令只支持 `create_module` 固定模板，生产禁写门禁覆盖四个运行环境来源但不替代操作系统文件权限隔离。
- SQLite 多进程验证覆盖 10 个子进程并发冷打开 WAL 文件库，不等于长期多实例共享数据库压力测试；忙等待/超时归一化只在本地合成库与锁实验下验证。控制台仍与业务宿主共享事件循环，100,000 条合成任务压测下采样仍会带来同步停顿，持续高频或更大规模需独立查询进程/只读副本。
- 所有验证均在本机单进程 SQLite、合成数据与可控时钟/桩适配器下完成；未验证真实生产部署、多实例共享数据库读写、远程身份、桌面/移动壳及真实外部系统回执核对。


#### C7 / C8 最终验收

| 检查 | 最终复核证据 |
|---|---|
| 完整回归 | `pnpm verify` 退出码 0；主测试 138/138（33 个测试文件）、typecheck 四套通过、`ARTIFACTS_PASS API_WORKER_WEB_SPLIT`、`CONSOLE_PASS artifact/source`、`CONSOLE_MANAGEMENT_PASS`、`V12_UI_PASS A19 A20`、`S01_PROBE_PASS`、脚手架 9/9、生成项目 `CONSOLE_PASS example/blank` |
| 控制台专项 | `console-c7.test.ts` 7/7、`console-c8.test.ts` 14/14、`console-s02.test.ts` 8/8；源码浏览器 1440/375 宽度下 viewer 隐藏管理/审计入口、auditor 只读审计、admin/operator 权限动作、预览→确认→账本/审计显示、阻塞项与错误码中文化、技术详情折叠与跨刷新保持、输入框/文本域焦点草稿选区保持、移动导航可见与滚动保持；无页面异常与令牌泄漏 |
| 性能基准 | `CONSOLE_LOAD_PASS`：100,000 条任务，关闭 P50/P95 87.6/92.4 ms；开启 + 4 并发标签 134.8/143.9 ms；采样 97.1 ms、快照 37,053 B、周期约 379.3 ms；90 次读取 0 错误/0 限流、业务写入 0；关闭后 75.9/87.7 ms 且无残留（上一轮 123.7/133.6 → 185.4/195.0 ms） |
| 边界与未完成 | 本机 JSON 身份 + Bearer 为参考实现，非生产 IdP；部署/观测适配器为宿主注入的桩/本地验证；管理页未提供部署参数表单与开发命令表单；未验证真实生产、远程访问、多实例共享数据库、桌面/移动壳；并发浏览器/采样开销见上，持续高频需独立进程/只读副本 |


### S01～S04 稳定性回归与第一阶段收官

S01（受控命令审计/账本/待核对与阻塞项）、S02（异常脱敏、四源生产禁写、SQLite 忙等待与多进程 WAL）、S03（管理模式标识、主视图去机器值与中文化、`auditor` 只读审计入口、焦点与移动导航保持）已分别通过独立复核。S04 逐项核对原始体检 10 项问题并补齐缺口，未改变业务运行时语义；全量 `pnpm verify` 在最终代码上首次运行退出码 0。

**10 项反例覆盖对照**

| 原体检问题 | 固化测试文件与用例 | 核心断言 |
|---|---|---|
| 1. 部署预览阻塞项禁止提交（原始、提交时新增、受阻 `process.cancel`） | `tests/integration/console-c8.test.ts`：`S01 部署预览阻塞项在预览与提交复核时均拒绝且无副作用`、`S01 修复：受阻 process.cancel 预览在服务端拦截且不写虚假成功审计` | 预览 `allowed=false`；提交 409 `PREVIEW_BLOCKED`；原始阻塞项清除后仍拒绝；提交复核新增阻塞项阻止执行且不消耗预览；受阻 `process.cancel` 不写命令/成功审计 |
| 2. 预览一次性消费防换幂等键重放（部署、`process.cancel`、策略，并发与旧库迁移） | `console-c8.test.ts`：`S01 部署预览原子单次消费且换键或并发均不重放`；`console-c7.test.ts`：`S01 策略预览原子单次消费且并发换键不重放`、`S01 process.cancel 预览原子单次消费且同键重试返回原命令`、`S01 既有数据库升级保留历史重复命令并阻止旧预览跨键重放` | 同键重复返回原命令；换键/并发 409 `PREVIEW_STALE`；仅一条命令；旧库保留历史重复命令并回填已消费预览，旧预览跨键拒绝 |
| 3. 外部部署成功后审计/账本/transition 故障转待核对，无原键自动恢复，含 `recovery` 与启动隔离 | `console-c8.test.ts`：`S01 部署命令审计不可写时执行前拒绝、执行后回写失败转待核对且不重放`、`S01 修复：transition 写入失败不改标审计错误且兜底审计与待核对落盘`、`S01 修复：账本 UPDATE 失败返回 503 而非合成待核对，恢复写后读取超时恢复且不重放`、`S01 修复：进程重启后陈旧 RUNNING 部署命令无需原幂等键自动恢复且不重放`、`S01 修复：适配器超时待核对结果包含完整 recovery 元数据`、`S01 收口：启动与读取扫描隔离陈旧恢复异常，后续重试可恢复且不拖垮服务`、`S01 收口：非法 deploymentTimeoutMs 归一化默认值且无 Timeout 告警`、`tests/integration/console-s02.test.ts`：`S02 部署异常脱敏：异步拒绝、同步抛错和超时均不泄露原始错误并保留 recovery` | 预审计失败不调用外部适配器；执行后审计/账本/transition 失败落 `AUDIT_WRITE_FAILED`/`LEDGER_WRITE_FAILED` 与完整 `recovery`；重试不重放；陈旧 `RUNNING` 启动/读取/重试自动转待核对；恢复异常隔离且警告脱敏 |
| 4. 适配器异常原文脱敏（响应/命令列表/详情/审计） | `console-s02.test.ts`：`S02 部署异常脱敏：异步拒绝、同步抛错和超时均不泄露原始错误并保留 recovery` | 异步拒绝、同步抛错、超时、plan 异常均只返回稳定错误码；响应、命令列表、详情、审计及数据库行不含路径/令牌/原始文本 |
| 5. 生产环境源码写入门禁四源 | `console-s02.test.ts`：`S02 生产环境源码写入门禁同时覆盖 NODE_ENV、AINS_ENVIRONMENT 与 environment 选项`；`console-c8.test.ts`：`C8 工程检查只读、开发命令预览确认门禁与生产禁写` | `NODE_ENV`、`AINS_ENVIRONMENT`、`root.environment`、`options.environment`（含大小写/空白归一化及不能被非生产选项覆盖）任一为 `production` 时预览 `allowed=false`、提交 403 `SOURCE_WRITE_DISABLED` 且不调用写入 |
| 6. SQLite 只读忙等待 250ms、非法值归一化、多进程 WAL 冷启动 | `console-s02.test.ts`：`S02 SQLite 只读连接严格应用 timeoutMs、非法值归一化且写锁下短超时失败`、`S02 控制台 dbTimeoutMs 全部非法值安全回退 250 且 0/-0 不触发 TypeError`、`S02 控制台读路径与命令写路径遇 SQLITE_BUSY 返回脱敏 503 且不泄露 SQLite 文本`、`S02 多进程并发冷打开同一 SQLite 文件库零 database is locked 失败` | 只读连接 250ms 生效、默认写连接 5000ms、非法值归一化且不抛 TypeError；锁超时返回脱敏 503；10 个子进程两轮并发冷启动 WAL 无 `database is locked` |
| 7. 管理模式动态标识（不显示“只读”） | `tests/e2e/console-management-check.mjs`（`CONSOLE_MANAGEMENT_PASS`） | admin/operator 顶栏为“管理模式/本机 · 受控管理模式”，不含“只读”；viewer 为“只读”；auditor 为“只读审计” |
| 8. 主视图去机器值与中文化（阻塞项、零样本、状态/动作/错误码/审计事件、无 UUID、技术详情折叠且跨刷新保持） | `tests/e2e/console-check.mjs`（`CONSOLE_PASS`）、`tests/e2e/console-management-check.mjs`（`CONSOLE_MANAGEMENT_PASS`）、`tests/integration/console-c6.test.ts`（零样本/未知原因） | 概览 `NO_SAMPLES`/机器字段不直出且零样本不重复；阻塞项中文去重、原始代码仅在技术详情；`SUCCEEDED`/`PENDING_RECONCILIATION`、动作、错误码与审计事件中文、原始代码折叠；主视图无流程 UUID；技术详情按需折叠，自动刷新后保持展开项与焦点 |
| 9. `auditor` 只读审计入口与前后端权限一致 | `console-c7.test.ts`：`C7 身份、角色权限、作用域与伪造凭据`；`console-management-check.mjs`（`CONSOLE_MANAGEMENT_PASS`） | `/session` 对 auditor 返回 `canManage=false`、`canViewManagement=true`，可读 `/commands`、`/audit`，写预览 403；viewer 无入口且读写路由被拒；auditor 浏览器仅有只读审计页与只读提示、无写控件；admin/operator 权限动作与审计面板按角色隔离 |
| 10. 10 秒自动刷新保持输入框（含 `TEXTAREA`）焦点/草稿/选区；375px 移动导航可见且滚动不跳顶 | `console-management-check.mjs`（`CONSOLE_MANAGEMENT_PASS`）、`console-check.mjs`（`CONSOLE_PASS`） | `INPUT`、`SELECT`、`TEXTAREA` 刷新后保持焦点/值/选区（`INPUT`/`TEXTAREA` 走 10 秒自动刷新）；375px 无横向溢出、当前导航项可见、自动刷新后 `scrollY` 不变 |

**文档同步要点**

- `docs/CONSOLE-DESIGN.md`：补充稳定错误码 `PREVIEW_BLOCKED`、`AUDIT_WRITE_FAILED`、`LEDGER_WRITE_FAILED` 与 `recovery` 元数据；补充 `deployment.command.started` 预审计、陈旧 `RUNNING` 自动恢复与异常隔离；补充 `/session.canViewManagement`、可选 `targetLabel`、四源生产环境源码写入门禁；补充控制台只读连接 250ms 与通用 5000ms 忙等待/非法值归一化，以及管理模式标识、本地化、技术详情和 375px 交互口径。
- `docs/ai/CONSOLE.md`：更正 C7/C8 的测试数量、浏览器验收范围与限制说明，补充 S01～S04 覆盖对照与本轮 `pnpm verify`/压测实测数据；保留尚无自动 reconciler、真实部署未接入、仅 Chromium、本机参考身份等未验证边界，不夸大验收范围。

**S04 补充与额外修复**

- 核对发现 10 项问题均已有自动化覆盖；S04 仅补齐四个断言缺口并补充前端新错误码映射：策略预览并发换键单次消费测试、viewer 读写路由被拒断言、`INPUT` 10 秒自动刷新焦点/选区测试、`PENDING_RECONCILIATION`/`LEDGER_WRITE_FAILED` 中文与原始代码折叠测试；`console.js` 新增 `AUDIT_WRITE_FAILED`、`LEDGER_WRITE_FAILED`、`IDEMPOTENCY_CONFLICT`、`SOURCE_WRITE_DISABLED`、`MODULE_PREVIEW_FAILED` 的中文标签与指引。
- 全量 `pnpm verify` 未因 S01～S03 改动出现失败，无需修改业务运行时逻辑。

**S04 最终实测结果（2026-12-24，macOS，Node v26.11.1，pnpm 10.30.3）**

| 阶段 | 实测结果 |
|---|---|
| `pnpm verify` 总退出码 | 0 |
| 类型/契约/构建 | 四套 `tsc` 通过；`check:contracts` 通过；Web 构建通过（保留既有依赖体积提示） |
| 主测试 | 33 个测试文件，138/138 通过 |
| `test:e2e` | API/Worker E2E 通过 |
| `test:artifacts` | 构建 server/worker/local-kit；`ARTIFACTS_PASS API_WORKER_WEB_SPLIT`；`CONSOLE_PASS artifact` |
| `test:console:ui` | `CONSOLE_PASS source`、`CONSOLE_MANAGEMENT_PASS` |
| `test:console:load` | `CONSOLE_LOAD_PASS`：100,000 任务；关闭基线 P50/P95 87.6/92.4 ms（最大 98.6 ms）；开启 + 4 并发标签 134.8/143.9 ms（最大 515.7 ms）；采样 97.1 ms、快照 37,053 B、周期 379.3 ms；90 次控制台读取 0 错误/0 限流、业务库写入 0；关闭后 75.9/87.7 ms，无残留；上一轮同树实测 123.7/133.6 → 185.4/195.0 ms |
| `test:ui` | `V12_UI_PASS A19 A20` |
| `test:s01` | `S01_PROBE_PASS` |
| `test:scaffold` / `verify:scaffold` | 脚手架 CLI 9/9；`exampleConsole=CONSOLE_PASS example`、`blankConsole=CONSOLE_PASS blank`、`noExamples=passed`；`scaffold smoke passed` |

**遗留风险与未验证边界**

- 真实生产身份、远程访问、真实 Kubernetes/云部署、外部回执核对与自动 reconciler 均未实现/未验证；`PENDING_RECONCILIATION` 目前依赖审计、`recovery` 字段与人工运维跟进。
- SQLite 多进程冷启动和锁超时已测，但未验证长期多实例共享数据库并发写、超大历史数据迁移耗时或断电恢复；控制台与业务同进程，100k 合成任务下单次采样仍有约 0.15s 聚合阻塞。
- 浏览器仅验证 Chromium 1440/375 宽度；管理页面未提供部署参数表单、观测源视图、工程检查与开发命令表单；前端中文化对未知错误码采用通用回退而非逐码穷举。
- 四源生产禁写门禁与本地 JSON 身份属于控制台层校验，不构成完整操作系统权限沙箱或生产 IAM。
