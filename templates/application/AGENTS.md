# AINS 应用协作指南

开始改动业务模块前，先阅读 [`.agents/skills/ains-dev/SKILL.md`](.agents/skills/ains-dev/SKILL.md) 并运行 `pnpm context <module>`。

## 任务路由

| 目标 | 唯一推荐改动位置 | 后续命令 |
| --- | --- | --- |
| 改字段 / 改页面显示标题 | `modules/<id>/contracts/schemas/<id>-input.v1.schema.json`（`properties` / `x-ains.title`） | `pnpm generate:contracts` |
| 加保存前业务规则 | `modules/<id>/backend/public.ts` 的 `recordRoutes(contract, beforeSave)`，拒绝时 `throw badRequest(code, msg)` | `pnpm verify:module <id>` |
| 新建标准业务模块 | 运行 `pnpm create:module <id> --title <标题>`，再编辑生成的 Schema | `pnpm verify:module <id>` |
| 补模块 API 测试 | `modules/<id>/tests/records.test.ts` 调用 `assertRecordInvariants`（`vendor/ains/foundation/runtime/server/index.js`），手写用例仅测新增字段边界与业务规则 | `pnpm verify:module <id>` |

## 平台已内置保证（不要重写）

- **`recordRoutes`**：`/api/records/<id>`、响应信封 `{ status, code, msg, data }`、`x-tenant-id`/`x-app-id` 隔离、Schema 422 拒写、可选字段省略不落库、乐观锁 409 与 `q` 搜索。
- **`recordsPage(model)`**：按 Schema 顺序渲染列表/新增/编辑/查询弹窗、中文 `role="alert"` 报错与草稿保留、整数与数字输入（`type="text"` + `inputMode`）客户端拦截非法符号/小数/范围且不发写请求、删除弹窗展示全部可见字段便于同名区分、375px 窄屏无横向滚动。
- **`pnpm verify`**：内置 `tests/e2e/record-check.mjs`，按已启用模块 Schema 执行真实浏览器验收；若业务规则限制自动样例，在 `modules/<id>/tests/ui-fixtures.json` 指定合法 `create` / `update`。

## 禁止事项

- 不要修改 `.ains/`、`vendor/ains/`、锁文件或已有业务数据。
- 不要为了字段、标题、整数输入校验或删除复核而复制重写 `RecordsPage`。
- 不要为标准记录页重复编写 Playwright E2E 脚本；修改 `frontend/pages/*.page.v1.json` 不会改变默认 React 列表。

## 最小验证回路

`pnpm context <id>` → 最小改动 → `pnpm verify:module <id>`（迭代期快速反馈）→ 收尾运行 1 次 `pnpm verify`。
