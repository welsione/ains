# AINS 快速开发交接

## 给接手模型的指令

继续当前工作树。在根目录读 README、工程架构、本文件与 git status，包含未跟踪文件。保留现有代码、测试、检查点和用户数据，禁止重置、清工作区、提交或推送。先以实际代码和测试核对进度，从未完成项连续执行。暂不开始 V1.2 功能任务。

目标是在仓库和独立生成应用中用一条命令创建有真实页面、API 和持久化的业务模块。单一模型生成共享类型，手写入口可扩展，重复生成不得覆盖源码。先以临时夹具复现，再实现并追加验证记录。使用隔离副本、临时端口和测试数据，禁止操作旧项目数据。最终从空缓存冻结安装，执行 pnpm verify 和独立应用新增模块验收。对照 artifacts/reviews/EA-1-REVIEW.md（若存在）检查余项。

## 计划与当前进度

- [x] 保护生成目录、持久化数据、脚手架交付和测试端口。
- [x] 实现服务端贡献入口、模型驱动 CRUD、页面与模块创建器。
- [x] 打通工程和独立生成应用的模块验收、上下文与文档。
- [x] 在独立副本完成回归并列明剩余限制。

## 当前交付

使用[接手提示词](PROMPTS.md#继续快速开发体系)。操作说明见[快速开发手册](../RAPID-DEVELOPMENT.md)。本轮没有启动 V1.2 的任何开发阶段，原 EA-1 审查的新增反例以本文件为准。

| 范围 | 已落地 | 源码定位 |
|---|---|---|
| 创建项目 | 默认提供完整示例，支持 --no-examples 仅保留平台与空业务目录。新建项目使用当前平台重建的运行包，示例文件按清单交付 | foundation/development/scaffold/src、templates/application |
| 创建模块 | create:module 写入模块源码、Schema、API 声明、测试与说明并启用。context 整理本模块资源，verify:module 做项目类型检查与模块测试 | foundation/development/generators/module-cli.mjs |
| 标准模块 | 扁平字段、表单、列表、增删改查、分页、搜索、租户与应用隔离、版本冲突保护 | foundation/runtime/server/records.ts、foundation/runtime/web/RecordsPage.tsx |
| 宿主装配 | 用户模块的 registerServer 和 createWorker 从注册表收集。profile 与 orders 不再由宿主点名。Worker 共享契约校验，不再特许导入治理后端 | apps/server/src/app.ts、apps/worker/src/main.ts |
| 工程保护 | 固定生成路径，统一回滚生成目录与清单。拒绝非法样例。编译产物要求外置数据。旧 Worker 目录有冲突时提示。E2E 依赖本轮子进程绑定端口后发送的就绪消息 | foundation/development/generators、tests/integration/rapid-*.test.ts、tests/e2e |

## 实测证据

macOS，Node 26.11.1，pnpm 10.30.3，SQLite 和本地 Chromium。工作树中有此前形成的未跟踪目录，交接应使用同一个工作树。仓库外副本从零执行 `pnpm install --frozen-lockfile` 和 `pnpm verify` 返回 0，主测试 63/63，脚手架测试 9/9，均无跳过。S01、API + Worker、独立编译产物、分离部署、浏览器和两种应用创建方式通过。没有执行远端 Linux CI。

- 独立应用中创建 customer，添加 city 可选字段，二次创建被拒，重新生成后手写标记仍在，类型含 city。浏览器完成新增、刷新、修改、搜索与删除，输出 CUSTOMER_UI_PASS。
- 单独验证未添加业务的 --no-examples 项目可通过 pnpm verify。新增 contacts 后的独立验收也已纳入脚手架烟测。临时 SQLite 关闭再打开能查到记录。
- 另在平台临时副本运行 `pnpm create:module customer --title 客户管理`、`pnpm context customer` 和 `pnpm verify:module customer`。未给当前项目额外注册客户示例。
- 本机证据在 Git 忽略的 artifacts/rapid-development/，包括 verify.log、scaffold-verify.json、customer.png 和 mobile.png。截图使用合成数据，移动端检查为 390 像素宽。交接到另一台机器时可自行重跑。

## 下一轮开发

按下列顺序推进，先复核实际状态。每项先补自动化反例。此前评审中的 01～10 是修复线索，不代表本轮已将所有风险关闭。

1. **开发监听和启停**。当前已重读配置并更新注册表，API 和 Worker 仍需重启。验证正在运行的开发进程自动接入新增字段、模块和 Worker，非法变更恢复后只保留一组进程。已有工程只停用示例而保留源码时，检查四个 tsconfig 对停用模块的引用。保证选中模块类型检查完整，原示例测试不降级。
2. **工程边界与恢复**。补全真实路由与清单双向一致性、跨端别名、页面权限按模块贡献、并发与强制终止后恢复、历史对象目录和回执联动验证。写入锁为 .ains/generation.lock，崩溃后可能留下备份。不得自动删除无法判断归属的锁和备份。V1.2 原测试保护边界另行复核，本轮未改其工具。
3. **丰富快速开发模型**。先设计字段兼容和存量迁移检查，再加日期、布尔、长文本、格式化校验、列表字段选择及筛选。校验规则、类型和页面共享同一份权威 Schema。首版使用共享 SQLite JSON 记录表，复杂关联、业务专表与自动迁移仍需设计。
4. **AI 可用性和独立验收**。让 context 返回字段、消费者和可扩展接口，支持只定位相关测试。增加第二个不同业务样例，度量从创建到首次通过所需步骤。验证自定义校验、非法模型、跨租户访问和重复生成。不得把示例请求头作为生产认证。

完成后同时更新使用手册、根 README、模板 README 和本记录，说明本地与 CI 的实际覆盖情况。
