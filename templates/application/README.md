# __APP_TITLE__

由 AINS（AI Native Scaffold）生成的应用骨架：平台运行时位于 `vendor/ains/`，业务模块位于 `modules/`，宿主位于 `apps/`。

> **AI 协作入口**：修改业务模块前先阅读 [AGENTS.md](AGENTS.md) 与 [ains-dev 技能指引](.agents/skills/ains-dev/SKILL.md)，并运行 `pnpm context <module>`。

## 快速开始

```bash
pnpm install
pnpm demo      # 构建 Web 并启动 API + Worker：http://127.0.0.1:8787
pnpm dev       # Vite + API + Worker 开发，并监听契约/清单变化
pnpm verify:core  # 生成、检查、类型、测试、Web 构建与 API/Worker E2E
pnpm verify    # 含浏览器 UI 验收
pnpm catalog contentRef
```

## 本机只读控制台

`AINS_CONSOLE_ENABLED=true pnpm start` 启动 API 和独立控制台。需要同时启动 Worker 和开发页面时用 `AINS_CONSOLE_ENABLED=true pnpm dev`。打开 [本机控制台](http://127.0.0.1:9090/_ains/)，从启动日志提示的私有临时文件读取令牌。正常退出时删除该文件。浏览器刷新需重新登录。

控制台默认关闭。需要长期启用时，将 `"console": { "enabled": true, "mode": "readonly", "port": 9090, "path": "/_ains" }` 合并进工程根的 `ains.config.json` 并重启。不要提交令牌。`AINS_CONSOLE_ENABLED=false` 可临时关闭，`AINS_CONSOLE_PORT` 可换端口。禁止直接对公网发布。

模块页列出当前装配的接口和模型字段。服务、任务、事件只显示宿主的 `DEMO_TENANT_ID` 和 `DEMO_APP_ID` 范围，默认是 `demo-tenant` 和 `demo-app`。没有开 Worker 时心跳可能显示离线。控制台不提供修改操作。

## 创建业务模块

在工程根目录运行以下命令。模块 ID 使用小写英文和短横线。

```bash
pnpm create:module customer --title 客户管理
pnpm context customer
pnpm verify:module customer
pnpm dev
```

创建命令会写入 `modules/customer`、更新启用清单并生成契约。已有同名模块会拒绝覆盖。浏览器打开 Vite 输出的本地地址，选择「客户管理」。该模块使用同步 API，不需要创建工作流或 Worker。

字段定义在 `modules/customer/contracts/schemas/customer-input.v1.schema.json`。例如将以下对象的属性合并到 `properties` 中，再执行 `pnpm generate:contracts` 和 `pnpm verify:module customer`。开发服务已运行时请重启 API 以重新加载契约。

```json
{ "city": { "type": "string", "title": "城市", "maxLength": 64 } }
```

支持字符串、字符串枚举、整数和数字。字段标签来自 `properties.*.title`，`required` 控制必填项。默认 React 表格和表单按 `properties` 顺序与字段标题呈现，修改 `frontend/pages/<id>.page.v1.json` 不会重排默认 React 列表（页面 JSON 仅维护 AMIS 页面与白名单资源）。改变字段名、必填项或枚举值后要同步修改测试样例，并自行设计存量记录迁移。模型和标题修改不改写手写扩展源码与历史数据。

### 常见修改与验收路径

先运行 `pnpm context customer`。在 `standardRecord` 中查看字段和约束、表单和列表的来源、API、可编辑的前后端入口及测试文件。该命令只读，标题冲突时仍可运行。没有标准模型的模块仅列出已知资源。

| 目标 | 操作 |
|---|---|
| 新增城市 | 编辑上述 Schema 的 `properties.city`。在 `modules/customer/tests/records.test.ts` 验证省略、64 字符及超长输入 |
| 修改显示标题 | 改 Schema 的 `x-ains.title`。保留作为 TypeScript 类型名的顶层 `title`。旧标准页有同名标题时仍可用，如有冲突，按提示删除页面 JSON 的 `schema.title` |
| 拒绝违规建档 | 在 `modules/customer/backend/public.ts` 给 `recordRoutes` 传第二个参数 `beforeSave`。同步抛错或返回被拒绝的 Promise 都会阻止写入。异步规则须等待全部检查结束 |
| 定制页面 | 在 `modules/customer/frontend/public.ts` 导出 `contribution`。保留标准模型时，浏览器验收会依据模型核对入口、字段和增删改查 |

先用 `pnpm verify:module customer` 快速检查生成物、类型和模块测试，再用 `pnpm verify` 在独立临时库中运行浏览器检查。修改模型或后端后重启正在运行的 API。不要手改 `.ains/`、`vendor/ains/` 或已有业务数据。

如果自动生成的数据不满足业务规则，在模块的 `tests/ui-fixtures.json` 里为相应字段指定合法样例。例如创建与修改需要不同的名称时，可写入以下内容。

```json
{ "create": { "name": "青山商行" }, "update": { "name": "远山商行" } }
```

## 目录

- `apps/{server,worker,web}`：薄宿主，经 `.ains/generated/registry/*` 加载项目模块。
- `modules/{orders,profile}`：可选示例，使用 --no-examples 时省略。
- `vendor/ains/`：版本化本地运行包（平台编译公共入口、类型、协议与生成工具）。
- `scripts/`、`tests/`：本地开发与验收入口。
- `.ains/`、`dist/`：自动生成的持续派生与构建输出，可清理重建。
