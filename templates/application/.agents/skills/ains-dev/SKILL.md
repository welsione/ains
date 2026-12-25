---
name: ains-dev
description: 在 AINS 生成的应用内高效开发与验证标准业务模块。涉及修改 Schema 字段/显示标题、编写 beforeSave 保存前业务规则、执行 create:module 新增模块、使用 assertRecordInvariants 补测试、或排查 verify/contracts/title 冲突时使用。
---

# AINS 应用模块开发指南

本应用采用契约先行、模块自包含架构。平台运行时位于 `vendor/ains/`，业务代码位于 `modules/<id>/`。

## 1. 先定位上下文

改动任一模块前先运行（只读，不会写入文件）：

```bash
pnpm context <module>
```

重点读取输出中的 `standardRecord`：字段清单、约束、API 基址、可扩展入口、`platformGuarantees`、`testHelper` 与 `tests`。

## 2. 标准任务最小改动路径

### 改字段或改显示标题

只编辑 `modules/<id>/contracts/schemas/<id>-input.v1.schema.json`，不改前端、后端或 `frontend/pages/*.page.v1.json`：

- **显示标题**：修改 `x-ains.title`（保持顶层 `title` 作为 TypeScript 类型名不变）。
- **新增/调整字段**：在 `properties` 中定义 `title`（中文标签）、`type`（`string` / `integer` / `number`）及 `enum` / `minLength` / `maxLength` / `pattern` / `minimum` / `maximum` 等约束；必填项写入 `required`。

修改后运行 `pnpm generate:contracts`。默认 React 列表、表单与服务端 422 校验会自动同步。

### 加保存前业务规则

只编辑 `modules/<id>/backend/public.ts`，向 `recordRoutes` 传入第二个参数 `beforeSave`（支持同步或异步）：

```ts
import { badRequest } from '../../../vendor/ains/foundation/runtime/core/errors.js';
import { recordRoutes } from '../../../vendor/ains/foundation/runtime/server/records.js';
import type { ExampleInputV1 } from '../../../.ains/generated/modules/example/contracts/example-input/v1.js';

async function beforeSave(values: Readonly<ExampleInputV1>): Promise<void> {
  if (values.name.trim() === '无效示例') {
    throw badRequest('EXAMPLE_NAME_INVALID', '请填写真实名称后再保存。');
  }
}

export const registerServer = recordRoutes<ExampleInputV1>('example-input.v1', beforeSave);
```

- Schema 校验先于 `beforeSave`；拒绝时新增不落库、编辑原值与版本不变。
- 删除操作不会触发 `beforeSave`。
- 并发慢校验结束后若记录已更新，数据库乐观锁仍返回 `409 STALE_RECORD`。

### 新建标准业务模块

不要手写路由、表结构或页面骨架，直接运行：

```bash
pnpm create:module <id> --title <中文标题>
```

随后按「改字段」编辑生成的 Schema 即可。

### 编写模块测试

在 `modules/<id>/tests/records.test.ts` 中复用平台提供的 `assertRecordInvariants` 覆盖通用契约（创建/读取、422 未知字段、404 缺失、租户/应用隔离、可选字段省略、更新、搜索、409 旧版本与删除），手写用例仅聚焦新增字段边界与自定义 `beforeSave` 规则：

```ts
import { assertRecordInvariants } from '../../../vendor/ains/foundation/runtime/server/index.js';
```

### 自定义浏览器验收样例

若 `beforeSave` 拒绝默认自动生成的样例，在 `modules/<id>/tests/ui-fixtures.json` 中提供合法样例：

```json
{ "create": { "name": "示例甲" }, "update": { "name": "示例乙" } }
```

## 3. 平台内置保证与反模式

- **已内置，勿重写**：响应信封、租户/应用隔离、Schema 422、可选字段省略不落库、乐观锁 409、中文 `role="alert"` 错误与草稿保留、整数/数字输入（`type="text"` + `inputMode`）对非法符号/小数/范围的客户端拦截、删除弹窗全字段复核、375px 窄屏无横向滚动，以及 `tests/e2e/record-check.mjs` 浏览器验收。
- **不要 fork `RecordsPage`**：除非需要完全自定义非标准交互。
- **不要修改 `frontend/pages/*.page.v1.json` 期待改变 React 列表**：该 JSON 仅服务 AMIS 页面。
- **不要修改 `.ains/` 或 `vendor/ains/`**。
- **不要为标准记录页重复手写 Playwright E2E 脚本**。

## 4. 验证命令阶梯

1. 契约重算：`pnpm generate:contracts`
2. 迭代期快验：`pnpm verify:module <id>`（只跑 1 次契约重算、只读检查、并行类型检查与单模块测试）
3. 收尾全验：`pnpm verify`（含构建与真实浏览器验收；修改模型或后端后若开发服务在运行，需重启 API）

## 5. 常见报错速查

- **标准记录页标题冲突**：旧页面 JSON 的 `schema.title` 与模型 `x-ains.title` 不一致时，按报错提示删除旧页面 JSON 中的 `schema.title`。
- **前端导出报错**：`modules/<id>/frontend/public.ts` 的导出名必须是 `contribution`。
- **只读 `check:contracts` 失败**：先运行 `pnpm generate:contracts`，不要手改 `.ains/`。
