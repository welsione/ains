# AINS Console 开发计划与接手记录

## 直接发给 DeepSeek 的提示词

```text
在当前 AINS 工作树接续开发控制台。先读 docs/CONSOLE-DESIGN.md、docs/ai/CONSOLE.md、docs/ENGINEERING-ARCHITECTURE.md，再核对 git status、未跟踪文件、测试和实际源码。不要根据旧提交恢复文件。保留其他人改动、S01、旧测试与所有数据。不提交、不推送、不启动 V1.2 任务，不清理原工作区。

先读 docs/ai/CONSOLE.md 末尾运行记录，复核已通过项目。当前接手点为 C6.1，若已有后续记录则从第一个未完成项开始。一次连续做到 C6.5，不要逐项等我回复。每步先写会失败的反例，最小实现后复跑，核对模块边界和数据作用域，更新 docs/ai/CONSOLE.md 的运行记录，再连续执行下一项。不要将已完成项重写一遍。不得通过弱化断言、假数据、假按钮、跳过交付项目或复制当前仓库依赖来过关。不访问真实数据库和线上服务。所有端口、旧库和故障实验用临时副本、临时端口和合成数据。不要把令牌、日志原文、绝对路径、业务输入输出写入报告。若上次任务中断，先复核改动和最后一个通过的命令。

本次可连续完成 C0～C6 的本地只读工作。管理写入 C7、外部部署和源码修改 C8 仅在另行明确授权相应阶段后实施。只读查询不可触发 sweepTimeouts、心跳、派发、重试或写库。管理端默认关闭，与业务 Web/API 独立，失败时不能抢占端口或中断业务。保持主工程、编译产物、默认生成项目及 --no-examples 项目一致。完成前在仓库外从当前源码清单重新冻结安装，跑 pnpm verify 和所有新增验收，报告真实结果、限制和未完成项。
```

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

C0～C5 已实现。仓库外冻结安装与完整回归通过。下一项从 **C6.1** 开始。C7、C8 尚未开发，首版没有暂停、恢复、重试、部署、在线编辑和用户权限管理。没有生产或远程访问验收。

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

适用规模与限制：当前控制台与业务宿主同进程运行，同步 SQLite 聚合会占用业务事件循环；10 万条任务下默认 5 秒采样周期会带来约 0.55 秒的同步采样周期停顿和单次请求约 0.75～1.1 秒的峰值。该实现适用于本机调试和单机小规模观察；持续高频观察或更大规模应拆分为独立查询进程/只读副本后再评估。采样间隔/预算/限频当前通过程序化选项注入验证，尚未提供配置文件或环境变量开关。C7 受控管理、C8 适配器与 V1.2 其他任务仍未实施；没有真实生产或远程部署验收。

### C6 完成状态

C6.1～C6.5 已连续完成并保留 C0～C5 的只读边界。最终集成测试覆盖任务稳定分页与筛选、完整版本双向关联与未绑定、历史定义白名单与事件回退、固定时钟时间窗指标与未知原因、只读连接与采集缓存/限频/过期/退避/关闭无残留；浏览器在 1440 与 375 像素宽度验证筛选、跨实体跳转返回、历史流程面板、总览指标与时间窗切换。下一步按授权另行进入 C7（身份、授权、审计、命令账本与受控管理）或 C8，不在本次范围。

#### C6 最终验收

| 检查 | 最终复核证据 |
|---|---|
| 仓库内完整回归 | macOS，Node 26.11.1，pnpm 10.30.3。`pnpm verify` 退出码 0：主测试 73/73（含新增 7 项 C6 集成测试），四套 typecheck 通过，架构检查 14/14，脚手架 CLI 9/9，`S01_PROBE_PASS`，编译产物与分离部署通过，四种入口分别得到 `CONSOLE_PASS source/artifact/example/blank`，`pnpm test:console:load` 得到 `CONSOLE_LOAD_PASS` |
| C6.5 10 万条压测（仓库内 verify 实测） | 业务关闭基线 P50/P95 133.7/136.4 ms；开启控制台并 4 个并发标签读取 184.0/188.9 ms（最大 751.6 ms）；快照 154.0 ms、34.5 KB；完整采样周期 563.9 ms；控制台读取 108 次、0 错误、0 限频；业务库写入 0；关闭后样本数保持 2 不变、端口不可达、业务延迟回落到 133.9/136.3 ms |
| 仓库外冻结安装 | 从当前工作树复制到数据盘外部空目录，`pnpm install --frozen-lockfile` 成功，随后完整 `pnpm verify` 退出码 0：主测试 73/73、脚手架 9/9、`S01_PROBE_PASS`、`CONSOLE_PASS source/artifact/example/blank`、`CONSOLE_LOAD_PASS`。该次压测基线 143.2/150.1 ms，开启并 4 标签 182.8/190.0 ms（最大 738.5 ms），快照 148.6 ms、34.5 KB，周期 554.4 ms，读取 109 次 0 错误/0 写入，关闭后 139.5/152.2 ms、无残留 |
| 未完成与风险 | C7 受控管理和 C8 适配器/开发工具未实施；无真实生产部署或远程访问验收。控制台与业务共享事件循环，大数据量下采样仍会造成同步停顿；仅验证 Chromium，未验证其他操作系统。采样配置尚无文件/环境变量入口；旧 Worker 心跳仍只按任务类型上报，不保证精确版本可派发 |
