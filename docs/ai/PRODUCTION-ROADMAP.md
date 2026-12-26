# AINS 生产化路线图

审计日期：2026-12-26  
审计对象：`welsione/ains` 当前 `main`（包版本 `0.1.0`）  
审计方法：直接阅读运行时、模块、宿主、脚手架、验收脚本与既有设计/验收文档，不以 README 摘要代替实现。  
文档性质：内部工程审计与可执行演进计划。本 PR **只新增本文**，不改生产代码，供负责人审阅后再拆 PR。

配套阅读：

- [平台蓝图](../PLATFORM-BLUEPRINT.md)（生产目标栈与 Phase 0～3）
- [DESIGN-V1](../DESIGN-V1.md)（身份、隔离、流程语义）
- [工程架构](../ENGINEERING-ARCHITECTURE.md)（模块边界、迁移记录、`vendor/ains` 交付）
- [服务与能力设计](../SERVICE-CAPABILITY-DESIGN.md)（V1.2 语义、P1 生产验证）
- [控制台设计](../CONSOLE-DESIGN.md) / [CONSOLE 实施记录](CONSOLE.md)
- [V1.2 验证记录](V1.2-RESULTS.md) / [RD2 验证记录](RD2-RESULTS.md)
- [README 当前边界](../../README.md#当前边界与生产须知)

---

## 0. 一页结论

AINS `0.1.0` 是一份**语义完整、门禁认真、边界清楚的单机参考实现**，覆盖契约生成、模块隔离、流程状态机、V1.2 会话租约、本地控制台与独立应用脚手架。它已经把「本地可验证的平台语义」做扎实了。

公开文档对此是诚实的：README、V1.2-RESULTS B7、CONSOLE 已知限制、RD2 已知限制都写明演示身份、单机 SQLite、冻结 `vendor/ains` 快照。本次代码级审计确认这些限制**全部落在实现里**，并且还有若干文档未单独点名、但会在上线时立刻出事的缺口：

1. 主业务 API 的租户/用户身份完全来自可伪造请求头，缺省回落到 `demo-tenant` / `demo-user`。
2. 默认 Worker 凭据是 `local-worker` / `local-worker-token`；旧协议 `/api/tasks/poll|report` 无 Worker 认证，且 `reportTask` 不校验 `worker_id`。
3. 公开仓库 CI 只跑 `pnpm verify:public`，完整 `pnpm verify`（含 V1.2、控制台、架构全套、产物验收）因 `examples/order-analysis` 不在公开树而**永远不会在 CI 执行**。
4. Schema 演进靠 `CREATE TABLE IF NOT EXISTS` + `ensureColumn` 补列，没有迁移序号、校验和与回滚。
5. 生成应用以 `tsx` 跑源码，编译产物路径、容器、备份、升级 CLI 均未交付。

演进策略：**保留契约、状态机语义、模块边界和门禁哲学；按阶段替换信任边界、持久化、交付与观测。** Phase 1 继续使用本地 `WorkflowRuntime`。蓝图把 Conductor / NATS / 微服务写成生产目标，当前代码已经用本地运行时实现了同一套语义；先把单租户小团队跑稳，再换数据面与身份面。

**建议立刻开工的第一个 Milestone：Phase 0 / M0.1「公开门禁与生产失败关闭」。** 它不改流程语义，但能阻止后续生产化 PR 在看不见的回归上合并，并让 `AINS_ENVIRONMENT=production` 拒绝演示默认值。

---

## 1. 审计范围与判定口径

### 1.1 读过的实现

| 区域 | 关键路径 |
|---|---|
| HTTP / 身份 / 错误 | `foundation/runtime/server/http.ts`、`apps/server/src/app.ts`、`apps/server/src/main.ts` |
| SQLite | `foundation/runtime/server/database.ts`、`modules/orchestration/database/schema.ts`、`foundation/runtime/server/records.ts` |
| 编排与 Worker | `modules/orchestration/backend/{workflow-runtime,sessions,routes,eligibility}.ts`、`foundation/runtime/worker/{loop,session-loop}.ts`、`apps/worker/src/main.ts` |
| 控制台 | `foundation/console/backend/{server,identity}.ts`、`apps/server/src/console.ts` |
| 脚手架与交付 | `foundation/development/generators/{local-kit,build}.mjs`、`foundation/development/scaffold/src/{create,kit}.mjs`、`templates/application/` |
| 验收 | `package.json`、`.github/workflows/ci.yml`、`scripts/verify-public.sh`、`foundation/development/checks/test-runner.mjs` |

### 1.2 严重程度

| 级别 | 含义 |
|---|---|
| **Blocker** | 一旦离开本机回环或进入真实数据，就会造成未授权访问、状态被伪造、或无法安全升级。生产上线前必须关闭。 |
| **High** | 不立刻等于被攻破，但会使单租户生产不可运维、不可恢复，或让 CI 漏掉核心回归。 |
| **Medium** | 规模、体验、可维护性债务；可在对应阶段消化，但路线图必须排期。 |

本文把「文档已声明的演示限制」和「实现中的真实缺口」分开写。前者属于已知参考实现边界，后者是即使按文档部署也仍然存在的工程债。

---

## 2. 现状深度体检（Code-level Audit）

### 2.1 当前系统实际是什么

启动路径：

1. `apps/server/src/main.ts` 调用 `buildRootApp()`，默认监听 `HOST=127.0.0.1`、`PORT=8787`。
2. `apps/server/src/app.ts` 打开单一 `DatabaseSync`，在同一事务路径上执行 `ensureOrchestrationSchema` / `ensureGovernanceSchema`。
3. 业务请求经 Fastify 进入模块路由；`contextFromRequest()` 从 `x-tenant-id` / `x-app-id` / `x-user-id` 取作用域。
4. 浏览器客户端 `foundation/runtime/web/api.ts` **不发送**这些头，因此页面操作全部落在演示默认作用域。
5. Worker 进程 `apps/worker/src/main.ts`：能力任务走 v2 会话协议；无 `@` 的旧任务类型仍走 `/api/tasks/poll`。
6. 控制台默认关闭；开启后另绑 `127.0.0.1`，Bearer 令牌，管理模式要求本地身份文件。
7. `pnpm create:app` 把 `dist/local-kit` 校验后拷入生成项目的 `vendor/ains/`。平台仓库根目录没有 `vendor/`。

这与蓝图「Demo 本地依赖 / 生产替换」一致，也与 EA-1「独立应用冻结运行包」一致。问题不在于它自称生产，而在于若有人把 `HOST=0.0.0.0` 或反向代理指过来，当前默认配置**不会失败关闭**。

---

### 2.2 Blocker

#### B1. 主 API 身份是客户端请求头，缺省即演示租户

**位置：** `foundation/runtime/server/http.ts` 11–25 行；调用面覆盖编排、治理、记录、上下文。

```11:25:foundation/runtime/server/http.ts
export function contextFromRequest(
  request: FastifyRequest,
  defaults: TenantContextDefaults = {},
): TenantContext {
  const headers = request.headers;
  const pick = (name: string, fallback: string): string => {
    const raw = headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return (value ?? '').toString().trim() || fallback;
  };
  return {
    tenantId: pick('x-tenant-id', defaults.tenantId ?? 'demo-tenant'),
    appId: pick('x-app-id', defaults.appId ?? 'demo-app'),
    userId: pick('x-user-id', defaults.userId ?? 'demo-user'),
  };
}
```

**代码事实：**

- 无 Cookie、无会话、无 JWT、无 mTLS。
- 头缺失时静默使用 `demo-*`，浏览器因此「能用」。
- Schema 里已有 `tenant_id` / `app_id` 列，查询也带作用域过滤；隔离测试（RD2 盲测、V1.2 A14/A20）证明的是「换头就换作用域」。调用方可以自行改头。
- DESIGN-V1 已写明：模板请求头只模拟可信上下文，生产必须由网关或令牌派生。

**生产后果：** 任何能打到 API 的调用方都可以列出/启动/取消任意租户流程，读写任意 `ains_records`。这是多租户列存在、信任边界不存在。

**对应阶段：** Phase 1 必须替换；Phase 0 至少让 `production` 环境拒绝演示默认值。

---

#### B2. 默认 Worker 共享密钥，且默认开启

**位置：** `modules/orchestration/backend/sessions.ts` 201–223 行；`apps/server/src/app.ts` 267–268 行；`apps/worker/src/main.ts` 111–112 行；`foundation/runtime/worker/session-loop.ts` 61–69 行。

```201:223:modules/orchestration/backend/sessions.ts
export function defaultLocalWorkerIdentity(
  env: NodeJS.ProcessEnv = process.env,
): LocalWorkerIdentityConfig {
  const flag = (env.AINS_LOCAL_IDENTITY ?? '').trim().toLowerCase();
  if (flag === 'disabled' || flag === 'off' || flag === '0' || flag === 'false') {
    return { mode: 'local', principals: [] };
  }
  return {
    mode: 'local',
    principals: [
      {
        principalId: env.WORKER_PRINCIPAL ?? 'local-worker',
        token: env.WORKER_TOKEN ?? 'local-worker-token',
        scopes: [
          {
            tenantId: env.DEMO_TENANT_ID ?? 'demo-tenant',
            appId: env.DEMO_APP_ID ?? 'demo-app',
          },
        ],
```

**代码事实：**

- 未设置 `AINS_LOCAL_IDENTITY=disabled` 时，服务端接受公开默认 token。
- Worker 客户端同样回落到同一默认值。
- v2 路径本身有 `timingSafeEqual`、作用域检查、会话绑定、租约令牌哈希（V1.2 B3/B4 已验收）。问题是**密钥材料是演示常量**。
- V1.2-RESULTS B3 已写：仅本地参考身份与固定本地 token。

**生产后果：** 知道默认 token 即可注册会话、领取能力任务、回报结果。

**对应阶段：** Phase 0 生产失败关闭；Phase 1 换成可轮换的服务凭据。

---

#### B3. 旧协议任务接口无认证，回报不绑定领取者

**位置：**

- 路由：`modules/orchestration/backend/routes.ts` 249–283 行
- 领取：`modules/orchestration/backend/workflow-runtime.ts` `pollTask` 813–888 行（`workerId` 来自请求体，并写入心跳）
- 回报：同文件 `reportTask` 973–1016 行（校验租户、attempt、LEASED、截止时间；**不比较** `task.worker_id`）
- 客户端：`foundation/runtime/worker/loop.ts` 48–54 行只发送租户头

对照：v2 回报 `reportTaskV2` 1228–1236 行校验 `sessionId` 与 `leaseToken` 哈希。旧路径没有等价物。

**生产后果：** 持有租户头（或使用默认演示租户）即可用任意 `workerId` 领取旧任务；知道 `taskId` + `attempt` 即可伪造完成。能力任务已被 `SESSION_BOUND_TASK` 挡住，但旧协议仍挂在主路由上。空白 `--no-examples` 应用若无旧任务类型，暴露面较小；平台默认宿主与带示例应用仍注册这些路由。

**对应阶段：** Phase 0 在 production 禁用或加同等认证；Phase 1 默认只保留 v2。

---

#### B4. 管理写操作的「操作者」可被请求头伪造

**位置：** `modules/orchestration/backend/routes.ts` 103–115、478–487 行。

```103:115:modules/orchestration/backend/routes.ts
function requireOperator(context: TenantContext): void {
  const userId = context.userId ?? '';
  const allowList = (process.env.AINS_OPERATORS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (userId.startsWith('admin') || allowList.includes(userId)) return;
  throw new HttpError(
    403,
    'OPERATOR_FORBIDDEN',
```

**代码事实：**

- `x-user-id: admin` 或 `admin-anything` 即可 `POST /api/v2/changes/preview` 与 `POST /api/v2/changes`。
- 读接口（能力、审计、对账）连这层弱门禁都没有，只靠 B1 的作用域头。
- V1.2-RESULTS B6/B7 已声明当前操作者模型属于本地参考实现，生产需接入真实身份与授权。控制台管理模式走另一套本地 JSON + Bearer（`foundation/console/backend/identity.ts`），与主 API 操作者模型未打通。CONSOLE-DESIGN 写明：控制台凭据与原业务接口授权相互独立。

**生产后果：** 暂停/恢复/排空等策略变更可被任意调用方执行。

**对应阶段：** Phase 1 用真实登录主体替换 `requireOperator`；控制台远程化放到 Phase 2，且必须先满足 CONSOLE-DESIGN「禁止把本地端口直接发布到公网」。

---

#### B5. 公开 CI 跑不到核心回归

**位置：** `.github/workflows/ci.yml` 20–23 行；`package.json` 19–20 行；`scripts/verify-public.sh`。

```20:23:.github/workflows/ci.yml
      - run: pnpm verify:public
      - name: Run full demo suite when the optional modules are present
        if: hashFiles('examples/order-analysis/modules/**/module.json') != ''
        run: pnpm verify
```

公开树当前 **没有** `examples/`。因此 GitHub CI 对每个 PR 只执行 `verify:public`。

`verify:public` 实际覆盖：

- 契约生成/检查，以及 web/server/worker 三套 typecheck（**不含** `typecheck:test`）
- 少量测试：`architecture/{foundation-runtime,module-manifest}`、`codegen/watch`、`integration/{clean,legacy-data-hint,rapid-module,rd2-*}`
- 脚手架 copy-safety、全量 `pnpm build`、空白应用创建与 RD2 浏览器脚本、控制台 smoke

`verify:public` **不覆盖**：

- `tests/architecture/architecture-check.test.ts`（导入图/私有导入）
- `tests/integration/v12-b1`～`v12-b7`（V1.2 A01–A20）
- `console-*.test.ts`、`management.test.ts`、`a01`～`a03`
- `pnpm test` 全量（`test-runner.mjs` 会扫 `tests/`、`modules/`、`examples/`）
- `test:artifacts`、`test:console:ui|load`、平台 `test:ui`、`verify:scaffold`

RD2-RESULTS 记录带示例副本上 `pnpm verify:core` 曾达到 172 项测试通过。这些证据目前依赖本地私有示例树，公开 CI 无法复现。

**生产后果：** 编排、租约、控制台、模块边界回归可以在公开 PR 上合并。生产化改造会同时碰这些区域，门禁缺口会放大每一次后续变更的风险。

**对应阶段：** Phase 0 第一件事。

---

### 2.3 High

#### H1. CORS 反射任意 Origin，并放行身份/Worker 头

**位置：** `apps/server/src/app.ts` 291–303 行。

`origin: true` 加上 `x-tenant-id`、`x-worker-token` 等允许头。本机 Vite 开发需要跨域；一旦 API 对浏览器可达，恶意页面可以带自定义作用域头调用。默认 `HOST=127.0.0.1` 降低了暴露，但 `main.ts` 允许改成任意地址，没有与 production 绑定的拒绝逻辑。

#### H2. 主 API 缺少控制台已有的基础防护

对照：

| 能力 | 主 API `buildRootApp` | 控制台 `listenConsole` |
|---|---|---|
| 绑定地址 | 环境变量，默认可改 | 写死 `127.0.0.1`（`server.ts` 173 行） |
| 限流 | 无 | `createRateLimiter`（默认容量 120） |
| Origin/Host 检查 | 无 | 有 |
| 错误脱敏 | 非 `HttpError` 回传 `error.message`（`http.ts` 42–48 行） | 对外 `UNAVAILABLE` |
| 生产禁写源码 | 不适用 | 四源 production 门禁 |

Fastify 默认 `bodyLimit` 仍在，但无显式 `requestTimeout` / 连接防护。同步 SQLite 写会堵住事件循环，放大慢请求影响。

#### H3. Schema 演进停留在补列，缺少迁移系统

**位置：** `foundation/runtime/server/database.ts` 97–113 行 `ensureColumn`；`modules/orchestration/database/schema.ts` 486–529 行连续补列；`foundation/runtime/server/records.ts` 33–39 行每次注册都 `CREATE TABLE IF NOT EXISTS ains_records`。

代码事实：

- 无 `schema_migrations` / `PRAGMA user_version`。全库检索无迁移序号表。
- `ensureColumn` 只能加列，不能改类型、不能重建约束、不能回滚。
- `PRAGMA table_info(${table})` 与 `ALTER TABLE ${table} ADD COLUMN ${column}` 拼接标识符。当前调用方传入常量，今天安全，API 本身不可交给不可信输入。
- 标准记录模块把业务字段放进 JSON `payload`，加可选字段可以不改表；改类型、删字段、改模块 ID 时，RAPID-DEVELOPMENT 明确「生成器不会迁移历史记录」。
- ENGINEERING-ARCHITECTURE 已规定未来迁移记录键为「数据库范围 + 模块 ID + 迁移序号 + 校验值」。实现尚未落地。EA 范围也写明完整迁移框架后置。

V1.2-RESULTS 提到旧库「先建依赖新列的索引会失败」，已靠调整补列顺序修补。这证明当前策略能支撑 Demo 升级，不能支撑生产发布列车。

#### H4. 对账只创建、不闭环

**位置：** `workflow-runtime.ts` 1866–1904、2116–2140 行插入 `status='OPEN'`；`routes.ts` 408–454 行只提供 `GET /api/v2/reconciliation`（`LIMIT 200`）。全库无 `UPDATE reconciliation_items`。

`EXTERNAL_WRITE` 租约超时会把任务标 `TIMED_OUT`、流程失败，并留下 OPEN 对账项。CONSOLE 已知限制写明：`PENDING_RECONCILIATION` 依赖人工跟进，尚无自动 reconciler 或人工核对界面。

生产上，外部写入超时是常态（网络闪断、Worker 被杀）。没有 resolve / 补偿 / 重开流程的命令，运维只能改库。

#### H5. `vendor/ains` 是一次性快照，没有升级通道

**位置：**

- 构建：`foundation/development/generators/local-kit.mjs` 189–216 行，`version` / `platformVersion` 写死 `0.1.0`
- 交付：`foundation/development/scaffold/src/kit.mjs` 校验 SHA-256、拒绝符号链接后拷贝
- 文档：README、SCAFFOLD、RD2-RESULTS 均写明已生成应用不自动升级
- CLI：`create.mjs` 只有 create，没有 `upgrade` / `doctor` / diff

完整性校验本身是优点。缺口是：平台修了 B1–B4 这类问题后，已生成应用继续跑旧 `vendor/ains` 编译产物，且没有任何命令告诉负责人「你落后了」。

EA 写过升级前应检查契约影响、在途实例与本地修改。这些检查今天不存在。

#### H6. 生成应用没有生产启动路径

**位置：** `templates/application/package.json` 16–18 行：`start` / `worker` 使用 `node --import tsx`；只有 `build:web`。  
平台 `foundation/development/generators/build.mjs` 能产出 `dist/server`、`dist/worker`，启动器强制 `DEMO_DATA_DIR` 为部署目录外的绝对路径，并由 `test:artifacts` 验收。该工具链**没有**进入 local-kit 的 `copyTools` 列表（`local-kit.mjs` 172–186 行），生成应用也没有 `build:server`。

RAPID-DEVELOPMENT 写明：「生成应用本身使用源码启动方式。」这对脚手架合理，对生产不合理：运行依赖 `tsx`，无冻结编译包，无容器定义。仓库内无 Dockerfile / compose / 备份脚本。

#### H7. 控制台在生成应用里找不到 module CLI

**位置：** `apps/server/src/console.ts` 413–420 行查找：

- `foundation/development/generators/module-cli.mjs`（平台仓库）
- `vendor/ains/foundation/development/generators/module-cli.mjs`（生成应用中不存在）

实际交付路径是 `vendor/ains/tools/module-cli.mjs`（模板 `package.json` 31–33 行）。因此生成应用即使打开 `AINS_CONSOLE_DEV_TOOLS=true`，`plan`/`create` 也会因找不到 CLI 失败。平台仓库本地开发不受影响，所以公开 `verify:public` 的 `CONSOLE_PASS blank` 也发现不了这条路径。

#### H8. 优雅退出只在控制台启动成功后注册

**位置：** `apps/server/src/main.ts` 21–26 行。

```21:26:apps/server/src/main.ts
  if (management) {
    const shutdown = () => { void app.close(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.send?.({ type: 'ains-console-ready', address: management.address });
  }
```

控制台默认关闭。此时 SIGINT/SIGTERM 不会走 `app.close()` → janitor 停止 → `db.close()`。SQLite WAL 通常能恢复，但生产进程管理器（systemd、容器 stop）依赖的是可预期的关闭路径。Worker 侧 `apps/worker/src/main.ts` 71–72 行始终注册了 stop 标志，宿主反而没有。

#### H9. 健康检查不探测数据库，也无就绪语义

**位置：** `apps/server/src/app.ts` 306–311 行。`/api/health` 恒返回 `ok: true`，不执行 `SELECT 1`，不区分 live/ready。控制台无独立 health。容器编排无法据此摘流。

#### H10. 单连接同步 SQLite 是明确的容量天花板

**位置：** `app.ts` 225 行单次 `openDatabaseConnection`；`database.ts` 使用 `DatabaseSync`、WAL、`BEGIN IMMEDIATE`。控制台另开只读连接（`console.ts` 546–554 行），这是正确的。

CONSOLE 已记录：10 万任务下同步采样会堵住业务事件循环。V1.2-RESULTS 写明未验证跨主机共享库。SERVICE-CAPABILITY-DESIGN 写明多副本必须共享权威回执存储。

Phase 1 单机小团队可以继续 SQLite，但必须把「单写者 + 备份 + 数据目录在部署外」写成硬约束。Phase 2 再迁 PostgreSQL。SQLite 部署保持单 API 写进程。

#### H11. 公开示例与 PersistStore 不在本树

`examples/order-analysis` 被 gitignore / 未包含在公开检出中。`PersistStore`、订单 Worker、旧库夹具测试（如 `legacy-fixture.test.ts`）依赖该树。公开平台模块只剩 `governance` 与 `orchestration`。

后果：

- 生产应用若要做「外部写入 + 回执复用」，必须自己实现 Worker 侧幂等存储；平台没有把 PersistStore 作为公共运行时交付。
- CI 无法跑订单全流程。
- 蓝图中的对象存储 / 共享回执在公开参考实现里没有可运行样板。

---

### 2.4 Medium

#### M1. 记录 CRUD 无事务包装，搜索是 JSON 全表扫描

`records.ts` 的 insert/update/delete 直接 `prepare().run()`，依赖 revision 乐观锁。列表搜索用 `json_each(payload)` + `instr`，文档已说明「适用于小规模基础资料」。并发写与数据量上升后，这会先于流程引擎成为瓶颈。

`JSON.parse(row.payload)` 无防护；库内脏数据会变成 500，并把内部信息经 `installHttpErrorHandler` 回传。

#### M2. 流程列表与调试队列硬顶 100/200

`listProcesses` `LIMIT 100`（`workflow-runtime.ts` 2191–2199 行）；`/api/debug/queue` `LIMIT 100`；对账列表 `LIMIT 200`。无游标。事故排查会静默丢历史。控制台任务列表已有稳定游标，业务列表没有对齐。

`/api/debug/queue` 无环境开关，生产应默认关闭。

#### M3. 领取容量部分信任 Worker 自报 `freeSlots`

`eligibility.ts` 170–181 行把 `session.freeSlots` 与请求 `freeSlots` 纳入 remaining。服务端同时用 DB 租约计数；恶意或故障 Worker 仍可把自报空位打低或配合心跳干扰调度。Phase 1 应改为以服务端租约计数为准，自报值只作提示。

#### M4. 超时清扫是批处理 + 5 秒 janitor

`sweepTimeouts` 默认批量，janitor 默认 5000ms（`app.ts` 99–111、412–424 行）。积压时过期租约不会立刻回收。V1.2 已把清扫从「纯读路径副作用」推进到后台定时器，这是进步；生产仍需要积压指标与可配置间隔。

RD2 曾记录 `test:console:load` 与默认 janitor 冲突。当前 `tests/performance/console-load.mjs` 152 行已传 `sweepIntervalMs: false`（提交 `95b6af6`）。该基线问题在本审计时点已修，但完整 `pnpm verify` 仍不在公开 CI 中，修复无法被公开门禁锁住。

#### M5. 观测投影故意不扫租约

`observations.ts` 注释写明绕过会过期租约的运行时访问器。控制台只读约束要求如此（CONSOLE-DESIGN：只读查询禁止带副作用）。代价是仪表盘可能短暂显示已过期仍为 `LEASED` 的任务。生产观测要把「事实状态」和「展示投影」的时间戳一起给出，避免值班误判。

#### M6. 模块边界工具强，运行时耦合仍在

`architecture.mjs` 禁止跨模块私有导入，这是应坚持的。`workflow-runtime.ts` 通过 governance `public.ts` 使用 `TaskSelector`，`sessions.ts` 使用 `CapabilityRegistry`，`catalog-cli.ts` 反向引用编排注册表。这是模块化单体的正常装配。路线图应先把公开入口和事务所有权守住，进程拆分留到确有容量证据之后。

#### M7. 主 API 默认几乎不记访问日志

`buildRootApp` 默认 `logger: false`；`main.ts` 提到 `warn`。Worker 认证失败会写 `management_events`（V1.2 A14），普通业务请求没有等价审计。Phase 1 至少要有结构化访问日志与操作者字段。

#### M8. 控制台令牌可落到临时文件

未设 `AINS_CONSOLE_TOKEN` 时，`server.ts` 在 tmpdir 写 `0600` 令牌文件并打印路径。本机可接受；共享跳板机或容器只读根文件系统会出问题。生产必须显式注入令牌，且控制台继续默认关闭。

#### M9. `verify:public` 依赖 Bash、全量 build、浏览器

RD2 在 macOS 上记录 `verify:public` 约 106 秒。它强在真实走 `create:app` 路径。弱点是：Windows 无 WSL 不可跑；Chromium 安装失败会红；临时端口/启动超时可能抖。Phase 0 应拆成「快速必过」与「夜间/合并前全量」，同时保证公开 CI 不再漏掉 V1.2。

#### M10. 版本号三处手写 `0.1.0`

根 `package.json`、`create.mjs` 的 `VERSION`、`kit-manifest.json` 的 `platformVersion` 各自写死。没有单一版本源，升级工具以后会对不齐。

#### M11. 平台根目录没有 `.env.example`

模板有 `templates/application/.env.example`，且未列出 `WORKER_TOKEN`、`AINS_LOCAL_IDENTITY`、`AINS_ENVIRONMENT`、`AINS_OPERATORS`、控制台相关变量。贡献者从根目录 `pnpm start` 时缺少生产相关开关说明。

#### M12. 线性流程、事件 `schema_version` 恒为 1

`enqueue` 使用 `step.next` 链；事件插入写死 `schema_version = 1`。这符合当前「不做通用流程引擎」的非目标。Phase 3 若要分支/人工节点，应先改契约再改引擎；业务模块继续只回报单步。

#### M13. 浏览器验收基本只覆盖 Chromium

CONSOLE / RD2 均声明。生产化 UI 排在身份、迁移、备份之后；控制台若进入小团队日常值班，需要把「支持的浏览器」写成发布说明。

#### M14. `tokenMatches` 在长度不等时提前返回

`sessions.ts` 226–230 行与控制台 `tokenEqual` 同样先比长度。对本地演示足够；生产凭据应固定长度随机 token，避免长度成为旁路信号。

---

### 2.5 已经做对、必须带着走的实现

这些是后续替换基础设施时必须带着走的语义锚点：

1. **契约权威**：JSON Schema → `.ains/` 生成物，`check:contracts` 禁止手改。`ContractRegistry` 在启动流程、回报、Worker 载荷上做运行时校验。
2. **平台独占状态转移**：启动、领取、回报、取消、超时都在 `WorkflowRuntime` 内完成；Worker 只回报单步。
3. **事务边界**：`runInTransaction` 使用 `BEGIN IMMEDIATE` 与 savepoint；启动时业务键判重、版本固定、首任务、资源预留同一事务（REFACTOR-RESULTS 已人工点名）。
4. **启动幂等**：`(tenant_id, app_id, workflow_id, business_key)` 唯一，输入不一致则冲突。
5. **启动时钉死能力版本与摘要**：`resolved_json` + poll 时 digest 校验，避免在途实例被热更新契约悄悄改写。
6. **v2 租约**：条件更新 `QUEUED → LEASED`、租约令牌只存哈希、`report_digest` 支持重复回报、`request_receipts` 支持 poll 幂等。
7. **会话生命周期**：generation、`SESSION_REPLACED`、心跳 TTL、持有租约时禁止 close。
8. **环境绑库**：`ains_database_meta.environment` + `assertDatabaseEnvironment`，避免 local 库被 production 进程误挂。
9. **页面安全**：`allowlists.ts` 禁止脚本类组件，并限制页面可调用的敏感 API 前缀。
10. **控制台隔离**：默认关、回环、只读连接、管理模式失败关闭、生产禁写源码。
11. **脚手架安全**：模板白名单、拒绝密钥/SQLite 入包、local-kit 摘要校验、`clean` 不删 `vendor/ains`。
12. **编译产物数据隔离**：`build.mjs` 启动器要求数据目录在部署外。
13. **架构检查**：分层 tsconfig + 导入图，阻止 Web 引用 Fastify/SQLite、阻止跨模块私有导入。
14. **失败优先的验收文化**：RESULTS 文件记录未覆盖范围，RD2 拒绝宣称 90% 首过率。生产化必须延续这种写法。

---

## 3. 架构演进判断

### 3.1 值得坚持

| 决策 | 为什么保留 | 生产化时怎么用 |
|---|---|---|
| 契约先行 | AI 协作的真正接口是 Schema 与验收 | 新身份、迁移、对账 API 先写契约再写实现 |
| 平台唯一流程状态机 | 已用测试锁住重试、租约、取消、对账创建 | Postgres/Conductor 只能做适配器，禁止第二套推进语义 |
| 模块化单体 + 公开入口 | 当前规模不需要微服务；架构检查已能挡住大部分腐化 | 新平台能力（auth、migrate、backup）做成 foundation 或独立模块，不塞进业务 Handler |
| `vendor/ains` 冻结交付 | 生成应用可离线建仓，符合 EA | 保留快照模型，但补上升级/校验/回滚工具 |
| 控制台与业务 API 分离 | 管理面攻击面更小 | 远程控制台必须换身份与 TLS，不能把 9090 端口映射出去 |
| 分层 verify | 模块 / 核心 / 产物 / 浏览器 / 脚手架 | 公开 CI 必须重新接上与风险匹配的那一层 |
| 演示与生产配置分离 | `ains_database_meta` 已有环境名 | production 失败关闭，禁止演示默认值 |
| 线性 JSON 流程 | 符合「不做通用流程引擎」 | 复杂分支留在服务代码，不把脚本塞进流程定义 |

### 3.2 进入生产前必须重构或替换

| 现状 | 替换目标 | 最早阶段 | 说明 |
|---|---|---|---|
| `contextFromRequest` 信任请求头 | 服务端会话或 OIDC 派生的不可伪造上下文 | Phase 1 单租户登录；Phase 2 OIDC | 头可以保留为**网关注入且应用拒绝外部直传**的内部约定，浏览器不得再靠缺省 demo 值 |
| `requireOperator` 的 `admin*` 前缀 | 真实角色：operator / publisher / auditor | Phase 1 | 可先复用控制台角色名，但主体必须来自登录态 |
| 默认 `local-worker-token` | 每实例凭据、可轮换、production 无默认 | Phase 0 关闭默认；Phase 1 落地 | v2 校验逻辑保留 |
| v1 `/api/tasks/*` | 默认关闭或同等认证 | Phase 0/1 | 兼容开关，不作为生产默认 |
| `ensureColumn` 补丁迁移 | 版本化迁移器（模块 ID + 序号 + checksum） | Phase 1 | 按 ENGINEERING-ARCHITECTURE 已写的键设计；旧补列逻辑只作为「导入 0.1.0 库」的一次性迁移 |
| SQLite 单写者 | Phase 1 继续 SQLite + 备份；Phase 2 PostgreSQL + RLS | 分两步 | 蓝图生产默认是 Postgres；单租户 MVP 不必第一天就换库，但必须承认天花板 |
| 请求头多租户 | 单租户先做真登录；多租户再上 RLS + OpenFGA | Phase 1 → 2 | RLS 的会话变量必须来自已认证主体 |
| `vendor/ains` 只复制不升级 | `ains vendor status/diff/upgrade` | Phase 1 | 升级前跑契约影响与在途实例检查 |
| 生成应用 `tsx` 启动 | 编译产物 + 容器镜像 | Phase 1 | 复用现有 `build.mjs` 约束 |
| 对账 OPEN 只读列表 | resolve/compensate 命令 + 审计 | Phase 1 人工闭环；Phase 2 自动 reconciler | 自动核对外部系统前，先让人能结案 |
| 无备份 | SQLite backup API + Worker 库 + 对象目录一致性备份 | Phase 1 | README 已要求复用数据前先备份，但没有工具 |
| 无指标 | 结构化日志 + 基础告警；Phase 2 上 OTel | Phase 1/2 | 蓝图选型 OpenTelemetry，Demo 明确未包含 |
| 本地 JSON 控制台身份 | 继续仅本机；远程访问等 OIDC | Phase 2 | 遵守 CONSOLE-DESIGN，不提前暴露 9090 |

### 3.3 与蓝图的关系：哪些现在不做

蓝图 Phase 1 写的是：Conductor OSS、PostgreSQL、NATS JetStream、Keycloak、OTel、真实业务灰度。那是**完整生产目标栈**。以当前代码为起点，一次性替换引擎 + 数据库 + 总线 + IdP，会同时失去 V1.2 已锁住的租约/对账语义，风险高于收益。

本路线图的映射：

| 本路线图 | 对应蓝图意图 | 有意推迟 |
|---|---|---|
| Phase 0 收口 | 蓝图 Phase 0 已完成的参考实现，补上公开门禁与失败关闭 | — |
| Phase 1 MVP-Prod | 单应用、单租户、真实登录、可备份、可部署 | Conductor / NATS / 多租户 RLS |
| Phase 2 多租户与高可靠 | 蓝图 Phase 1 后半 + Phase 2 前半：Postgres、OIDC、OpenFGA、OTel | 多区域、商业工作流发行版 |
| Phase 3 规模化与生态 | 蓝图 Phase 2/3：队列与多实例评估、跨语言 SDK、治理 | 支付、通知、桌面/移动壳，除非业务先提出 |

Conductor 的评估门槛：当单机 `WorkflowRuntime` 在目标负载下无法满足租约扫描、排队延迟或 Worker 语言多样性时，再做语义对照。

DESIGN-V1 还写过：生产应用宜接入共享平台，避免每个项目维护一份平台实现。当前 EA 交付是每应用一份 `vendor/ains`。Phase 1～2 继续快照模型，因为脚手架已经按此验收；Phase 3 再评估「共享平台进程 + 应用只保留业务模块」。这是交付拓扑变化，必须单独立项。

### 3.4 人负责的核心边界

`docs/ai/README.md` 规定：流程引擎、鉴权与授权、密钥、并发与租约原子性、数据迁移，由人负责实现；Flash 只提交测试与复现。本路线图中的 Phase 1 身份、迁移、备份、租约相关改动，全部落在该边界内。后续拆 PR 时应先冻结判定表，再写失败测试，最后改实现。

---

## 4. 分阶段可执行路线图

约定：

- 每个 Milestone 应能在 1 个或少数几个 PR 内完成。
- 「验收」必须能写成自动化命令或可重复的手工步骤。
- 未列出的蓝图能力默认不做。
- 日历工期不作为计划单位。

```text
Phase 0  仓库收口与工程底座
   M0.1 公开门禁与生产失败关闭     ← 建议立即开始
   M0.2 宿主正确性与生成应用缺陷
   M0.3 版本源、环境样例、doctor 骨架
        │
Phase 1  单租户小团队 MVP-Prod
   M1.1 真实登录与授权
   M1.2 版本化迁移
   M1.3 备份恢复
   M1.4 编译产物、容器、部署
   M1.5 vendor/ains 升级
   M1.6 对账人工闭环与基础告警
   M1.7 生产验收门禁
        │
Phase 2  多租户与高可靠
   M2.1 PostgreSQL 与数据访问层
   M2.2 RLS 与强制作用域
   M2.3 OIDC
   M2.4 OpenFGA
   M2.5 自动 reconciler
   M2.6 OpenTelemetry 与控制台只读副本
        │
Phase 3  规模化与生态
   M3.1 多实例 / 外部队列评估
   M3.2 跨语言 Worker SDK
   M3.3 企业治理与共享平台评估
```

---

### Phase 0 — 仓库收口与工程底座加固

**目标：** 让后续生产化改动有真实门禁；让 `production` 环境无法带着演示默认值启动；修掉已经确认的交付缺陷。  
**本阶段范围：** 门禁、失败关闭、宿主缺陷与交付骨架。登录系统、换数据库、换引擎放到后续阶段。

#### M0.1 公开门禁与生产失败关闭（建议第一个开工）

**前置依赖：** 无。

**子任务：**

1. 调整 `.github/workflows/ci.yml`：公开 PR 至少运行  
   `pnpm generate:contracts && pnpm check:contracts && pnpm typecheck && pnpm test:architecture && pnpm test`  
   以及现有 `verify:public`。`typecheck` 必须包含 `typecheck:test`。
2. 把不依赖 `examples/order-analysis` 的 V1.2 / 控制台 / 管理集成测试纳入公开 `pnpm test` 或单独 job。依赖示例树的测试继续标记，但不得再让「没有 examples」变成「核心测试全部不跑」。
3. 新增 production 启动守卫（建议放在 `apps/server/src/main.ts` 与 `buildRootApp`）：当 `AINS_ENVIRONMENT=production` 或 `NODE_ENV=production` 时，若仍使用演示租户默认、默认 Worker token、或 `AINS_LOCAL_IDENTITY` 未显式配置，则拒绝 listen。
4. production 下默认关闭 `/api/tasks/poll`、`/api/tasks/:id/report`、`/api/debug/queue`，除非显式兼容开关。
5. 增加回归测试：伪造 `x-user-id: admin` 在 production 配置下不能 preview/apply 变更；缺 Worker token 不能注册会话。

**验收标准：**

- 公开 CI 在无 `examples/` 的干净检出上执行上述命令，退出码 0。
- 故意破坏 `modules/orchestration/backend/workflow-runtime.ts` 的租约条件更新后，公开 CI 失败（用一条现有 v12 或 orchestration 测试证明）。
- `AINS_ENVIRONMENT=production` 且未改默认 token 时，进程以非 0 退出，日志含稳定错误码（建议 `PRODUCTION_DEFAULTS_FORBIDDEN`）。
- `pnpm verify:public` 仍通过。

**推荐顺序：** 先加 CI 与失败测试，再加守卫。避免先改启动逻辑却没有公开回归网。

---

#### M0.2 宿主正确性与生成应用缺陷

**前置依赖：** M0.1 的测试入口可用。

**子任务：**

1. `apps/server/src/main.ts`：无论控制台是否开启，都注册 SIGINT/SIGTERM → `app.close()`。
2. `/api/health` 拆成 live（进程活着）与 ready（DB 可 `SELECT 1`，schema 环境匹配）。保留旧 `/api/health` 作为兼容别名，避免一次打断现有 e2e。
3. 修复 `moduleCliPath`：增加 `vendor/ains/tools/module-cli.mjs` 候选；补生成应用夹具测试。
4. 主 API 增加与控制台同级的最小防护：production 下 CORS 改为显式允许列表；设置合理 `bodyLimit`；非 HttpError 的 500 不回传内部 `message`。
5. 模板与平台根目录补齐 `.env.example`：`WORKER_TOKEN`、`AINS_LOCAL_IDENTITY`、`AINS_ENVIRONMENT`、`AINS_OPERATORS`、`HOST`、控制台变量。

**验收标准：**

- 控制台关闭时发送 SIGTERM，进程在超时前退出，数据库文件可再次打开且 `PRAGMA integrity_check` 为 `ok`。
- ready 在人为锁死/移走 DB 后失败；live 仍成功。
- 生成应用设置 `AINS_CONSOLE_DEV_TOOLS=true` 且非 production 时，`create_module` 预览能列出将生成文件。
- 新增测试覆盖 module CLI 路径与 health 语义。

---

#### M0.3 版本源、doctor 骨架、文档入口

**前置依赖：** M0.1。

**子任务：**

1. 单一版本源：根 `package.json` version 写入 `create.mjs` 与 `kit-manifest.json`，禁止三处手写。
2. 新增只读命令 `pnpm ains:doctor`（名称可调整）：打印 Node/pnpm、契约是否过期、DB 路径与环境绑定、是否仍在使用演示默认、`vendor/ains` 的 `platformVersion` 与文件摘要是否匹配清单。
3. 在 `docs/ai/README.md` 增加本文链接（本 PR 不改其他文档，留给负责人批准路线图之后）。
4. 记录公开 CI 与完整 verify 的职责表，更新 `docs/VERIFICATION.md` 中过时的「CI 等于完整 verify」暗示（若有）。

**验收标准：**

- 修改根 version 后重新 `build:local-kit`，清单版本随之变化。
- doctor 在默认演示环境输出 WARN，在人为改坏 `vendor/ains` 某文件后输出 FAIL。
- doctor 不写业务库、不改 `vendor/ains`。

**Phase 0 出口：** 公开 CI 能抓住编排与架构回归；production 配置无法用演示密钥启动；生成应用控制台开发工具路径正确；宿主可优雅退出。

---

### Phase 1 — 单租户小团队生产上线（MVP-Prod）

**目标：** 一个内部小团队、单一租户、单一应用，可以在一台机器或一个容器里跑真实业务数据。  
**信任模型：** 用户登录后由服务端派生 `tenantId/appId/userId`；Worker 使用独立服务凭据。  
**数据模型：** 继续 SQLite，但必须版本化迁移、可备份、数据目录在部署外。  
**本阶段范围：** 单租户真登录、版本化迁移、备份、容器、升级与告警。多租户 RLS、OpenFGA、Conductor、公网控制台放到 Phase 2/3。

#### M1.1 真实登录鉴权

**前置依赖：** M0.1、M0.2。

**子任务：**

1. 选定单租户认证：优先「本地用户表 + 密码哈希 + HttpOnly Cookie 会话」或直接上单租户 OIDC。若团队已有 IdP，直接走 OIDC，避免做两套。
2. 新增服务端 `resolveRequestContext()`：忽略客户端传来的 `x-tenant-id` / `x-app-id` / `x-user-id`（或仅在受信网关 mTLS/内网头模式下接受）。`foundation/runtime/web/api.ts` 改为携带会话 Cookie，不再依赖缺省 demo 作用域。
3. 替换 `requireOperator`：角色来自会话。管理读接口（审计、对账、能力影响）按角色授权。
4. Worker 凭据改为配置文件或密钥存储中的随机 token；支持双 token 重叠轮换窗口。
5. 登录失败、授权失败、Worker 认证失败写入审计，审计正文不含 token。
6. 保留测试夹具用的显式 `AUTH_MODE=demo-headers`，仅非 production 可开。现有隔离测试改为：demo 模式继续测作用域过滤；production 模式测「伪造头无效」。

**验收标准：**

- 未登录访问 `/api/records/*`、`/api/processes` 返回 401。
- 登录用户 A 不能靠改请求头读取用户/租户 B 的数据（单租户阶段至少做到：伪造头不能提升为 admin）。
- 浏览器主路径（登录 → 建记录 → 刷新仍在）有 e2e。
- 默认 `local-worker-token` 在 production 配置下无法 poll。
- 旧 demo 测试在 `AUTH_MODE=demo-headers` 下仍通过。

**推荐顺序：** 先做上下文解析与 401 测试，再改 Web 客户端，最后改 Worker 与管理角色。

---

#### M1.2 版本化迁移

**前置依赖：** M0.3 版本源。

**子任务：**

1. 建 `schema_migrations(scope, module_id, version, checksum, applied_at)`，键设计遵循 ENGINEERING-ARCHITECTURE。
2. 把当前 `ensureOrchestrationSchema` / `ensureGovernanceSchema` / `ains_records` 收成 `version=1` 基线。现有 `ensureColumn` 补丁变成「从 0.1.0 库升到基线」的一次性迁移；日常启动只跑版本化迁移。
3. 启动时：校验已应用 checksum；发现未知版本或校验和不符则拒绝 listen。
4. CLI：`migrate status` / `migrate up`。生产默认启动可自动 `up`，但必须先备份（与 M1.3 衔接）。
5. 夹具：用当前 0.1.0 库文件升级，断言旧流程、记录、对账行仍可读。
6. `ensureColumn` 改为内部函数，校验标识符 `^[a-z_][a-z0-9_]*$`。

**验收标准：**

- 空库启动后 `schema_migrations` 含各模块基线版本。
- 篡改已应用迁移文件后启动失败，错误码稳定。
- 0.1.0 夹具库升级后，抽检 `processes` / `tasks` / `ains_records` 行数与关键字段不变。
- 迁移失败时事务回滚，库仍可被旧版本打开（或明确标记为需从备份恢复，二者选一并写进文档）。

---

#### M1.3 备份与恢复

**前置依赖：** M1.2（至少能识别 schema 版本）。

**子任务：**

1. `backup` 命令：对平台库使用 SQLite backup API（或 `VACUUM INTO`），同时复制 `DEMO_WORKER_DB` 与 `DEMO_DATA_DIR` 对象目录，写入清单（时间、schema 版本、文件哈希）。
2. `restore` 命令：停写、校验清单、恢复三件套、再跑 integrity_check。
3. 文档写清：只拷 `.sqlite` 主文件而忽略 `-wal` 是错误操作。
4. 恢复演练进入验收，不只提供脚本。

**验收标准：**

- 写入记录与完成一条流程后备份；清空数据目录；restore 后记录、流程状态、Worker 回执（若有）一致。
- 故意截断备份文件时 restore 失败且不覆盖现网库。
- 备份产物默认权限不宽于 `0600`/`0700`。

---

#### M1.4 编译产物、容器与部署

**前置依赖：** M0.2 health、M1.1、M1.3。

**子任务：**

1. 把 `build.mjs` 的 server/worker 产物路径接到生成应用：`pnpm build` 产出可 `node dist/server/main.js` 启动的目录，运行时不依赖 `tsx`。
2. 提供 Dockerfile（多阶段：build → 仅产物 + prod 依赖）与 `compose.yaml`（API、Worker、可选反向代理）。数据卷挂到部署目录外，复用现有启动器约束。
3. 容器以非 root 运行；production 环境变量样例与密钥注入方式写清。
4. 反向代理终止 TLS；应用继续可只监听内网。
5. 就绪探针接 M0.2 的 ready 端点。

**验收标准：**

- 生成应用在无 `tsx` 的生产依赖安装下能启动 API + Worker + 静态 Web。
- `docker compose up` 后 ready 成功；停止容器时进程优雅退出。
- 产物内检索不到 `.ts` 宿主源码与仓库绝对路径（对齐现有 `test:artifacts` 口径）。
- 数据卷删除重建后，未做 restore 时不得静默空库上线（启动检测到空库且无显式 `ALLOW_EMPTY_DB=1` 则失败）。空库策略可讨论，但必须失败关闭或显式确认。

---

#### M1.5 `vendor/ains` 升级

**前置依赖：** M0.3 doctor、M1.2 迁移、M1.4 构建。

**子任务：**

1. `ains vendor status`：比较应用内 `kit-manifest.json` 与当前平台 local-kit。
2. `ains vendor diff`：列出将替换的文件；标出应用是否手改过 vendor（对照摘要）。
3. `ains vendor upgrade`：先备份，再替换 vendor，再 `generate:contracts`，再跑应用 `verify`。发现本地修改则中止。
4. 升级说明必须包含：在途流程、契约摘要变化、是否需要 Worker 同步升级。
5. 回滚：保留上一份 vendor 与升级前备份。

**验收标准：**

- 从 `0.1.0` 生成的样例应用可升级到本阶段版本，`pnpm verify` 通过。
- 手改 `vendor/ains` 任一文件后 upgrade 失败。
- 升级失败可回到旧 vendor + 旧数据库备份，应用能启动。

---

#### M1.6 对账人工闭环与基础告警

**前置依赖：** M1.1 角色、M1.2。

**子任务：**

1. 对账项状态机：`OPEN → RESOLVED | COMPENSATED | IGNORED`，每次转移写审计，禁止无说明关闭。
2. API + 最小控制台/管理页：列出 OPEN 项、查看 evidence、提交结论。
3. `EXTERNAL_WRITE` 超时后流程保持失败可以不变，但必须能从对账结论触发「人工确认成功后的补偿记录」或「确认失败」。本阶段由人工结案，外部写入保持人工确认后再处理。
4. 基础告警（日志或 webhook 即可）：进程崩溃、ready 失败、OPEN 对账项新增、队列最老等待超过阈值、磁盘/备份失败、Worker 全离线。
5. 结构化日志字段至少包含：`tenantId`、`appId`、`userId`、`processId`、`taskId`、`traceId`、`code`。

**验收标准：**

- 注入一次 EXTERNAL_WRITE 超时后，OPEN 项出现；无角色用户不能关闭；operator 关闭后列表不再把它当待办，审计可查。
- 人为停止 Worker 后，在约定时间内产生告警事件（测试可用假 webhook 接收器）。
- 告警与日志中检索不到 Worker token、会话令牌、密码。

---

#### M1.7 生产验收门禁

**前置依赖：** M1.1～M1.6。

**子任务：**

1. 新增 `pnpm verify:prod`：迁移夹具、备份恢复、production 失败关闭、登录 e2e、编译产物启动、vendor 升级烟测。
2. 公开 CI 至少在 main 与发布分支跑 `verify:prod` 的无浏览器子集；完整浏览器集可夜间跑。
3. 写一份《单租户上线核对表》：密钥、数据目录、备份、恢复演练、默认端口、控制台仍仅回环。

**验收标准：**

- 干净环境执行 `verify:prod` 退出码 0。
- 上线核对表每一项都有命令或截图位置，不接受「已注意安全」这类空项。

**Phase 1 出口：** 小团队可以用真实账号使用一个生成应用；数据可迁移、可备份、可恢复；平台修复能升级进已有应用；对账项能结案；出事能收到信号。系统仍是单租户、单机、SQLite、本机控制台。

---

### Phase 2 — 多租户与高可靠演进

**目标：** 多个租户共享一套平台部署，身份来自组织 IdP，授权可表达资源关系，观测可对接标准后端。  
**前置：** Phase 1 出口全部满足。RLS 排在真登录之后。

#### M2.1 PostgreSQL 与数据访问层

**前置依赖：** Phase 1 迁移器与备份。

**子任务：**

1. 抽出 `DatabaseConnection` 的最小接口：事务、查询、执行。SQLite 实现保留给开发与单机。
2. 用 PostgreSQL 实现同一套编排/治理/记录/迁移表。SQL 方言差异集中在适配层，禁止模块里散落 `INSERT OR IGNORE` 而不经适配。
3. 把 `BEGIN IMMEDIATE` 语义映射为 Postgres 事务 + 必要的 `SELECT … FOR UPDATE`。SERVICE-CAPABILITY-DESIGN 已要求多副本按固定顺序锁定策略、容量、流程、任务。
4. 提供 SQLite → Postgres 的一次性搬迁工具，含行数与抽样校验。

**验收标准：**

- 同一套 V1.2 集成测试在 SQLite 与 Postgres 两种后端通过（可用 testcontainers 或 CI service）。
- 搬迁后业务键冲突、租约领取、重复回报语义与 SQLite 基线一致。
- 开发默认仍可零 Docker 使用 SQLite。

#### M2.2 RLS 与强制作用域

**前置依赖：** M2.1、M1.1。

**子任务：**

1. 所有业务表启用 RLS；策略使用会话变量中的 `tenant_id` / `app_id`，该变量只由服务端在认证后设置。
2. 应用层继续保留现有 `WHERE tenant_id = ? AND app_id = ?`，RLS 作为第二道闸。
3. 跨租户测试：相同 `business_key`、相同记录 ID、相同 `processId` 猜测，必须 404/403。

**验收标准：**

- 使用表所有者以外的应用角色连接时，不设会话变量则查询返回空或错误，不能读到他租户行。
- 自动化跨租户用例覆盖记录、流程、任务、审计、对账、对象引用。

#### M2.3 OIDC

**前置依赖：** M1.1 的上下文解析接口。

**子任务：**

1. 接入 Keycloak 或 Zitadel（蓝图候选）。授权码 + PKCE；服务端会话或校验 access token。
2. 映射：IdP subject → 内部 user；org/tenant claim → `tenantId`；应用成员关系 → `appId`。
3. Worker 使用 client credentials 或 mTLS，不再使用用户 Cookie。
4. 控制台若需远程访问：同一 OIDC、TLS、来源限制、审计。在此之前继续只绑回环。

**验收标准：**

- 无 token / 过期 token / 错误 audience 均 401。
- 用户只能进入被授予的应用。
- 登出后旧会话立即失效。
- 控制台远程模式在未完成上述项之前，CI 断言其不能绑定非回环地址。

#### M2.4 OpenFGA

**前置依赖：** M2.3。

**子任务：**

1. 先模型后接入：tenant、app、module、process、capability、console command。
2. 把 Phase 1 角色映射为初始 tuple；管理写操作走 Check。
3. 保留失败关闭：FGA 不可用时拒绝管理写，不回落到 `admin*`。

**验收标准：**

- 无 tuple 的用户不能 preview 变更。
- 授予 operator 后可以，撤销后立即不可以。
- 授权决策写入审计（允许/拒绝、对象、关系），不含 token。

#### M2.5 自动 reconciler

**前置依赖：** M1.6 人工闭环、M2.1。

**子任务：**

1. 独立循环（可先同进程，后拆）：扫描 OPEN 对账项与控制台 `PENDING_RECONCILIATION`。
2. 对已声明核对接口的能力，按 `operationId` 查询外部结果；一致则自动 RESOLVED，不一致则升级人工。
3. 无核对接口的能力保持人工，不得猜成功。
4. 所有自动结论可重放、可审计。

**验收标准：**

- 假外部系统返回「已写入」时，对应 OPEN 项自动关闭且不重复执行写入。
- 外部系统超时，项保持 OPEN 并告警。
- 人工已关闭的项不会被 reconciler 改写。

#### M2.6 OpenTelemetry 与控制台查询分离

**前置依赖：** M1.6 结构化日志、M2.1。

**子任务：**

1. HTTP、SQLite/Postgres、poll/report、迁移、登录接入 OTel trace/metric。资源属性带 `tenantId/appId/processId`。
2. 基础看板：请求错误率、租约过期数、队列等待、OPEN 对账、登录失败。
3. 控制台采集改为只读副本或独立查询进程，落实 CONSOLE 已写的规模限制。业务写路径不再被 10 万行聚合堵住。

**验收标准：**

- 一次「启动流程 → Worker 完成」能在追踪后端看到同一 `traceId` 贯穿 API 与 Worker。
- 控制台压测在目标数据量下，业务 API P95 不超过约定阈值（阈值在开工时冻结，本文不编造数字）。
- 指标与追踪中无密钥。

**Phase 2 出口：** 多租户数据面与身份面成立；对账可自动处理已声明的外部系统；观测可外接。仍可以是少量平台实例 + Postgres，不必上多活。

---

### Phase 3 — 规模化与生态

**目标：** 在不破坏状态机语义的前提下，评估并引入水平扩展、其他语言 Worker、以及企业治理。  
**前置：** Phase 2 出口。没有 RLS/OIDC 的多实例只是把 B1 放大。

#### M3.1 多实例与外部队列评估

**子任务：**

1. 先做容量报告：单实例 Postgres 下的 poll QPS、租约冲突率、清扫延迟。
2. 若 API 多实例：证明领取事务在 Postgres 锁顺序下不会超卖容量、不会双租约。
3. 评估三条路，只选一条做试点：  
   - 继续自研 `WorkflowRuntime` + Postgres 队列；  
   - 将语义映射到 Conductor OSS（蓝图首选）；  
   - 代码优先场景评估 Temporal。  
4. NATS JetStream 仅在出现跨服务事件扇出需求时引入。
5. Worker 回执与对象存储必须先共享（SERVICE-CAPABILITY-DESIGN 多副本前提），否则禁止多机领取同一 `storage_scope`。

**验收标准：**

- 书面评估含故障域、运维成本、与现有 A01–A20 语义对照表。
- 试点路径通过双实例领取/回报/超时/取消测试，无双完成。
- 未选中的引擎不引入依赖。

#### M3.2 跨语言 Worker SDK

**子任务：**

1. 冻结 v2 会话协议与 JSON Schema，生成 TypeScript 之外至少一种语言的类型与验签样例（EA 已提到 Java/Python）。
2. 同一组合法/非法载荷在各语言 SDK 上得到相同接受/拒绝。
3. `execution-v2` 摘要算法跨语言一致（V1.2 已指出跨语言与发布签名未接入）。

**验收标准：**

- 异构 Worker 能注册、心跳、领取、回报一条真实流程。
- 摘要不一致时服务端拒绝绑定，与现有 `CONTRACT_MISMATCH` 行为一致。

#### M3.3 企业级治理

**子任务：**

1. 审计导出、保留周期、租户配额（并发、队列、模型 token）产品化。现有 `resource_usage` 是起点。
2. 密钥轮换、发布签名、SBOM、镜像漏洞扫描进入发布列车。
3. 评估「每应用一份 vendor」vs「共享平台 + 应用只部署业务模块」。若改拓扑，单独立项，不与 SDK 混在一个 PR。
4. 控制台部署适配器从桩实现接到真实目标前，必须先有 OIDC、审计与 `PENDING_RECONCILIATION` 闭环。
5. 支付、通知、桌面/移动壳仍按蓝图后置，除非业务目标改变。

**验收标准：**

- 配额耗尽只影响该租户，错误码稳定。
- 审计导出可按租户与时间范围完成，且通过抽检。
- 发布产物可追溯到 git commit 与 kit 清单哈希。

**Phase 3 出口：** 平台可以在多实例或外部引擎试点上保持 A01–A20 语义；其他语言 Worker 可接入；治理动作有配额与审计。是否商业化、多端，另案决策。

---

## 5. 推荐执行顺序与第一个 Milestone

严格建议按依赖推进。身份与数据库分阶段改：

1. **M0.1** 公开门禁 + production 失败关闭  
2. **M0.2** 退出、health、module CLI 路径、CORS/错误脱敏  
3. **M0.3** 版本源与 doctor  
4. **M1.2** 迁移器（可与 M1.1 设计并行，但合并应在身份大改前或紧随其后，避免两套启动路径长期并存）  
5. **M1.1** 真登录  
6. **M1.3** 备份恢复  
7. **M1.4** 产物与容器  
8. **M1.5** vendor 升级  
9. **M1.6** 对账与告警  
10. **M1.7** `verify:prod`  
11. 然后才进入 Phase 2 的 Postgres / OIDC / FGA  

**第一个 Milestone 选 M0.1 的原因：**

- 它不改变流程语义，回归面可控。
- 它立刻让公开 CI 重新覆盖 V1.2 与架构测试，否则后面每一个生产化 PR 都在盲飞。
- production 失败关闭能防止「先上线再补登录」期间用演示密钥裸奔。
- 它为 M1.1 提供测试开关与环境名，后续登录改造可以接在同一套 production 守卫上。

M0.1 建议拆成两个 PR：

1. CI 与测试纳入（只动工作流、脚本、测试入口）。  
2. production 守卫与失败测试（动宿主与编排路由开关）。

---

## 6. 风险、回退与明确不在范围

| 风险 | 表现 | 对策 |
|---|---|---|
| 把蓝图生产栈一次性搬进来 | 引擎、数据库、IdP、总线同时替换，V1.2 语义失守 | 按本文 Phase 1 先单机真登录；Conductor 留到 Phase 3 评估 |
| 在请求头身份上做多租户 | RLS 保护的是可伪造的 tenant_id | Phase 2 必须排在 Phase 1 登录之后 |
| 公开 CI 继续只跑 verify:public | 生产化 PR 绿、核心测试红 | M0.1 先合 |
| 升级 vendor 时手改被覆盖 | 生成应用热修丢失 | upgrade 发现摘要不匹配即停 |
| 自动重放外部写入 | 对账未完成就再次扣款/写外部系统 | Phase 1 只人工结案；Phase 2 只对声明了核对接口的能力自动关闭 |
| AI 直接改引擎/鉴权/迁移 | 违反仓库既有分工 | 这些 Milestone 先冻结合同与失败测试，核心实现由人审 |
| 控制台图省事映射公网 | 本地令牌模型被远程使用 | 远程控制台列为 Phase 2，且绑定 OIDC + TLS |

**回退原则：** 每个 Phase 1 Milestone 必须能回到上一版本的 vendor + 数据库备份。迁移失败不得留下半套 schema。production 守卫若误伤演示，只允许通过显式非生产环境变量恢复，不允许把默认值改回宽松。

**不在本路线图范围：** 拖拽设计器、通用 BPMN、支付、通知中心、桌面/移动壳、插件市场。这些仍按蓝图非目标与后置项处理。

---

## 7. 审计证据索引（便于复查）

| 主题 | 证据 |
|---|---|
| 请求头身份 | `foundation/runtime/server/http.ts:11-25`，`foundation/runtime/web/api.ts:20-22,69-80` |
| 默认 Worker 密钥 | `modules/orchestration/backend/sessions.ts:201-223`，`apps/worker/src/main.ts:111-112` |
| v1 无认证 poll/report | `modules/orchestration/backend/routes.ts:249-283`，`workflow-runtime.ts:973-1016` |
| v2 租约校验 | `workflow-runtime.ts:1218-1236` |
| 操作者前缀 | `routes.ts:103-115,478-487` |
| CORS | `apps/server/src/app.ts:291-303` |
| 补列迁移 | `database.ts:97-113`，`schema.ts:486-529` |
| 对账只读 | `routes.ts:408-454`，全库无 `UPDATE reconciliation_items` |
| 优雅退出条件 | `apps/server/src/main.ts:21-26` |
| 公开 CI | `.github/workflows/ci.yml:20-23`，`scripts/verify-public.sh` |
| vendor 无升级 | `local-kit.mjs:206-208`，`kit.mjs`，`create.mjs` 无 upgrade 命令 |
| 生成应用 tsx 启动 | `templates/application/package.json:16-18` |
| module CLI 路径 | `apps/server/src/console.ts:413-420` vs `local-kit.mjs:172-176` |
| 控制台加固对照 | `foundation/console/backend/server.ts:104-184` |
| 文档已声明边界 | `README.md` 当前边界；`V1.2-RESULTS.md` B7；`CONSOLE.md` 已知限制；`RD2-RESULTS.md` 第四节 |

---

## 8. 给负责人的决策清单

审阅本文时，只需要先拍板这些，不必一次批准全部 Phase 3：

1. 是否同意 **先做 M0.1**，再谈登录与换库。
2. Phase 1 单租户认证走 **本地会话** 还是 **直接 OIDC**。
3. Phase 1 是否接受 **继续 SQLite**，把 Postgres 放到 Phase 2。
4. 旧协议 `/api/tasks/*` 在 production 是 **默认关闭** 还是 **加认证后保留**。
5. 已生成应用的升级是 **工具强制** 还是 **仅文档告知**（本文建议工具强制）。

以上五项确定后，即可按第 5 节顺序拆 PR。在此之前，不建议对 `foundation/runtime` 与 `modules/orchestration` 做生产化重构。
