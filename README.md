![AINS · AI Native Scaffold](docs/artifacts/ains.svg)

<h1 align="center">AINS · 面向 AI 协作的全栈应用脚手架</h1>

<p align="center">
  用一份 JSON Schema 驱动表单、列表和 API 校验，用版本化工作流串起后台任务。
</p>

<p align="center">
  <a href="https://github.com/welsione/ains/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/welsione/ains/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/Node.js-24%2B-237754">
  <img alt="pnpm 10.30.3" src="https://img.shields.io/badge/pnpm-10.30.3-b45e08">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178c6">
</p>

<p align="center">
  <a href="#运行示例">运行示例</a> ·
  <a href="#创建独立应用">创建独立应用</a> ·
  <a href="#让-ai-修改一个字段">AI 协作</a> ·
  <a href="#本地控制台">本地控制台</a> ·
  <a href="#开发文档">开发文档</a>
</p>

AINS 适合开发内部工具、业务后台和多步骤数据处理应用。每个业务模块把契约、前后端代码和测试放在一起。你可以让 AI 先读取一个模块的上下文，再用一条命令验证改动。

| 你要做的事 | 从哪里开始 |
| --- | --- |
| 做一个能搜索、编辑的客户列表 | [生成客户管理模块](#创建独立应用)，用同步 API 读写记录 |
| 抓取内容、分析并保存结果 | [运行订单分析](#运行示例)，观察 Worker 如何执行、重试和回报结果 |
| 查清某一步为什么没完成 | [打开只读控制台](#本地控制台)，查看服务心跳、任务尝试和事件 |

## 运行示例

准备 **Node.js 24 或更高版本**、**pnpm 10.30.3** 和 Bash。示例在本机模拟网页抓取和模型分析，无需 API Key 或外部数据库。

```bash
git clone https://github.com/welsione/ains.git
cd ains
pnpm install --frozen-lockfile
pnpm demo
```

打开 [本地应用](http://127.0.0.1:8787/)，在「订单分析」保留默认值，点击「开始分析」。进入「任务详情」，可以看到摘要、评分和三个步骤的执行记录。展开「技术详情」可核对每一步的输入和回执。

![订单分析的任务详情，展示抓取、分析和保存三个已完成的步骤](docs/artifacts/ui-extension-timeline.png)

**试一次自动重试。** 换一个订单号，把来源地址改成 `https://example.com/retry/1002`。第一次抓取会模拟临时故障，第二次成功。再用 `https://example.com/agent-fail/1003` 提交新订单，观察流程在分析环节停止。

<details>
<summary>从页面追到代码，看看每一步收到了什么</summary>

[订单页面](examples/order-analysis/modules/orders/frontend/pages/processes.page.v2.json) 提交订单号和来源地址。[工作流定义](examples/order-analysis/modules/orders/contracts/workflows/scrape-analyze-persist.v2.json) 固定每一步的能力版本、输入、超时和重试次数。[Worker](examples/order-analysis/modules/orders/workers/handlers.ts) 只接收当前步骤需要的字段。

| 步骤 | 能力版本 | 输入 |
| --- | --- | --- |
| 抓取内容 | `crawler.fetch@1` | 页面提交的 `sourceUrl` |
| 分析内容 | `agent.analyze@1` | 上一步返回的 `contentRef` |
| 保存结果 | `business.persist@1` | 原始 `orderId` 和分析返回的 `analysisRef`、`summary`、`score` |

在仓库根目录运行 `pnpm catalog contentRef`，可以查到谁产生这个字段、谁使用它。也可以在页面的「开发工具」中查询。

</details>

## 创建独立应用

在已安装依赖的 AINS 仓库根目录运行以下命令。若示例仍在运行，先按 `Ctrl+C` 释放端口。

```bash
pnpm create:app ../customer-app --title 客户工作台 --no-examples
cd ../customer-app
pnpm create:module customer --title 客户管理
pnpm verify:module customer
pnpm dev
```

打开终端显示的 Vite 地址（默认 [127.0.0.1:5173](http://127.0.0.1:5173/)），在「客户管理」新增一条记录，刷新后试试搜索和编辑。

![生成的客户管理模块，包含查询、新增、编辑、删除和分页操作](docs/artifacts/customer-module.png)

新应用有自己的源码、锁文件、CI 和 `vendor/ains` 运行包，可以单独建仓。去掉 `--no-examples` 会同时带上订单和客户资料示例。平台仓库的后续更新不会自动改写已生成的应用。

## 让 AI 修改一个字段

在刚创建的 `customer-app` 中，把下面的任务交给编码助手，或按同样步骤手动完成。

> 先运行 `pnpm context customer`，只修改 `modules/customer`。给客户增加可选的「城市」字段，最多 64 个字符。补上省略字段、64 字符和超长输入的 API 测试。运行 `pnpm generate:contracts` 和 `pnpm verify:module customer`，汇报测试结果。不要改动 `.ains/`、`vendor/` 或已有用户数据。

核心改动是在 `modules/customer/contracts/schemas/customer-input.v1.schema.json` 的 `properties` 中合并一个属性，保留原有字段。

```json
{
  "city": { "type": "string", "title": "城市", "maxLength": 64 }
}
```

重新生成契约并重启开发服务后，表单和列表会显示「城市」，API 会拒绝超过 64 个字符的输入。新增必填项或改变字段类型时，需要另行处理历史数据。详见[快速开发手册](docs/RAPID-DEVELOPMENT.md)。

## 本地控制台

控制台默认关闭。停止当前服务后，用下面的命令同时启动 Web、API、Worker 和只读控制台。

```bash
AINS_CONSOLE_ENABLED=true pnpm dev
```

打开 [AINS Console](http://127.0.0.1:9090/_ains/)，从终端提示的临时文件读取登录令牌。在「总览」查看服务和 Worker 心跳，在「任务与执行」选择流程实例，核对步骤、尝试次数和事件。

![AINS Console 总览，展示已装配模块、在线服务、Worker 和最近执行的流程](docs/artifacts/console-overview.png)

控制台仅监听本机地址，请勿直接暴露到公网。当前交付范围见[控制台实施记录](docs/ai/CONSOLE.md)。

## 开发与验证

以下命令在 AINS 仓库根目录运行。全量验证需要 Chrome 或 Chromium，CI 使用 `pnpm exec playwright-core install --with-deps chromium` 安装浏览器。

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 启动 Web、API、Worker，监听契约与模块清单变化 |
| `pnpm generate:contracts` | 生成类型、模块清单和各端注册表 |
| `pnpm check:contracts` | 只读检查生成物是否缺失、过期或被手改 |
| `pnpm verify:core` | 检查契约和类型，运行测试、Web 构建与端到端验证 |
| `pnpm build` | 构建 Web、API、Worker 和供独立应用使用的本地运行包 |
| `pnpm verify` | 完整运行 [CI 验证](.github/workflows/ci.yml)，覆盖独立产物、浏览器和新生成的应用 |

**数据与部署。** 示例使用本地 SQLite 和文件存储。复用旧数据前，请先备份平台库、Worker 回执库和对象目录，并核对 `DEMO_DB`、`DEMO_WORKER_DB`、`DEMO_DATA_DIR`。编译版 API 和 Worker 要求将数据保存在部署目录之外。生产使用还需接入可信身份、权限和审计。

## 开发文档

| 关注点 | 文档 | 源码入口 |
| --- | --- | --- |
| 创建项目与业务模块 | [脚手架手册](docs/SCAFFOLD.md) · [快速开发](docs/RAPID-DEVELOPMENT.md) | [应用模板](templates/application/) · [生成器](foundation/development/generators/) |
| 页面、字段与工作流 | [JSON 指南](docs/JSON-GUIDE.md) · [契约规范](docs/CODE-universal.md) | [订单分析与客户资料](examples/order-analysis/modules/) |
| 模块边界与运行时 | [工程架构](docs/ENGINEERING-ARCHITECTURE.md) · [服务与能力设计](docs/SERVICE-CAPABILITY-DESIGN.md) | [宿主](apps/) · [公共运行时](foundation/runtime/) · [治理与编排](modules/) |
| 控制台与界面设计 | [控制台设计](docs/CONSOLE-DESIGN.md) · [UI/UX 规范](docs/design/) | [控制台](foundation/console/) |
| 参与开发 | [AI 协作指南](docs/ai/README.md) · [平台蓝图](docs/PLATFORM-BLUEPRINT.md) | [测试](tests/) · [开发工具](tools/flash/) |
