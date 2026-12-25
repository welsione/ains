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
