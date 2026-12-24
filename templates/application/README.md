# __APP_TITLE__

由 AINS（AI Native Scaffold）生成的应用骨架：平台运行时位于 `vendor/ains/`，业务模块位于 `modules/`，宿主位于 `apps/`。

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

支持字符串、字符串枚举、整数和数字。字段标题用于表格和表单，`required` 控制必填项。改变字段名、必填项或枚举值后要同步修改测试样例，并自行设计存量记录迁移。手写扩展保留在 `backend/public.ts` 和 `frontend/public.ts`，无需重复执行创建命令。

## 目录

- `apps/{server,worker,web}`：薄宿主，经 `.ains/generated/registry/*` 加载项目模块。
- `modules/{orders,profile}`：可选示例，使用 --no-examples 时省略。
- `vendor/ains/`：版本化本地运行包（平台编译公共入口、类型、协议与生成工具）。
- `scripts/`、`tests/`：本地开发与验收入口。
- `.ains/`、`dist/`：自动生成的持续派生与构建输出，可清理重建。
