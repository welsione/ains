---
name: ains-scaffold
description: 在 AINS 平台仓库中创建新独立应用、生成标准业务模块并按契约先行方式迭代。当用户要从零新建 AINS 应用、生成模块骨架或了解如何进入生成应用继续开发时使用。
---

# AINS 脚手架创建与起步指南

AINS（AI Native Scaffold）用于快速生成契约先行、模块自包含、带自动化验证门禁的全栈应用（TypeScript + Fastify + React + Node SQLite）。

## 1. 创建独立应用

在 AINS 平台仓库根目录执行：

```bash
pnpm create:app ../my-app --title 我的应用 --no-examples
```

- `--no-examples` 生成纯净骨架（仅保留治理/编排平台能力与空 `modules/`），适合新业务项目。
- 省略 `--no-examples` 仅在本地包含 `examples/order-analysis` 时附加订单分析示例。
- `--no-install` 可跳过依赖安装（之后手动 `pnpm install --frozen-lockfile`）。

## 2. 生成标准业务模块

进入新生成的应用目录后：

```bash
cd ../my-app
pnpm create:module customer --title 客户管理
pnpm context customer
pnpm verify:module customer
```

每个标准记录模块自动拥有：

- 唯一权威契约：`modules/<id>/contracts/schemas/<id>-input.v1.schema.json`
- 后端运行时入口：`modules/<id>/backend/public.ts`（`recordRoutes` 支持第二个参数 `beforeSave`）
- 前端运行时入口：`modules/<id>/frontend/public.ts`（`recordsPage(model)` 自动渲染增删改查、中文报错、数值与范围校验、删除全字段复核与窄屏适配）
- 模块测试：`modules/<id>/tests/records.test.ts`（默认复用 `assertRecordInvariants`）

## 3. 进入应用后的开发规范

新生成的应用已内置：

- `AGENTS.md`：首屏任务路由、平台已内置保证与禁止事项。
- `.agents/skills/ains-dev/SKILL.md`：改字段/标题、`beforeSave` 规则、测试助手、`ui-fixtures.json` 与排障手册。

进入应用目录后，直接遵循该应用内的 `AGENTS.md` 与 `ains-dev` skill 完成日常迭代：

1. `pnpm context <module>` 查看字段、约束与入口。
2. 仅编辑权威 Schema / `beforeSave` / 模块测试。
3. 迭代期运行 `pnpm verify:module <module>`。
4. 收尾运行 1 次 `pnpm verify`。

## 4. 平台级改动边界

- 不要修改已有独立应用里的 `vendor/ains/` 或 `.ains/`；平台升级通过重新构建 `dist/local-kit` 后交付给新建应用。
- 在平台仓库修改运行时或模板后，运行 `pnpm verify:public` 验证公开链路与新生成应用。
