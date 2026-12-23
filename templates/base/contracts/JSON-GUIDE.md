# Demo JSON 注释导读

> 标准 JSON（RFC 8259）**不支持注释**。`JSON.parse`、Ajv、Amis 都不会接受 `//`、`/* */` 或尾逗号。
> 所以实际参与运行的 `.json` 必须保持严格 JSON；下面的带注释版本使用 **JSONC 语法**，只用于阅读，不参与解析。
> 如果希望在 JSON 内部写说明，使用业务上的 `title` / `description` 字段（Amis 会识别并展示），不要加注释符号。

---

## 1. 页面 JSON：`contracts/pages/processes.page.v1.json`

这是平台下发给前端的页面契约。`GET /api/pages/processes` 返回外层包装，前端把 `schema` 交给 Amis 渲染。

```jsonc
{
  // ── 平台页面契约的外层包装（不是 Amis 字段） ──
  "pageId": "processes",          // 页面逻辑 ID；前端请求 /api/pages/processes
  "schemaVersion": 1,             // 页面 Schema 版本；改结构时升级
  "schema": {
    // ── Amis 页面根节点 ──
    "type": "page",               // Amis 内置页面组件
    "title": "流程工作台",
    "subTitle": "页面由 /api/pages/processes 返回的 Amis JSON 定义；状态与编排由平台唯一维护",

    // body 是页面内容数组，从上到下依次渲染
    "body": [
      {
        // 提示条组件
        "type": "alert",
        "level": "info",
        "showIcon": true,
        "body": "模板页：表单 + 列表都由 JSON 声明；中间的「实时状态汇总」是注册在 Amis 里的自定义 React 组件。扩展页（右上角标签）是整页 React 自由代码，通过扩展契约注册。"
      },
      {
        // 自定义组件：不是 Amis 内置类型！
        // 前端在 extensions/amis/register.ts 用 registerRenderer 注册了 process-state-summary；
        // 渲染时由 ProcessStateSummaryRenderer（React）读取 /api/processes 并每秒刷新。
        "type": "process-state-summary",
        "id": "process-summary",
        "title": "自定义组件 · 实时状态汇总",
        "description": "不是 Amis 内置组件：由 registerRenderer 注册的 React 渲染器实现，读取 /api/processes 契约并每秒刷新。"
      },
      {
        // 横向布局容器：把子项放在一行（这里只有一个表单项）
        "type": "flex",
        "justify": "space-between",
        "alignItems": "stretch",
        "gap": "md",
        "items": [
          {
            // wrapper 是布局包装器；style 是内联样式，让表单项占满宽度
            "type": "wrapper",
            "style": { "flex": "1 1 0", "minWidth": 0 },
            "body": {
              // 面板：带标题的卡片
              "type": "panel",
              "title": "发起流程",
              "body": {
                // ── 表单组件 ──
                "type": "form",
                "id": "start-form",       // 组件唯一标识
                "mode": "horizontal",     // 标签与输入框横向排列
                "labelWidth": 90,         // 标签宽度（px）
                "reload": "process-list", // 提交成功后刷新 id=process-list 的组件

                // 表单提交动作：Amis 按这个定义发请求
                "api": {
                  "method": "post",
                  "url": "/api/processes",

                  // data 是提交给后端的数据模板
                  // ${orderId} 等是 Amis 表达式，取当前表单字段值；
                  // 它不是 JSON 语法，而是 Amis 自己解析的字符串
                  "data": {
                    "workflowId": "scrape-analyze-persist", // 启动哪个流程
                    "businessKey": "${orderId}",             // 幂等业务键（Demo 用单号）
                    "input": {
                      "orderId": "${orderId}",               // 对应 workflow-input 契约
                      "sourceUrl": "${sourceUrl}"
                    }
                  }
                },

                // 表单字段数组
                "body": [
                  {
                    "type": "input-text",   // Amis 文本输入框
                    "name": "orderId",      // 字段名，提交时通过 ${orderId} 引用
                    "label": "业务单号",
                    "required": true,
                    "value": "ORD-1001",    // 默认值
                    "placeholder": "例如 ORD-1001、retry-1002、agent-fail-1003",
                    "description": "retry- 开头演示 A 首次失败后重试；agent-fail- 开头演示 B 不可重试失败"
                  },
                  {
                    "type": "input-url",    // URL 输入框
                    "name": "sourceUrl",
                    "label": "数据源 URL",
                    "required": true,
                    "value": "https://example.com/orders/1001",
                    "placeholder": "https://..."
                  },
                  {
                    "type": "submit",       // 提交按钮
                    "label": "启动流程",
                    "level": "primary",
                    "align": "right"
                  }
                ]
              }
            }
          }
        ]
      },
      {
        // ── 列表卡片 ──
        "type": "panel",
        "title": "流程实例",
        "body": {
          // crud 是 Amis 的增删改查/列表组件；这里只读列表
          "type": "crud",
          "id": "process-list",          // 与表单 reload 的目标对应
          "name": "process-list",
          "syncLocation": false,         // 不把分页状态同步到 URL
          "api": "/api/processes",       // GET 列表；后端返回 { status:0, data:{ items, total } }
          "perPage": 20,
          "interval": 1000,              // 每秒自动刷新列表，和自定义状态汇总保持一致
          "headerToolbar": ["reload"],   // 工具栏只保留刷新按钮
          "columns": [
            { "name": "businessKey", "label": "业务单号", "type": "text", "copyable": true },
            { "name": "workflowId", "label": "流程", "type": "text" },
            { "name": "workflowVersion", "label": "版本", "type": "text" },
            {
              "name": "state",
              "label": "状态",
              "type": "mapping",         // 把状态值映射成 HTML 标签
              "map": {
                "RUNNING": "<span class=\"label label-info\">RUNNING</span>",
                "COMPLETED": "<span class=\"label label-success\">COMPLETED</span>",
                "FAILED": "<span class=\"label label-danger\">FAILED</span>",
                "CANCELLED": "<span class=\"label label-default\">CANCELLED</span>",
                "*": "${state}"         // 未匹配时显示原始状态
              }
            },
            { "name": "currentStep", "label": "当前步骤", "type": "text", "placeholder": "-" },
            { "name": "errorCode", "label": "错误码", "type": "text", "placeholder": "-" },
            { "name": "processId", "label": "processId", "type": "text", "copyable": true },
            { "name": "updatedAt", "label": "更新时间", "type": "text" }
          ]
        }
      }
    ]
  }
}
```

### 页面 JSON 要点

- `type` 是 Amis 的组件类型；嵌套的 `body` / `items` 表达层级。
- `api` 里 `${xxx}` 是 **Amis 表达式**（运行时从表单数据取变量），不是 JavaScript，也不是 JSON 语法。
- 页面上显示什么、哪些字段必填、提交到哪个接口、列表显示哪些列，全在这份 JSON 里；交互逻辑由 Amis 渲染器统一实现。
- 如果 JSON 里想给用户看说明，用 `description`、`subTitle` 等合法字段；不要写 `//` 注释到运行的 `.json` 里。

---

## 2. 流程定义 JSON：`contracts/workflows/scrape-analyze-persist.v1.json`

这是平台流程引擎读取的编排契约，不是页面 JSON，也不面向前端渲染。

```jsonc
{
  "id": "scrape-analyze-persist",       // 流程定义 ID
  "version": 1,                         // 定义版本；流程实例启动时固定，运行中改 JSON 不影响已启动实例
  "title": "抓取 → Agent 分析 → 业务落库",
  "inputSchema": "workflow-input",      // 启动输入要匹配 contracts/schemas/workflow-input.schema.json

  // 步骤数组：当前引擎按 next 线性推进；每条步骤对应平台派发的一类 Worker 任务
  "steps": [
    {
      "id": "scrape",                   // 步骤 ID（流程内唯一）
      "task": "scrape",                 // Worker 任务类型；Worker 按这个值轮询
      "title": "A · 抓取数据",
      "outputSchema": "scrape-completed", // A 的回报必须通过 contracts/schemas/scrape-completed.schema.json
      "timeoutMs": 5000,                // 任务租约超时（毫秒）；超时由平台判定，不由 Worker 判定
      "retry": {
        "maxAttempts": 2,               // 总共最多 2 次（含第 1 次）；第 2 次失败不再重试
        "backoffMs": 100                // 指数退避基数：第 1 次失败后等 100ms 再排 attempt 2
      },
      "next": "analyze"                 // 成功后进入哪个步骤
    },
    {
      "id": "analyze",
      "task": "analyze",                // B · Agent 分析
      "title": "B · Agent 分析",
      "outputSchema": "analyze-completed", // B 的输入来自 A 的输出；B 的输出必须符合此 Schema
      "timeoutMs": 5000,
      "retry": { "maxAttempts": 2, "backoffMs": 100 },
      "next": "persist"
    },
    {
      "id": "persist",
      "task": "persist",                // C · 业务落库
      "title": "C · 业务落库",
      "outputSchema": "persist-result",
      "timeoutMs": 5000,
      "retry": { "maxAttempts": 1, "backoffMs": 0 }, // 不重试
      "next": null                      // null = 终止步骤；引擎要求有且只有一个终止步骤
    }
  ]
}
```

### 流程 JSON 要点

- 它只描述**编排**（先做哪步、下一步去哪、超时、重试多少次）；不写业务代码、不写表达式。
- 第 1 步输入 = `workflow-input`；后续步骤输入 = 上一步的输出。A/B/C 的边界数据形状由 `outputSchema` 约束。
- Worker 通过 `scrape` / `analyze` / `persist` 这些 `task` 类型接任务，回报结果；**Worker 不决定下一跳**，只由平台按 `next` 推进。
- 改流程要发新版本（例如 `version: 2`）；运行中的流程继续用启动时的快照。
- 流程定义里的 `id`、`task`、`outputSchema` 等字段在 `contracts/schemas/workflow-definition.schema.json` 中有严格校验；不能塞注释或额外字段。

---

## 3. 为什么不在 JSON 里直接写注释

| 方式 | 能否解析 | 说明 |
|---|---|---|
| `//`、`/* */` | ❌ 标准 JSON 解析失败 | Ajv、`JSON.parse`、Amis 都会报错 |
| JSONC / JSON5 | 部分工具支持 | VS Code 配置常用；但浏览器/服务端默认解析器不认识，需要额外构建/解析层 |
| YAML | 可注释 | 可读性好，但缩进敏感，且当前 Amis / Schema 生态以 JSON 为主 |
| `description` / `title` 字段 | ✅ | 合法 JSON，Amis 会显示；适合给页面使用者看 |
| 配套 `.md` 注释文档 | ✅ | 适合给开发者看；不污染运行时契约 |

结论：**运行中的 JSON 保持严格 JSON；给人和 AI 看的解释写在本文档或字段说明里。**
