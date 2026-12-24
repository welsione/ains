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
  <a href="#创建独立应用">创建独立应用</a> ·
  <a href="#让-ai-修改一个字段">AI 协作</a> ·
  <a href="#本地控制台">本地控制台</a> ·
  <a href="#服务与工作流">服务与工作流</a> ·
  <a href="#开发文档">开发文档</a>
</p>

AINS 适合开发内部工具、业务后台和多步骤数据处理应用。每个业务模块把契约、前后端代码和测试放在一起。你可以让 AI 先读取一个模块的上下文，再用一条命令验证改动。

## 创建独立应用

从一个客户工作台开始。你将得到一个带查询、新增、编辑和删除功能的页面、一组 API，以及验证数据隔离和并发写入的测试。整个过程在本机完成，无需模型密钥或外部数据库。

准备 **Node.js 24 或更高版本**、**pnpm 10.30.3** 和 Git。

```bash
git clone https://github.com/welsione/ains.git
cd ains
pnpm install --frozen-lockfile
pnpm create:app ../customer-app --title 客户工作台 --no-examples
cd ../customer-app
pnpm create:module customer --title 客户管理
pnpm verify:module customer
pnpm dev
```

打开终端显示的 Vite 地址（默认 [127.0.0.1:5173](http://127.0.0.1:5173/)），在「客户管理」新增一条记录，刷新后试试搜索和编辑。

![生成的客户管理模块，包含查询、新增、编辑、删除和分页操作](docs/artifacts/customer-module.png)

新应用有自己的源码、锁文件、CI 和 `vendor/ains` 运行包，可以单独建仓。公开仓库不包含本地订单示例，`--no-examples` 确保在任何环境中都从空白业务目录开始。平台仓库的后续更新不会自动改写已生成的应用。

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

在 `customer-app` 中按 `Ctrl+C` 停止开发服务，再用下面的命令启用本机只读控制台。控制台默认关闭。

```bash
AINS_CONSOLE_ENABLED=true pnpm dev
```

打开 [AINS Console](http://127.0.0.1:9090/_ains/)，从终端提示的临时文件读取登录令牌。进入「模块」找到 `customer`，核对路由和模型字段。客户管理使用同步 API，保存记录不会产生工作流任务。下图来自装载了订单示例的本地环境，因此能看到服务和执行记录。

![AINS Console 总览，展示已装配模块、在线服务、Worker 和最近执行的流程](docs/artifacts/console-overview.png)

控制台仅监听本机地址，请勿直接暴露到公网。需要受控管理时可设置 `AINS_CONSOLE_MODE=management` 并提供 `AINS_CONSOLE_IDENTITIES_FILE` 指向本机身份文件；没有合法身份文件和命令服务时管理模式会启动失败，原查看令牌仍保持只读。部署/观测适配器由宿主注入，开发命令默认关闭且生产禁止源码写入。当前交付范围与配置见[控制台实施记录](docs/ai/CONSOLE.md)。

## 服务与工作流

普通资料维护可以直接使用同步 API。需要分步执行、失败重试或追踪处理记录时，可以把工作拆成带版本的能力，由 Worker 分别执行。

以订单分析为例，抓取步骤接收来源地址，分析步骤接收内容引用，最后一步把分析结果和订单号一起保存。流程固定每一步使用的能力版本。某次分析失败时，可以在控制台的「任务与执行」中查看尝试次数和事件。

| 要回答的问题 | 负责的模块 |
| --- | --- |
| 哪个服务提供这个能力版本？有哪些实例在线？ | [服务治理](modules/governance/) 维护能力目录、服务视图和任务统计 |
| 哪个实例可以接单？超时后怎么办？ | [流程编排](modules/orchestration/) 处理会话、租约、调度、重试和取消 |
| 任务如何执行并回传结果？ | [Worker 运行时](foundation/runtime/worker/) 处理心跳、任务领取和回报 |

实现细节与测试范围见 [V1.2 验证记录](docs/ai/V1.2-RESULTS.md)。示例中的抓取和分析为本地模拟。

## 开发与验证

在生成的 `customer-app` 中运行 `pnpm verify`，可检查类型、API 和浏览器交互。浏览器测试需要 Chrome 或 Chromium，可用 `pnpm exec playwright-core install chromium` 安装。

以下命令在 **AINS 仓库根目录** 运行。

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 启动 Web、API、Worker，监听契约与模块清单变化 |
| `pnpm generate:contracts` | 生成类型、模块清单和各端注册表 |
| `pnpm check:contracts` | 只读检查生成物是否缺失、过期或被手改 |
| `pnpm build` | 构建 Web、API、Worker 和供独立应用使用的本地运行包 |
| `pnpm verify:public` | 复现[公开仓库 CI](.github/workflows/ci.yml)，检查平台类型、构建产物、新应用、API、浏览器和控制台，需要 Bash |
| `pnpm verify` | 完整回归，额外依赖本地 `examples/order-analysis` 下的订单与资料示例 |

**数据与部署。** 示例使用本地 SQLite 和文件存储。复用旧数据前，请先备份平台库、Worker 回执库和对象目录，并核对 `DEMO_DB`、`DEMO_WORKER_DB`、`DEMO_DATA_DIR`。编译版 API 和 Worker 要求将数据保存在部署目录之外。生产使用还需接入可信身份、权限和审计。

## 开发文档

| 关注点 | 文档 | 源码入口 |
| --- | --- | --- |
| 创建项目与业务模块 | [脚手架手册](docs/SCAFFOLD.md) · [快速开发](docs/RAPID-DEVELOPMENT.md) | [应用模板](templates/application/) · [生成器](foundation/development/generators/) |
| 页面、字段与工作流 | [JSON 指南](docs/JSON-GUIDE.md) · [契约规范](docs/CODE-universal.md) | [契约运行时](foundation/runtime/contracts/) |
| 模块边界与运行时 | [工程架构](docs/ENGINEERING-ARCHITECTURE.md) · [服务与能力设计](docs/SERVICE-CAPABILITY-DESIGN.md) | [宿主](apps/) · [公共运行时](foundation/runtime/) · [治理与编排](modules/) |
| 控制台与界面设计 | [控制台设计](docs/CONSOLE-DESIGN.md) · [UI/UX 规范](docs/design/) | [控制台](foundation/console/) |
| 参与开发 | [AI 协作指南](docs/ai/README.md) · [平台蓝图](docs/PLATFORM-BLUEPRINT.md) | [测试](tests/) · [开发工具](tools/flash/) |
