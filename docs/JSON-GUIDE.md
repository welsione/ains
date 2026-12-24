# Demo JSON 注释导读（V1.1）

> 字段导读（迁移自 V1.1 模板）：示例文件已迁入 `examples/order-analysis/modules/{orders,profile}/contracts`、`modules/{governance,orchestration}/contracts` 与 `foundation/runtime/contracts`；契约修改后运行 `pnpm generate:contracts`。

> 标准 JSON（RFC 8259）**不支持注释**；运行中的 `.json` 必须保持严格 JSON。下面的 `jsonc` 片段仅用于阅读，展示字段含义和用法；实际文件没有 `//` 注释，字段说明通过 `title`、`description` 或本文档提供。

## 1. 页面 JSON：`contracts/pages/processes.page.v2.json` 与 `profile.page.v1.json`

服务端按 `pageId` 查找最高版本文件并验证；主界面按人的任务组织，机器值只出现在折叠的“技术详情”中。

```jsonc
{
  "pageId": "processes",
  "schemaVersion": 2,
  "schema": {
    "type": "page",
    "title": "订单分析",
    "subTitle": "提交订单和来源页面，系统会完成抓取、分析与归档。",
    "body": [
      {
        "type": "process-state-summary",   // 不是 Amis 内置，由 registerRenderer 注册
        "id": "process-summary"            // 只显示“共 N 个分析任务，其中…”的人话概览
      },
      {
        "type": "panel",
        "title": "新建分析",
        "body": {
          "type": "form",
          "id": "start-form",
          "wrapWithPanel": false,
          "mode": "horizontal",
          "labelWidth": 82,
          "reload": "process-list",
          "api": {
            "method": "post",
            "url": "/api/processes",
            "data": {
              "workflowId": "scrape-analyze-persist",
              "version": 2,
              // businessKey 不显示给用户：AmisPage 宿主为每次成功提交生成并轮换，
              // 失败重试/双击沿用同一键；不需要在页面 JSON 中手填。
              "input": {
                "orderId": "${orderId}",     // 只允许简单字段引用
                "sourceUrl": "${sourceUrl}"
              }
            }
          },
          "body": [
            { "type": "input-text", "name": "orderId", "label": "订单号", "required": true, "value": "ORD-1001" },
            { "type": "input-url", "name": "sourceUrl", "label": "来源地址", "required": true, "value": "https://example.com/orders/1001" },
            { "type": "submit", "label": "开始分析", "level": "primary" }
          ]
        }
      },
      {
        "type": "panel",
        "title": "最近分析",
        "body": {
          "type": "crud",
          "id": "process-list",
          "api": "/api/processes",
          "perPage": 20,
          "interval": 1500,
          "headerToolbar": [
            { "type": "button", "label": "查看任务详情", "level": "link", "actionType": "link", "link": "#detail" }
          ],
          "columns": [
            { "name": "orderId", "label": "订单号", "type": "text" },
            { "name": "sourceHost", "label": "来源", "type": "text" },
            { "name": "state", "label": "状态", "type": "mapping" }, // 映射为“分析中/已完成/需要处理/已取消”
            { "name": "updatedLabel", "label": "更新时间", "type": "text" }
          ]
        }
      }
    ]
  }
}
```

`profile.page.v1.json` 页面只包含一个 `profile-event-panel` 自定义组件（`title: "客户资料"`），负责同步保存联系方式、搜索目录同步失败重试与订单地址快照；同样不显示事件 ID、版本或原始状态码。

- `${orderId}` / `${sourceUrl}` 是 **Amis 受限字段值引用**，不是 JavaScript；平台页面校验只接受简单字段路径，拒绝任意表达式、`script` 字段、`<script>` 内容和未登记组件/数据源。
- 模板覆盖不了的交互写成 React 组件：内嵌到 JSON 页面用 `registerRenderer`（`extensions/amis/`：`process-state-summary`、`profile-event-panel`），整页交互用扩展注册表（`extensions/ProcessTimeline.tsx`、`CatalogPage.tsx`）。扩展 host API 按 manifest 权限限制请求。
- 主视图不显示内部业务键、流程 ID、Hash、版本号或英文状态码；需要时在“任务详情 → 技术详情”展开查看。

## 2. 能力契约：`contracts/capabilities/agent.analyze.v1.json`

每个公开能力是一个独立契约源文件，声明输入输出、错误、副作用、权限、资源、执行版本和示例。`CapabilityRegistry` 加载时校验元数据 Schema 和示例；`scripts/generate-contracts.mjs` 从 `inputSchema/outputSchema` 生成 TypeScript 类型。

```jsonc
{
  "key": "agent.analyze",          // 能力标识；流程里引用为 agent.analyze@1
  "version": 1,                    // 契约版本，与流程版本独立
  "title": "分析内容并评分",
  "description": "读取内容引用对应的文本，生成摘要与 0 到 100 的整数评分。能力不读取订单号或来源网址。",
  "owner": "agent-service",
  "status": "ACTIVE",
  "permissions": ["content:read", "analysis:write"],
  "effects": {
    "kind": "EXTERNAL_WRITE",      // READ_ONLY | LOCAL_WRITE | EXTERNAL_WRITE
    "idempotency": "同一 operationId 重放覆盖自己的分析产物；模型调用计费独立记录"
  },
  "resources": { "modelTokens": 120 }, // 调用前预留额度，成功后按保留上报的实际用量结算
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "required": ["contentRef"],
    "properties": {
      "contentRef": { "type": "string", "minLength": 1, "description": "待分析内容引用" }
    }
  },
  "outputSchema": {
    "type": "object",
    "additionalProperties": false,
    "required": ["analysisRef", "summary", "score"],
    "properties": {
      "analysisRef": { "type": "string", "minLength": 1 },
      "summary": { "type": "string", "minLength": 1 },
      "score": { "type": "integer", "minimum": 0, "maximum": 100 }
    }
  },
  "errors": [
    {
      "code": "ANALYSIS_TEMPORARY",
      "message": "分析模型暂时不可用",
      "retryable": true,
      "description": "限流或暂时性模型故障，可重试"
    },
    {
      "code": "ANALYSIS_REJECTED",
      "message": "内容被分析策略拒绝",
      "retryable": false,
      "description": "业务拒绝或安全策略拒绝，不自动重试"
    }
  ],
  "examples": {
    "input": { "contentRef": "object://demo-content/p/op/content.html" },
    "output": {
      "analysisRef": "object://demo-analysis/p/op/analysis.json",
      "summary": "已完成内容分析",
      "score": 86
    },
    "failure": { "code": "ANALYSIS_TEMPORARY", "message": "分析模型暂时不可用", "retryable": true }
  },
  "runtime": {
    "implementationVersion": "analyzer-1.0.0",
    "configVersion": "score-rules-v1",
    "modelVersion": "deterministic-demo-v1",
    "promptVersion": "summary-prompt-v1"
  }
}
```

> 注：当前输出 Schema 保持封闭（`additionalProperties: false`），执行版本由任务回报的 `execution` 字段与平台快照记录，不混入业务 DTO。未来若要增加可选字段，必须验证旧版封闭 Schema，见 [兼容性检查](DESIGN-V1.md#兼容性检查)。

## 3. 流程定义：`contracts/workflows/scrape-analyze-persist.v2.json`

流程只声明能力选择、字段来源、超时/重试与下一步；不写脚本、计算表达式或业务规则。

```jsonc
{
  "id": "scrape-analyze-persist",
  "version": 2,                       // 启动时固定定义快照与能力契约摘要
  "title": "抓取 → Agent 分析 → 业务落库（能力绑定版）",
  "inputSchema": "workflow-input@1",  // workflow-input.schema.json 通过 x-contract-id 提供的版本别名
  "steps": [
    {
      "id": "fetch",
      "use": "crawler.fetch@1",       // 解析为固定能力契约与 implementation/config 版本
      "input": { "sourceUrl": "$input.sourceUrl" }, // A 只拿到 sourceUrl，不需要 orderId
      "timeoutMs": 5000,
      "retry": { "maxAttempts": 2, "backoffMs": 100 }, // maxAttempts 含首次；指数退避
      "next": "analyze"
    },
    {
      "id": "analyze",
      "use": "agent.analyze@1",
      "input": { "contentRef": "$fetch.contentRef" }, // B 只拿到内容引用，不需要订单或网址
      "timeoutMs": 5000,
      "retry": { "maxAttempts": 2, "backoffMs": 100 },
      "next": "save"
    },
    {
      "id": "save",
      "use": "business.persist@1",
      "input": {
        "orderId": "$input.orderId",           // 直接绑定原始流程输入，不由 B 转交
        "analysisRef": "$analyze.analysisRef",
        "summary": "$analyze.summary",
        "score": "$analyze.score"
      },
      "timeoutMs": 5000,
      "retry": { "maxAttempts": 2, "backoffMs": 100 }, // 具备 operationId 回执复用后才允许重试
      "next": null
    }
  ]
}
```

### 发布前校验（`server/src/capabilities.ts`）

- 每个 `use` 引用的能力必须已注册；步骤 id 唯一、从入口可达、只有一个终止步骤；v2 当前是线性链。
- 每个能力的 `required` 输入必须有显式绑定；目标字段必须在能力 `inputSchema` 中声明。
- `$input.field` / `$step.field` 的来源字段必须存在于流程输入或之前步骤的输出 Schema。
- 可判定的类型、枚举、数值上下界、字符串长度/格式/pattern 必须兼容；可选来源不能填必填输入。
- 违反时注册失败并返回 `WORKFLOW_DEFINITION_INVALID`，`details.issues[].path` 精确到 `save.input.orderId` 等位置。
- 发布时保存定义摘要与每个能力契约摘要；启动时绑定快照，运行中发布新版本不会改变在途实例。

## 4. 任务回报与执行上下文

`POST /api/tasks/:taskId/report` 的回报体由 `task-report.schema.json` 约束：

```jsonc
{
  "attempt": 1,                       // 必须匹配平台租约的当时 attempt；过期回报 409
  "status": "SUCCEEDED",              // SUCCEEDED | FAILED
  "output": { "contentRef": "object://demo-content/p/op/content.html" },
  "execution": {                      // Worker 实际执行版本；平台按尝试保存
    "implementationVersion": "crawler-1.0.0",
    "configVersion": "fetch-demo-v1"
  },
  "usage": { "modelTokens": 80 }      // 可选；与调用前预留额度结算
}
```

- Worker 领取的任务里只包含最小业务 `input`；`tenantId/appId/processId/stepId/taskId/attempt/operationId/traceId` 是平台随调用附带的执行上下文，不需要塞进业务 DTO。
- 失败时返回 `error`（`code/message/retryable`），v2 必须匹配能力契约 `errors` 中声明的 `code` 与 `retryable`；否则记为 `CONTRACT_VIOLATION` 且不自动重试。
- 同一 `operationId` 重试时，C 的业务记录库返回原 `recordId/persistedAt`；新的主动分析使用新 `businessKey`、新 processId 和新 `operationId`，产生新记录。

## 5. 为什么不在 JSON 里直接写注释

| 方式 | 能否解析 | 说明 |
|---|---|---|
| `//`、`/* */`、尾逗号 | ❌ | 标准 JSON / Ajv / Amis 都不接受 |
| `title` / `description` | ✅ | 合法 JSON，适合页面与能力字段说明 |
| 配套 `.md` 注释导读（本文） | ✅ | 适合开发者阅读，不污染运行时契约 |
| `pnpm catalog [query]` | ✅ | 从源码实时生成能力、字段绑定与消费者索引 |

结论：**运行中的 JSON 保持严格 JSON；说明放在字段描述、本文档或自动生成的目录中。**
