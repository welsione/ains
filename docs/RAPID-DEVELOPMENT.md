# AINS 快速开发手册

平台的开发范围和验收条件见 [RD2 开发方案](ai/RD2.md)。

## 从一个空业务目录开始

根目录先执行 `pnpm install --frozen-lockfile`。需要 Node.js 24 或更高版本，pnpm 10.30.3。把生成项目放在工作区外。

```bash
pnpm create:app ../customer-app --title 客户工作台 --no-examples
cd ../customer-app
pnpm create:module customer --title 客户管理
pnpm context customer
pnpm verify:module customer
pnpm dev
```

打开 Vite 输出的本地地址。默认端口为 5173，API 为 8787。新增一条记录，刷新后再编辑和删除。普通数据维护可以直接使用同步 API。未提供 Worker 入口时，无需启动处理器。

- 默认创建方式附带 orders 和 profile。加 `--no-examples` 后只启用治理和编排，业务目录初始只有 .gitkeep，验收用例相应改为通用平台检查。
- 加 `--no-install` 可先检查文件。在生成项目中执行 `pnpm install --frozen-lockfile` 后再创建模块。
- 默认脚手架在创建前从当前平台源码构建运行包。交付到 `vendor/ains` 后，应用独立运行。已有应用不会自动更新这份快照。
- `pnpm verify:module customer` 重新生成契约、比较派生文件、运行项目级类型检查并单独执行模块测试。只想运行测试可使用 `pnpm test:module customer`。检查手改生成物应先单独执行只读的 `pnpm check:contracts`。
- 在生成的应用中运行 `pnpm verify` 完成真实页面验收。需要 Chrome 或 Chromium，可通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指定路径。只重跑浏览器用 `pnpm test:ui`。

## 怎么判断页面真的可用

`pnpm context customer` 只读列出模块信息。`standardRecord` 包含字段及约束、表单和列表来源、生效的页面资源版本、API、手写入口、测试与重启要求。先看 `source` 确认要改的文件。标题冲突时查看 `titleConflicts` 的两个路径和建议。普通自定义模块只列出已知资源。

| 现象 | 检查方法和处理 |
|---|---|
| 前端入口导出拼错 | `pnpm verify:module customer` 会在 Web 注册表检查类型。修复对应模块的 `frontend/public.ts`，导出 `contribution` |
| 应用能编译，页面却不见了或漏了字段 | `pnpm test:ui` 从启用模块的模型推断预期，逐个打开页面，检查字段、新增、刷新、编辑、搜索和删除，并按记录 ID 读回 API。核对 `RECORD_UI_PASS` 中的模块 |
| 页面标题不生效 | 改模型 `x-ains.title`。旧标准页中的 `schema.title` 和它相同时仍兼容。如冲突，删除旧页面上的重复标题。自定义页面可以有自己的标题 |
| 浏览器样例不满足业务规则 | 在模块的 `tests/ui-fixtures.json` 指定输入。不同阶段可分别写 `create` 和 `update`，其余字段由测试生成 |

例如，客户名称限制为中文时，可以在 `modules/customer/tests/ui-fixtures.json` 中写入以下样例。

```json
{ "create": { "name": "青山商行" }, "update": { "name": "远山商行", "city": "苏州" } }
```

上例假定已增加下文的城市字段。标准页面测试先省略可选字段，再在编辑时填写。请用应用的测试命令启动临时服务。通用写入检查需要本轮子进程提供的回环地址和空记录集合，检测到预存数据时会停止。没有启用标准模型时只保留原有应用检查。

## 模块维护范围

| 位置 | 修改时机 |
|---|---|
| `modules/customer/module.json` | 修改入口和逻辑依赖 |
| `contracts/schemas/customer-input.v1.schema.json` | 修改字段、必填项、标题、枚举和校验 |
| `contracts/api.json` | 修改公开路由时同步维护 |
| `backend/public.ts` | 声明 registerServer，接入业务校验或自定义路由 |
| `frontend/public.ts` | 声明 contribution，替换或扩展标准页面 |
| `tests/records.test.ts` | 修改样例、业务断言及隔离用例 |
| `ains.config.json` | 选择启用模块，创建命令自动加入新 ID |
| `.ains/generated` | 自动维护，禁止手改 |

创建命令只在新模块写入一次可编辑的源码与测试。后续表格、表单和通用存取由组件读取模型实现，生成器负责类型、清单及静态注册代码。不会为每个模块复制一套 CRUD 实现。模块 ID 必须以小写字母开头，可包含小写字母、数字和分隔词的短横线，最长 48 个字符。

## 用模型增加一个字段

在现有 Schema 的 properties 对象内增加 city，保留其余字段。下面展示修改后的完整 properties 值。

```json
{
  "name": { "title": "名称", "type": "string", "minLength": 1, "maxLength": 100, "pattern": "\\S" },
  "status": { "title": "状态", "type": "string", "enum": ["启用", "停用"] },
  "notes": { "title": "备注", "type": "string", "maxLength": 300 },
  "city": { "title": "城市", "type": "string", "maxLength": 64 }
}
```

运行 `pnpm generate:contracts`。生成的 CustomerInputV1 增加可选字段，标准页面增加表格列和表单项。服务端通过同一份 JSON Schema 校验输入。开发监听会更新生成文件，已启动的 API 进程需要重启以重新加载模型和注册表。

首版支持扁平字符串、字符串枚举、整数和数字。请保持模型 title 为稳定的 TypeScript 类型名，页面标题使用 x-ains.title。新增必填项时修改测试中的 values 和历史数据。修改已有字段的类型、删除字段或更改模块 ID 前，需要单独设计迁移，生成器不会迁移历史记录。

## 接口与并发

以 `/api/records/customer` 为前缀。成功值位于响应的 data。记录包含 id、revision、values。

| 方法和路径 | 请求或结果 |
|---|---|
| GET 根路径 | q 搜索字段值，page 从 1 开始，按新增倒序，每页 20 条。返回 total 与 items |
| GET /:id | 查看单条记录 |
| POST 根路径 | 直接提交模型字段，成功返回 201 |
| POST /:id/update | 提交 revision 和完整的 values，成功后版本增加 1 |
| POST /:id/delete | 提交 revision，成功后物理删除 |

无效字段返回 422，旧版本写入返回 409，记录不存在或位于其他租户、应用时返回 404。列表搜索使用 SQLite 的 lower 和 instr，适用于小规模基础资料。记录保存在共享的 ains_records 表，使用模块 ID、租户 ID、应用 ID 限定范围。演示环境的租户与应用来自请求头，生产环境必须接入可信身份、权限检查和审计。

复杂唯一性约束、多表关联、跨记录事务及外部副作用请自定义后端和测试。标准记录模块当前没有自动建业务专表、自动数据迁移、导入导出、软删除或权限生成能力。

### 保存前业务校验

在 `backend/public.ts` 里给 `recordRoutes` 传第二个参数。同步函数可以直接抛出业务错误。异步函数应返回代表全部校验工作的 Promise，等待的子操作也要写 `await`。下面以独立应用为例，保留文件中原有的 import，补充错误函数的导入并替换 `registerServer` 声明。

```ts
import { badRequest } from '../../../vendor/ains/foundation/runtime/core/errors.js';

export const registerServer = recordRoutes<CustomerInputV1>('customer-input.v1', values => {
  if (values.name.trim() === '待定') {
    throw badRequest('NAME_REQUIRED', '请填写客户的正式名称');
  }
});
```

新增和修改会先校验 Schema，再等待业务校验，最后才执行写入。抛错或 Promise 被拒绝时，新增不落库，修改不改变记录和版本。删除不调用该函数。等待期间其他请求可以修改记录，提交时仍须匹配版本。校验函数只检查输入，避免发送通知或产生其他不可回滚的副作用。对跨记录唯一性要求仍需数据库约束。

## 数据位置与部署

源码启动继续使用工程根的 data 目录。复用历史 Demo 时要确认原平台库、Worker 回执库和 object-store 目录。使用 DEMO_DB 指定平台库，DEMO_DATA_DIR 指定 object-store 所在的父目录，DEMO_WORKER_DB 默认使用其下的 worker/worker.sqlite。所有相对路径都应从项目根启动时解释。

平台编译产物需独立安装声明的运行依赖。API 和 Worker 的启动入口要求显式提供部署目录之外的持久化绝对路径。例如分别在已安装依赖的 API 和 Worker 目录设置同一份环境。

```bash
export DEMO_DATA_DIR="$HOME/ains-data/customer-app"
export DEMO_DB="$DEMO_DATA_DIR/demo.sqlite"
export DEMO_WORKER_DB="$DEMO_DATA_DIR/worker/worker.sqlite"
node main.js
```

若旧编译产物已包含 app/data，先停机并备份，确认迁移完成后再清理旧产物。请勿直接覆盖旧目录。生成应用的 build:web 构建浏览器资源，生成应用本身使用源码启动方式。

## 给 AI 的单模块任务示例

> 先运行 pnpm context customer。只修改 customer 模块，给客户增加可选城市字段，最多 64 个字符。先补充超长、空值、查询与隔离测试，使用实际 API 和临时库。编辑权威 Schema，运行 pnpm generate:contracts 和 pnpm verify:module customer。不要编辑 .ains、vendor、其他模块或已有用户数据。汇报实测结果及迁移影响。
