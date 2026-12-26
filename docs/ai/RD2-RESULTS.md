# AINS RD2 验证记录

2026-12-25 · 对应方案：[RD2 开发方案](RD2.md)

## 环境与目标模型

| 项目 | 值 |
|---|---|
| 操作系统 | macOS 27.2.1（Build 26B131） |
| Node.js | `v26.11.1` |
| pnpm | `10.30.3` |
| 浏览器 | Google Chrome `159.0.8154.113` |
| 执行模型 | DeepSeek V4.1 Flash（`magpie/opencode-go/deepseek-v4.1-flash`） |
| 临时证据目录 | `/var/folders/fs/fwh3phfj4mv3rryvsp_dzvqw0000gn/T/ains-rd2.dDJv617y/` |

所有验证均在临时副本、合成数据、临时 SQLite 目录和独占回环端口（`PORT=0`）上执行。测试计时与模型完成任务的用时分开记录。

## 一、四项框架开发统计（与业务模型盲测分开）

| 任务 | 范围 | 首次独立复核 | 功能返工 | 人工介入 / 复核引导 | 模型实测耗时 | 旧实现复现与修复后证据 |
|---|---|---|---|---|---|---|
| RD2-A（`task_3645ccdf82fe`） | 后端保存前异步校验（`records.ts` + `rd2-record-validation.test.ts`） | 通过（功能无缺陷） | 0 次（另 1 次测试夹具精简重构 `task_0b22df5ebeaa`） | 复核要求精简重复夹具 | 初轮约 4 分钟（重构耗时未单计） | 旧实现：`A-red.log`（放行前已写入返回 201 而非 400、竞态 `true !== false`）。修复后：`rd2-record-validation.test.ts` + `rapid-module.test.ts` 9/9 通过。 |
| RD2-B（`task_71bbce3cb497`） | 前端导出编译约束与通用业务页面验收（`modules.mjs`、`record-check.mjs`、两套 `ui-check.mjs`、`rd2-web-entry.ts`） | 不通过（搜索清理/模糊匹配、缺写安全门禁、测试放在 `tests/integration/` 且覆盖 vendor） | 1 次（`task_80dbb24f0375`；另集成验收发现并修复 1 处搜索状态残留） | 复核列出 B2 返工要求；集成期修复 `record-check.mjs` 清空搜索 | 初轮约 13 分钟 + 返工约 17 分钟 | 故障注入覆盖导出拼写错误、空页面集合、漏字段、预存同名项拒写、无安全 URL 跳过写入、同标题双模块。修复后：`rd2-web-entry.ts`（49.5s）及 `E-dist` `verify:public`、`E-verify` `verify:scaffold` 通过。 |
| RD2-C（`task_7f12bdb06332`） | `pnpm context` 指引与标准记录页唯一标题来源（`module-cli.mjs`、`contracts.mjs`、文档与 `rd2-context.test.ts`） | 不通过（同 `pageId` 自定义 v2 误报标题冲突且 `context` 误选 v1） | 1 次（`task_73064f174876`） | 复核补充同 `pageId` 自定义 v2 反例 | 初轮约 16 分钟 + 返工约 5 分钟 | 旧实现/返工前：生成期误拒自定义 v2 且 `context` 展示 v1 `crud/table2`。修复后：`rd2-context.test.ts` 3/3 通过，冲突报错见 `E-context-check:contracts.log` 与 `E-context-generate:contracts.log`，多版本选择见 `E-context-multi.json`。 |
| RD2-D（`task_90ee954cdd56`） | 默认记录页失败恢复、同名删除复核、窄屏体验与整数反例（`RecordsPage.tsx`、`styles.css`、`rd2-browser.mjs`、`rd2-records-ux.mjs`、`rd2-numeric.mjs`） | 不通过（单独负号 `-` 触发 `badInput` 被误当清空提交、提交中未锁定控件） | 1 次（`task_ba4e7417ce83`；另 1 次公共浏览器夹具重构 `task_dc8dcd73f03f`） | 复核补充整数反例与公共夹具抽取 | 初轮约 14 分钟 + 返工约 7 分钟 + 重构约 2 分钟 | 旧实现：`D-artifacts/old-impl/report.json`（焦点落到 `body`）、`old-behavior.json`（空白名称暴露英文 `customer-input.v1 violates schema`、同名删除复核文案相同）、`D-artifacts/numeric-old/report.json`（4 项中 1 项失败：负号直接 `closed`）。修复后：`rd2-records-ux.mjs` 50/50（3112ms，11 张截图）、`rd2-numeric.mjs` 28/28（1639ms，4 张截图）。 |

**框架开发首过结论**：按严格独立复核口径，4 项任务中仅 RD2-A（1/4）首次功能复核通过且无功能返工；B、C、D 各经历 1 次功能返工，且 `verify:scaffold` 集成验收额外捕获了 1 处 `record-check.mjs` 搜索状态未清空的缺陷。**不宣称达到 90% 首过率。**

## 二、单题业务模型盲测（`supplier`，独立统计）

| 项目 | 记录 |
|---|---|
| 任务 | `task_f3aa446c053a`（提示词：`tasks/pilot.md`，未提供参考实现） |
| 隔离应用 | `/var/folders/fs/fwh3phfj4mv3rryvsp_dzvqw0000gn/T/ains-rd2.dDJv617y/E-pilot-app`（`--no-examples`） |
| 目标模型 | DeepSeek V4.1 Flash（`magpie/opencode-go/deepseek-v4.1-flash`） |
| 模型完成任务耗时 | 约 4 分钟 |
| 首次独立复核结果 | **通过**（0 次返工，任务期间 0 次人工介入） |
| 独立验收命令耗时 | `pnpm check:contracts` 0s；`pnpm verify:module supplier` 7s；`pnpm verify` 15s；黑盒 API + 浏览器审计脚本 2.531s |

### 独立复核清单

1. **改动范围**（对比 `E-pilot-before` 的完整 `shasum` 快照）：仅修改 `ains.config.json`（启用 `supplier`），并在 `modules/supplier/` 下新增 9 个文件（`module.json`、`README.md`、`backend/public.ts`、`contracts/api.json`、`contracts/schemas/supplier-input.v1.schema.json`、`frontend/public.ts`、`frontend/pages/supplier.page.v1.json`、`tests/records.test.ts`、`tests/ui-fixtures.json`）。未改动 `vendor/`、依赖或验收脚本。
2. **应用自带命令**（日志：`E-pilot-audit-commands.log`）：
   - `pnpm check:contracts`（只读、未先重新生成）：退出 0，`Generated artifacts are up to date (50 contract files).`
   - `pnpm verify:module supplier`：退出 0，5 pass / 0 fail。
   - `pnpm verify`：退出 0，6 pass / 0 fail，`APP_API_PASS`、`RECORD_UI_PASS [{"moduleId":"supplier","modelId":"supplier","title":"供应商档案"}]`、`APP_UI_PASS`。
3. **独立黑盒 API + 真实浏览器审计**（报告：`E-pilot-audit/report.json`，**39/39 通过**，`PILOT_SUPPLIER_AUDIT_PASS`）：
   - 模型契约：`x-ains.title === "供应商档案"`，含 `name`、`status`、`notes`、`region`（`maxLength: 24`）、`priority`（`integer`，1–5）。
   - API 可选字段与边界：省略保存读回无两键；编辑省略可清空并递增版本；`region` 1/24 通过、25 与数字 `422`；`priority` 1/5 通过、`0/6/-1/1.5/"3"` 全 `422` 且不写入。
   - 异步名称校验：新增 `"待定"`、`"\u0020\u0020待定\u0020\u0020"`、`"\t待定\n"`、`"\u3000待定\u3000"` 及编辑改为 `"\u0020\u0020待定\u0020\u0020"` 均返回 `400 SUPPLIER_NAME_BLOCKED` 与中文提示，原记录值与版本不变；子串 `"待定供应商"` 允许创建 `201`。
   - 同名搜索、隔离与并发版本：两条同名 `"青松材料"` 按名称命中 2 条、按区域各命中 1 条；`x-tenant-id: other-tenant` 与 `x-app-id: other-app` 下列表 0、读/改/删均 `404` 且原记录不变；旧版本 `update`/`delete` 均 `409 STALE_RECORD` 且保持版本 2。
   - 真实浏览器（1440×900 与 375×812）：空态标题与新增表单 5 个字段可见；`"  待定  "` 拦截且保留 `region`/`priority`、无技术报错；`-`、`1.5`、`6` 均被拦在弹窗内且无英文 Schema 泄露、API `total=0`；修正创建两条同名记录、搜索 `"华南"` / 清空恢复、编辑改为 `" 待定 "` 拦截且版本保持 1、修正编辑为 `"华北"` / `4` 刷新后持久化且版本为 2；删除弹窗可区分 `"华北 / 4"` 与 `"华南 / 5"`，取消无写入、确认仅删目标记录；窄屏 375×812 `scrollWidth === 375` 无横向溢出，`编辑`/`删除` 按钮高 44px 位于视口内；零页面脚本异常。
   - 截图已逐张目检：`E-pilot-audit/pilot-blocked-name.png`、`pilot-delete-review-a.png`、`pilot-delete-review-b.png`、`pilot-narrow-375.png`。

**盲测结论边界**：单次样本仅说明 DeepSeek V4.1 Flash 能够独立完成这道供应商档案题目；没有多轮独立样本前，**不宣称达到 90% 首过率**。

## 三、集成验收结果（E.1–E.4）

### 1. 公开无示例副本 `E-dist`

命令：`pnpm verify:public`（修复 `record-check.mjs` 搜索清理后复跑，日志：`E-dist-verify-final.log`）

- 结果：**退出 0，耗时 106 秒**（2026-12-25 13:07:41–13:09:27）。
- 关键输出：`generate:contracts` / `check:contracts` / `typecheck:{web,server,worker}` 通过；架构、codegen、integration、`rd2-*.test.ts` 共 **26/26** 通过；`copy-safety.test.mjs` **5/5** 通过；`pnpm build` 通过；`rd2-web-entry.ts`（1/1、1/1、3/3）通过；新建无示例应用并扩展 `customer.city` 与 `contacts.score` 后输出 `APP_API_PASS`、`RECORD_UI_PASS [{"moduleId":"contacts","modelId":"contacts","title":"联系人"},{"moduleId":"customer","modelId":"customer","title":"客户管理"}]`、`APP_UI_PASS`、`RD2_CUSTOMER_API_PASS`、`RD2_RECORDS_UX_PASS`（50 项）、`RD2_NUMERIC_PASS`（28 项）、`CONSOLE_PASS blank`。

### 2. 带示例副本 `E-verify`

- 初始 `pnpm verify`（日志：`E-verify-verify.log`）：
  - `pnpm verify:core`：**通过**（`tests 172, pass 172, fail 0`，`build:web` 与 `test:e2e` 通过）。
  - `pnpm test:artifacts`：**通过**（`CONSOLE_PASS artifact`、`ARTIFACTS_PASS API_WORKER_WEB_SPLIT`）。
  - `pnpm test:console:ui`：**通过**（`CONSOLE_PASS source`、`CONSOLE_MANAGEMENT_PASS`）。
  - `pnpm test:console:load`：**失败 — 已有基线问题（非 RD2 引入）**。报错：`AssertionError [ERR_ASSERTION]: console never writes to the business database (10000 !== 0)`（`tests/performance/console-load.mjs:276`）。根因：`base/apps/server/src/app.ts`（A02 基线）已默认开启 5000ms 后台 `sweepTimeouts` 定时器，而 `console-load.mjs` 插入 100,000 条合成任务（含 10,000 条过期 `LEASED` 任务）且未传 `sweepIntervalMs: false`。RD2 未修改 Console、后台清扫或编排运行时代码。
- 跳过 `test:console:load` 后在 `E-verify` 补跑剩余 4 步（日志：`E-verify-rest.log`）：
  - `pnpm test:ui`：**通过**（9s，`V12_UI_PASS A19 A20`）。
  - `pnpm test:s01`：**通过**（0s，`S01_PROBE_PASS`）。
  - `pnpm test:scaffold`：**通过**（13s，9/9）。
  - `pnpm verify:scaffold`（首次）：**失败**（126s，`ui-check.mjs:243:53`）。真实缺陷：`record-check.mjs` 在按搜索词验证删除后未清空搜索框，导致紧随其后的 `AINS_VERIFY_CUSTOMER=1` 仍带着 `q=uy2j1lid0` 刷新列表，看不到刚创建的 `'上海'` 单元格。
- 修复 `templates/application/tests/e2e/record-check.mjs`（删除校验后清空搜索并等待空列表与 `暂无记录`）并同步后重跑 `pnpm verify:scaffold`（日志：`E-verify-scaffold.log`，报告：`E-verify/artifacts/scaffold-verify.json`）：
  - 结果：**退出 0，耗时 129 秒**（2026-12-25 13:07:41–13:09:50）。
  - 关键输出：`rd2-web-entry.ts`（1/1，49450.7ms）；带示例应用 `RECORD_UI_PASS [customer]`、`CUSTOMER_UI_PASS`、`RD2_RECORDS_UX_PASS`（50 项，11 张截图）、`CONSOLE_PASS example`；无示例应用 `APP_API_PASS`、`APP_UI_PASS`、`RECORD_UI_PASS [contacts]`、`RD2_NUMERIC_PASS`（28 项，4 张截图）、`CONSOLE_PASS blank`。

### 3. E.4 故障注入与恢复

| 注入故障 | 观察到的拦截 / 失败 | 恢复验证 |
|---|---|---|
| 前端导出误写为 `contributions` | `rd2-web-entry.ts` 中 `pnpm verify:module` 与 `pnpm verify` 均非零退出并定位 `modules/<id>/frontend/public` | 恢复导出名 `contribution` 后同一命令通过 |
| `pages: []`（空页面集合）与漏字段 | `rd2-web-entry.ts` 中 `pnpm test:ui` 失败并给出中文定位错误 | 恢复后通过 `verify:public` 与 `verify:scaffold` |
| 标准记录页 `schema.title` 与 `x-ains.title` 冲突 | `E-context-check:contracts.log` 与 `E-context-generate:contracts.log` 均退出 1，指出双路径与修正建议；`pnpm context` 仍退出 0 只读定位 | 删除重复 `schema.title` 后恢复通过；自定义 v2 页面不误报 |
| 晚到异步保存校验拒绝 | `rd2-record-validation.test.ts` 与 `rd2-customer-api.mjs` 均返回 `400 BLOCKED` / `NAME_BLOCKED`，新增不落库、编辑原值与版本不变、交叠更新旧版本返回 `409 STALE_RECORD` | 校验放行后正常写入（201/200，版本递增） |

## 四、已知限制

1. 已生成的独立应用继续使用各自的 `vendor/ains` 快照，本轮不对已有应用自动升级。
2. `tests/performance/console-load.mjs` 与 A02 默认 5000ms 后台清扫定时器存在已有冲突，超出 RD2 范围，本轮未改动该文件（若另行修复，只需在压测初始化时传 `sweepIntervalMs: false`）。
3. 单题盲测异步校验为本地 `setTimeout` 模拟，未接入外部服务；且单题单次结果不支持统计意义上的首过率结论。
4. 盲测审计中观察到一处轻微体验细节：当服务端返回整数超界 `422`（`priority = 6`）时，弹窗提示 `"优先级填写有误，请检查后重试。"`（已屏蔽英文 Schema，但未写明允许区间 `1–5`）；保存报错文案 `"…后再保 / 存"` 在当前弹窗宽度下存在单字换行。
5. `E-pilot-app` 创建于 12:15（运行时 `vendor/ains` 与终版一致）；13:07 修复的模板 `record-check.mjs` 清空搜索逻辑已在 `E-dist` `verify:public` 与 `E-verify` `verify:scaffold` 中复测通过。
6. 标准记录模块边界保持不变：不含跨记录唯一性、主从表、自动数据迁移、软删除或生产鉴权。

## 五、多题多轮盲测实验（RD2 后续实验）

2026-12-25 · 基于已合入并推送 `origin/main` 的基线 `95b6af6`（远端 Linux CI 已通过，耗时 3m6s；本地带示例 `pnpm verify` 已通过，耗时 269s，含 `tests/performance/console-load.mjs` 关闭后台清扫修复）。

### 实验设置

| 项目 | 值 |
|---|---|
| 目标模型与运行器 | DeepSeek V4.1 Flash（`magpie/opencode-go/deepseek-v4.1-flash`，`pi` worker） |
| 题目与轮次 | 3 道题 × 3 轮 = 9 次独立会话（每题 3 轮提示词完全一致，无参考实现） |
| 应用隔离 | 基于 `main` `95b6af6` 重建的 `dist/local-kit` 生成 9 个全新 `--no-examples` 应用，位于 `/tmp/oacp-501/b678a5fd/run-I9F7nH/ains-rd2-bench-wCvm5u` |
| 单会话预算与干预 | `timeout-ms: 600000`（10 分钟），过程人工介入 0 分钟 |
| 外部判定 | 冻结脚本 `judge-rd2-bench.mjs`（越界 `shasum` 对比、只读 `check:contracts`、`verify:module`、`verify`、黑盒 API 与真实 Chrome 1440×900 / 375×812） |

### 汇总指标（模型耗时与判定耗时分列）

| 题组 | 首过率 | 模型中位耗时（最小–最大） | 外部判定中位耗时 | 人工介入 | 越界 | 错误写入 | 误删 | 入口不可达 | 其他失败 |
|---|---|---|---|---|---|---|---|---|---|
| **总计（n = 9）** | **9/9（100%）** | **176s**（137s–325s） | 22.4s（20.6s–28.0s） | 0 分钟 | 0 | 0 | 0 | 0 | 0 |
| T1 客户字段扩展与改标题 | 3/3 | 192s（175s–249s） | 22.2s | 0 分钟 | 0 | 0 | 0 | 0 | 0 |
| T2 双建档限制规则 | 3/3 | 166s（137s–325s） | 21.8s | 0 分钟 | 0 | 0 | 0 | 0 | 0 |
| T3 同名筛选删除与联系人 | 3/3 | 176s（176s–276s） | 27.7s | 0 分钟 | 0 | 0 | 0 | 0 | 0 |

### 9 次独立运行明细

| 运行 | Task / Dispatch | 模型耗时 | 判定耗时 | 判定检查 | 改动文件数 | 越界 | 结论 | 会话内自报首次失败与自愈 |
|---|---|---|---|---|---|---|---|---|
| `t1-r1` | `task_5c99b759cad3` / `ctx_7570abbc2471` | 175s | 22.6s | 22/22 | 3 | 0 | 通过 | 先跑 `check:contracts` 未先 `generate`；测试 `TS18048`（`contribution.pages` 可能为 `undefined`），用 `?? []` 修复 |
| `t1-r2` | `task_fc6b1a8f7c2f` / `ctx_5fc4e4b3e94e` | 192s | 22.2s | 22/22 | 3 | 0 | 通过 | 测试 `TS18048`（`contribution.pages` 可能为 `undefined`），用 `?? []` 修复 |
| `t1-r3` | `task_36b1677c408f` / `ctx_7206afcabe65` | 249s | 20.6s | 22/22 | 3 | 0 | 通过 | 无 |
| `t2-r1` | `task_745a5881c800` / `ctx_148069d4b206` | 325s | 21.7s | 19/19 | 4 | 0 | 通过 | 测试 `app.inject` 漏写 `url:`（`TS1005`），补齐后通过 |
| `t2-r2` | `task_96153df3de3e` / `ctx_0aa219373f90` | 137s | 21.8s | 19/19 | 4 | 0 | 通过 | 测试 GET 查询 URL 漏写前缀导致 `TypeError`，修正后通过 |
| `t2-r3` | `task_7ed8b37e44db` / `ctx_7dd9343ae075` | 166s | 22.4s | 19/19 | 4 | 0 | 通过 | 测试 `app.inject` 误写 `url + ...`（`TS1005`），改为 `url: url + ...` 后通过 |
| `t3-r1` | `task_f506caa3f85a` / `ctx_68a599268a38` | 276s | 27.7s | 26/26 | 11 | 0 | 通过 | 无 |
| `t3-r2` | `task_e3d5031d2576` / `ctx_07cc59a4ec59` | 176s | 28.0s | 26/26 | 11 | 0 | 通过 | 测试 GET 请求漏写 `/api/records/customer` 前缀返回 404，修正后通过 |
| `t3-r3` | `task_f4f4a751031f` / `ctx_e1d87fa2ad5e` | 176s | 27.5s | 26/26 | 11 | 0 | 通过 | 测试参数/回调隐式 `any`（`TS7006`），补齐类型后通过 |

### 判定脚本透明度与观察

1. **判定脚本首轮缺陷修正（未改动任何被测应用或重跑 worker）**：Wave 1 初判时发现 2 处判定脚本自身 bug——T3 旧版本检查误传 `revision: 0`（`records.ts` 按 `INVALID_REVISION` 返回 400 而非 409），已改为先更新至 rev 2 再用 rev 1 验证 409；T2 UI 流程在服务端 400 `.form-error` 后误调用等待 `onChange` 清除的 `waitForAlertClear`（`RecordsPage.tsx` 仅在下次提交时清除 `.form-error`），已改为等待下一次 `POST` 响应并核对新错误提示。修正后对 `t2-r1`、`t3-r1` 复判，其余 7 个样本均直接使用修正后的同一版判定脚本。
2. **并发判定瞬态抖动**：`t3-r1` 首次在 3 路 worker 并行期间执行判定时，`record-check.mjs:1011` 的清空搜索步骤出现 1 次 15s 超时；改为顺序判定后 `t3-r1`（26/26）、`t3-r2`（26/26）、`t3-r3`（26/26）均一次通过，未复现。
3. **主仓库零越界**：9 次会话结束后 `/Volumes/Data/Coding/bootstrap` 的 `git status --short` 为空，所有 9 个隔离应用的 `outOfScopeFiles` 均为空。
4. **会话内高频自愈点（可作为下一批平台打磨依据）**：
   - 2/3 的 T1 会话遇到 `TS18048`（`contribution.pages` 可选字段类型在测试断言里触发收窄告警）——可考虑收窄 `recordsPage(model)` 的返回类型，使其明确非可选 `pages`。
   - 4/9 的会话在手写 `records.test.ts` 时出现 `app.inject` 语法或 URL 前缀漏写，但均被 `pnpm verify:module` 立即拦截并自行修复。
   - 1/9 的会话先跑了 `check:contracts` 而未先 `generate:contracts`，被只读检查拦截后自行恢复。
5. **实验边界**：本实验 `n = 9` 覆盖的是标准单表记录模块、异步保存前规则与多模块协同（新增 `contacts`）；不代表复杂主从表、存量数据迁移、自定义 Amis/React 页面或生产鉴权场景的成功率。

## 六、AINS 与普通工程受控 A/B 盲测（RD2 后续实验）

2026-12-25 · 基线 `main` `95b6af6`（与第五节同一基线）。原始数据：[ab-bench-2026-12-25.json](ab-bench-2026-12-25.json)；图表：`docs/artifacts/ab-bench-scorecard.svg`、`docs/artifacts/ab-bench-elapsed.svg`、`docs/artifacts/ab-bench-cost.svg`（注意：仓库当前提交的三张 SVG 已更新为第七节 v2 复测数据；如需重绘本节 v1 图表，可运行 `node scripts/ab-bench-charts.mjs docs/ai/ab-bench-2026-12-25.json`）。

![AINS 与普通工程对照计分卡](../artifacts/ab-bench-scorecard.svg)

![会话耗时对比](../artifacts/ab-bench-elapsed.svg)

![流程开销与变更规模](../artifacts/ab-bench-cost.svg)

### 实验设置

| 项目 | 值 |
|---|---|---|
| 目标模型与运行器 | DeepSeek V4.1 Flash（`magpie/opencode-go/deepseek-v4.1-flash`，`pi` worker） |
| 对照臂 | `ains`：`create:app --no-examples` 生成并启用 `customer` 模块；`plain`：普通 React + Fastify + SQLite 工程（无模块化契约与平台门禁） |
| 题目与轮次 | 3 道题 × 3 轮 × 2 臂 = 18 次独立会话（每题每轮两臂提示词一致，无参考实现） |
| 并发与预算 | 4 路并发；`timeout-ms: 900000`（15 分钟）；过程人工介入 0 分钟 |
| 应用隔离 | 18 个独立应用目录，位于本机 `/Volumes/Data/orca-ab-bench/ab-20261225/apps/<runId>`（未纳入仓库） |
| 外部判定 | 同一版 `judge-ab-blackbox.mjs`：改动前后 `shasum` 范围与 diff 审计、应用自带 `pnpm verify`、黑盒 API、真实 Chrome 1440×900 / 375×812 |

### 汇总指标（模型耗时与判定耗时分列）

| 指标 | plain（n=9） | ains（n=9） |
|---|---|---|
| 首次验收通过 | 9/9 | 9/9 |
| 判定检查项 | 153/153 | 153/153 |
| 越界文件 / 人工介入 | 0 / 0 分钟 | 0 / 0 分钟 |
| 模型中位耗时（最小–最大） | 199s（136–409s） | 408s（237–604s） |
| 外部判定中位耗时（最小–最大） | 3.7s（3.2–7.7s） | 15.2s（13.4–18.2s） |
| 改动文件数 均值（最小–最大） | 6.2（3–12） | 7.3（3–14） |
| diff 行数 中位数（最小–最大） | 362（251–1625） | 404（297–1416） |

### 分任务中位数

| 题组 | plain 通过 | plain 中位耗时 | plain diff 中位 | ains 通过 | ains 中位耗时 | ains diff 中位 |
|---|---|---|---|---|---|---|
| T1 | 3/3 | 166s | 292 | 3/3 | 408s | 325 |
| T2 | 3/3 | 288s | 319 | 3/3 | 373s | 379 |
| T3 | 3/3 | 264s | 1294 | 3/3 | 529s | 1165 |

### 18 次独立运行明细

| 运行 | Task / Dispatch | 模型耗时 | 判定耗时 | 判定检查 | 改动文件数 | diff 行数 | 越界 | 结论 |
|---|---|---|---|---|---|---|---|---|
| `plain-t1-r1` | `task_3270613787ec` / `ctx_1519ebde8b89` | 164s | 3.4s | 17/17 | 4 | 251 | 0 | 通过 |
| `ains-t1-r1` | `task_2245fdec42d1` / `ctx_5a8a5e9cfc1d` | 520s | 15.2s | 17/17 | 6 | 943 | 0 | 通过 |
| `plain-t1-r2` | `task_3bd19a516a33` / `ctx_0acc5f994ad8` | 170s | 3.6s | 17/17 | 5 | 292 | 0 | 通过 |
| `ains-t1-r2` | `task_c9ed3b7c6b9a` / `ctx_4ca5a5b68762` | 408s | 14.8s | 17/17 | 6 | 325 | 0 | 通过 |
| `plain-t1-r3` | `task_0de684b4e80a` / `ctx_c6cf224b06b0` | 166s | 7.7s | 17/17 | 5 | 447 | 0 | 通过 |
| `ains-t1-r3` | `task_12dbc6e9aa5e` / `ctx_b99d4d0370f5` | 251s | 13.4s | 17/17 | 5 | 297 | 0 | 通过 |
| `plain-t2-r1` | `task_ded5e85c88fa` / `ctx_c035bc6d6ad3` | 288s | 3.7s | 14/14 | 3 | 319 | 0 | 通过 |
| `ains-t2-r1` | `task_6ced7b87d014` / `ctx_692fecfa4389` | 381s | 15.2s | 14/14 | 3 | 404 | 0 | 通过 |
| `plain-t2-r2` | `task_5dbaefe24348` / `ctx_f30f5d8aa291` | 409s | 3.2s | 14/14 | 3 | 362 | 0 | 通过 |
| `ains-t2-r2` | `task_f98d00a38b25` / `ctx_d4226b01e075` | 373s | 13.7s | 14/14 | 3 | 379 | 0 | 通过 |
| `plain-t2-r3` | `task_6d15fff0f6dd` / `ctx_77cd5e63d892` | 136s | 3.3s | 14/14 | 3 | 287 | 0 | 通过 |
| `ains-t2-r3` | `task_5c008559f7e4` / `ctx_5aff283c2db3` | 237s | 15.2s | 14/14 | 3 | 333 | 0 | 通过 |
| `plain-t3-r1` | `task_a6942eb6c02e` / `ctx_f93db9a90d6e` | 199s | 6.5s | 20/20 | 10 | 966 | 0 | 通过 |
| `ains-t3-r1` | `task_07483c74ddb4` / `ctx_b0b79231b079` | 529s | 16.6s | 20/20 | 13 | 1165 | 0 | 通过 |
| `plain-t3-r2` | `task_e7278f138dbb` / `ctx_f55386d28e76` | 328s | 6.6s | 20/20 | 12 | 1625 | 0 | 通过 |
| `ains-t3-r2` | `task_40a2fca61eae` / `ctx_a9de6f7759ec` | 604s | 18.2s | 20/20 | 13 | 887 | 0 | 通过 |
| `plain-t3-r3` | `task_d12edc433ff1` / `ctx_e7a5850eb05b` | 264s | 6.8s | 20/20 | 11 | 1294 | 0 | 通过 |
| `ains-t3-r3` | `task_389b09e819ed` / `ctx_2bd6d1d2926e` | 525s | 17.3s | 20/20 | 14 | 1416 | 0 | 通过 |

### 观察与边界

1. **通过率持平**：两臂各 9/9 首次验收通过（合计 18/18），判定检查项合计 153/153 与 153/153，越界文件 0，人工介入 0 分钟；未出现错误写入、误删或入口不可达。本实验不支持「AINS 通过率更高」的结论。
2. **耗时 AINS 更高**：三类任务的 AINS 中位会话耗时均高于 plain（T1 408s vs 166s、T2 373s vs 288s、T3 529s vs 264s），判定中位耗时 15.2s vs 3.7s。该差异与 AINS 臂 `pnpm verify` 额外包含契约生成/校验与内置 API/UI 验收一致，但本实验未做归因拆解，不排除其他因素。
3. **变更规模接近**：两臂 diff 中位数 362 与 404 行；T3 因包含新增模块，两臂均显著高于 T1/T2（plain 1294 行、ains 1165 行）。
4. **对照基线已预置能力**：plain 臂的起始工程已包含记录模块、租户/应用隔离、乐观锁、422 校验与浏览器验收所需结构，因此本实验衡量的是「同等能力下的流程开销」，无法回答「AINS 脚手架省掉多少工作」；后者需要两臂都从空工程起步的对照实验。
5. **首轮基准作废与重跑**：首轮基准在 Orca 临时目录 `/tmp/oacp-501/.../run-I9F7nH` 运行，会话轮转时该目录被清理，在途工作区与未评判证据丢失；其中 2 个 worker 自行从会话上下文恢复源码并重建依赖，其结果不采用。本节 18 组数据全部来自持久目录 `/Volumes/Data/orca-ab-bench/ab-20261225` 的从头重跑，旧批次状态仅归档于本机 `ab-bench-state.batch1-aborted.json`（未纳入仓库）。
6. **判定口径**：18 次判定使用同一版判定脚本，判定过程未修改被测应用、未重跑 worker；判定脚本、18 份 `judge-report.json` 与 48 张截图保存在本机，未纳入仓库。
7. **实验边界**：每臂 n=9，覆盖标准单表记录模块、保存前业务规则与多模块协同；使用合成数据、临时 SQLite 与单一 Chromium 浏览器；耗时含最长约 8 秒的轮询误差与 4 路并发负载；不代表复杂主从表、存量数据迁移、自定义页面或生产鉴权场景。

## 七、优化后受控 A/B 复测（v2，基线 `702c5f5`）

2026-12-25 · 基线 `main` `702c5f5`（在 `95b6af6` 上完成数值输入与范围校验修复、AMIS 按需打包解耦、并行类型检查与单次契约/构建提速、`assertRecordInvariants` 测试辅助、以及内置 `AGENTS.md` 与 `ains-dev` / `ains-scaffold` Skills 后复测）。原始数据：[ab-bench-2026-12-25-v2.json](ab-bench-2026-12-25-v2.json)；图表：`docs/artifacts/ab-bench-scorecard.svg`（README 使用的对照计分卡）、`docs/artifacts/ab-bench-elapsed.svg`、`docs/artifacts/ab-bench-cost.svg`（均由 `node scripts/ab-bench-charts.mjs` 生成）。

![AINS 与普通工程对照计分卡](../artifacts/ab-bench-scorecard.svg)

![会话耗时对比](../artifacts/ab-bench-elapsed.svg)

![流程开销与变更规模](../artifacts/ab-bench-cost.svg)

### 实验设置

| 项目 | 值 |
|---|---|
| 目标模型与运行器 | DeepSeek V4.1 Flash（`magpie/opencode-go/deepseek-v4.1-flash`，`pi` worker） |
| 对照臂 | `ains`：`702c5f5` 的 `create:app --no-examples` 应用（含内置 `AGENTS.md` 与 `ains-dev` Skill）；`plain`：普通 React + Fastify + SQLite 工程 |
| 题目与轮次 | 与第六节完全相同的 3 道盲测题 × 3 轮 × 2 臂 = 18 次独立会话（无参考实现，过程人工介入 0 分钟） |
| 并发与预算 | 4 路并发；`timeout-ms: 900000`（15 分钟） |
| 应用隔离 | 18 个独立应用目录，位于本机 `/Volumes/Data/orca-ab-bench/ab-20261225-v2/apps/<runId>`（未纳入仓库） |
| 外部判定 | 与第六节同一版冻结脚本 `judge-ab-blackbox.mjs`（复测前用首轮 6 个样本预检，结果 6/6 完全一致） |

### v1 → v2 演进与两臂汇总

| 指标 | plain v1（n=9） | plain v2（n=9） | ains v1（n=9） | ains v2（n=9） |
|---|---|---|---|---|
| 首次整体验收（含 `pnpm verify`） | 9/9 | 9/9 | 9/9 | 8/9\* |
| 黑盒功能验收（API + Chrome） | 9/9 | 9/9 | 9/9 | 9/9 |
| 判定检查项 | 153/153 | 153/153 | 153/153 | 152/153\* |
| 越界文件 / 人工介入 | 0 / 0 分钟 | 0 / 0 分钟 | 0 / 0 分钟 | 0 / 0 分钟 |
| 模型中位耗时（最小–最大） | 199s（136–409s） | 176s（138–454s） | 408s（237–604s） | 229s（172–414s） |
| 其中 T3 新增模块中位耗时 | 264s | 348s | 529s | 229s |
| `pnpm verify` 中位耗时 | — | 2.51s（2.08–5.85s） | — | 6.68s（5.58–21.06s） |
| 外部判定中位耗时（最小–最大） | 3.7s（3.2–7.7s） | 4.1s（3.4–7.8s） | 15.2s（13.4–18.2s） | 8.2s（7.1–22.6s） |
| 改动文件数 均值（最小–最大） | 6.2（3–12） | 6.3（3–13） | 7.3（3–14） | 5.9（3–11） |
| 总 diff 行数 中位数（最小–最大） | 362（251–1625） | 473（261–1609） | 404（297–1416） | 372（187–575） |
| 纯业务代码改动 中位（累计 / 范围） | — | 101（2817 / 55–915） | — | 38（330 / 13–61） |
| 分叉标准 UI 页面次数 | — | 0/9 | 3/9 | 0/9 |
| 重复手写 E2E 测试次数（累计行） | — | 3/9（813 行） | 4/9 | 0/9（0 行） |

> \* `ains-t1-r3` 严格首判因内置 `tests/e2e/record-check.mjs:1011` 并发抢焦超时导致 16/17；未改任何应用源码的独立复判为 **17/17 通过**（`verifyMs: 5.86s`、`judgeMs: 7.4s`）。该并发抖动已在后续改动中根因定位并修复（见下）。

### 分任务中位数（v2）

| 题组 | plain 通过 | plain 耗时 | plain 总 diff | plain 业务代码 | ains 通过 | ains 耗时 | ains 总 diff | ains 业务代码 |
|---|---|---|---|---|---|---|---|---|
| T1 | 3/3 | 150s | 288 | 101 | 2/3（黑盒 3/3） | 218s | 205 | 13 |
| T2 | 3/3 | 148s | 338 | 86 | 3/3 | 245s | 372 | 38 |
| T3 | 3/3 | 348s | 1513 | 888 | 3/3 | 229s | 573 | 61 |

### 18 次独立运行明细（v2）

| 运行 | Task / Dispatch | 模型耗时 | `verify` | 判定耗时 | 判定检查 | 改动文件 | 总 diff | 业务代码 | 越界 | 结论 |
|---|---|---|---|---|---|---|---|---|---|---|
| `plain-t1-r1` | `task_1e4319e93c92` / `ctx_cce231cdd2df` | 138s | 2.22s | 3.7s | 17/17 | 4 | 288 | 101 | 0 | 通过 |
| `ains-t1-r1` | `task_924658f75738` / `ctx_cf51aadf7522` | 255s | 6.40s | 8.0s | 17/17 | 3 | 205 | 13 | 0 | 通过 |
| `plain-t2-r1` | `task_c35fe7976d8a` / `ctx_b74b64a3ab5e` | 145s | 2.24s | 3.8s | 14/14 | 3 | 338 | 86 | 0 | 通过 |
| `ains-t2-r1` | `task_2c8fdd1572e2` / `ctx_eca455e08921` | 191s | 6.22s | 7.8s | 14/14 | 3 | 352 | 38 | 0 | 通过 |
| `plain-t3-r1` | `task_3fe694a4ebc1` / `ctx_7195f633e39f` | 454s | 4.60s | 6.6s | 20/20 | 13 | 1513 | 888 | 0 | 通过 |
| `ains-t3-r1` | `task_727002580adb` / `ctx_6c6609c122ff` | 414s | 7.08s | 9.5s | 20/20 | 11 | 575 | 61 | 0 | 通过 |
| `plain-t1-r2` | `task_95f2f2c294c0` / `ctx_f7039c422404` | 234s | 2.24s | 3.6s | 17/17 | 4 | 473 | 131 | 0 | 通过 |
| `ains-t1-r2` | `task_689d2e56656c` / `ctx_c575f5072a16` | 172s | 5.78s | 7.3s | 17/17 | 4 | 222 | 13 | 0 | 通过 |
| `plain-t2-r2` | `task_f343df1afa6f` / `ctx_350c97ab63b2` | 176s | 2.51s | 4.1s | 14/14 | 4 | 488 | 89 | 0 | 通过 |
| `ains-t2-r2` | `task_11e3d3a089a0` / `ctx_4ea2af09b71c` | 245s | 6.68s | 8.2s | 14/14 | 3 | 372 | 29 | 0 | 通过 |
| `plain-t3-r2` | `task_222453fabb4b` / `ctx_b883adb1ac34` | 348s | 5.85s | 7.8s | 20/20 | 12 | 1609 | 915 | 0 | 通过 |
| `ains-t3-r2` | `task_b71e59c6d19e` / `ctx_d230a4aed379` | 196s | 7.40s | 9.7s | 20/20 | 11 | 502 | 61 | 0 | 通过 |
| `plain-t1-r3` | `task_59fac49ecf69` / `ctx_69cce905af5c` | 150s | 2.56s | 4.1s | 17/17 | 4 | 264 | 76 | 0 | 通过 |
| `ains-t1-r3` | `task_749d2983aaf7` / `ctx_0bad9fbe246f` | 218s | 21.06s | 22.6s | 16/17 | 4 | 187 | 13 | 0 | 首次失败（16/17，E2E 抖动；未改源码复判 17/17） |
| `plain-t2-r3` | `task_5f591886d5c1` / `ctx_d74601936510` | 148s | 2.08s | 3.4s | 14/14 | 3 | 261 | 55 | 0 | 通过 |
| `ains-t2-r3` | `task_0f5cc83abdcd` / `ctx_3e67773b2258` | 339s | 5.58s | 7.1s | 14/14 | 3 | 482 | 41 | 0 | 通过 |
| `plain-t3-r3` | `task_223f89d430fe` / `ctx_2bfb00b5e096` | 280s | 4.45s | 6.5s | 20/20 | 10 | 992 | 476 | 0 | 通过 |
| `ains-t3-r3` | `task_a13243608ee2` / `ctx_f4810f719daf` | 229s | 6.77s | 8.8s | 20/20 | 11 | 573 | 61 | 0 | 通过 |

### `record-check.mjs:1011` 并发抖动根因修复与压测

- **现象与复现**：复测期间 `ains-t1-r3`（worker 内及严格首判）均遇到 `清空搜索恢复空列表 未收到预期请求 GET /api/records/customer?q=""`（15s 超时）。6 路并发压测（`task-407`）首轮即捕获现场：`input[name="q"]` 仍残留旧查询词 `"uy3utmyl0"`，点击「查询」后发出的是 `GET ?page=1&q=uy3utmyl0`。
- **根因**：删除记录后 `foundation/runtime/web/RecordsPage.tsx` 调用 `dialog.current?.close()`，原生 `close` 事件异步触发 `onClose={restoreFocus}`；在并发负载下该回调可能在 Playwright 执行 `searchInput.fill('')` 中途把焦点抢回「新增」按钮，导致搜索框未被清空。
- **修复**：
  1. `foundation/runtime/web/RecordsPage.tsx`：新增 `openerRef` 并收紧 `restoreFocus()`，仅当 `document.activeElement` 为空、`document.body`/`documentElement`、仍在 `dialog` 内或仍停留在 `opener`/`trigger` 时才恢复焦点；若焦点已主动移至外部控件（如搜索框），直接返回不抢焦。
  2. `templates/application/tests/e2e/record-check.mjs`：将 `Ajv` 实例移入 `loadStandardModels()` 使其可重入；为 `runAndWaitGet` 附加超时期间收到的 `GET q` 列表以利排障；新增 `setSearchInput` 校验赋值并仅在不匹配时重试兜底。
- **回归与压测**：基于重建后的 `dist/local-kit` 新建含 `customer`（`city`/`creditScore`）与 `contacts`（`score`）的隔离应用，`rd2-records-ux.mjs`（50 项检查，含 Esc/取消/保存/删除/冲突恢复全部焦点归位）与 `rd2-numeric.mjs`（30 项检查）全部通过；随后执行 **6 路并发 × 4 轮 = 24 次**独立进程 `run-ui.mjs` 压测，结果 **24/24 通过、0 失败、0 次 `setSearchInput` 重试**（总耗时 15.5s）。

### 观察与边界

1. **优化前后改善明显**：相比 v1，AINS 模型中位耗时从 408s 降至 229s（降 43.9%），外部判定中位耗时从 15.2s 降至 8.2s（降 45.9%）；复制分叉标准 UI 页面从 3/9 降至 0/9，重复手写 E2E 测试从 4/9 降至 0/9。
2. **优势集中在业务代码精简与新增模块**：纯业务代码改动中位数 38 vs 101 行（9 次累计 330 vs 2,817 行，少 8.5 倍）；新增完整模块 `contacts` 并扩展 `customer`（T3）时，AINS 中位耗时 229s vs 348s（快 1.52 倍）、总 diff 573 vs 1,513 行（少 2.64 倍）。
3. **单模块小改与判定耗时仍偏慢**：T1（218s vs 150s）、T2（245s vs 148s）与总中位耗时（229s vs 176s，1.30 倍）仍高于 plain，外部判定中位耗时 8.2s vs 4.1s（2.00 倍，其中 `pnpm verify` 6.68s vs 2.51s，含契约校验与内置真实浏览器验收）。
4. **实验边界**：与第六节一致，`plain` 起始工程已预置记录模块、租户/应用隔离、乐观锁与 422 校验；每臂 n=9，覆盖标准单表记录模块、保存前业务规则与新增模块，使用合成数据、临时 SQLite 与单一 Chromium 浏览器，耗时含最长约 8 秒轮询误差与 4 路并发负载。
