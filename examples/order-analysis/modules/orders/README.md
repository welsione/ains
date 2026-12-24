# orders

职责：订单分析示例的业务能力、流程版本、页面与 Worker 处理器；本阶段（R3）先移入权威能力/流程/Schema 契约供治理目录与任务统计使用，R4 补齐前后端与 Worker 执行器。

公开入口：R4 提供 `frontend/public.ts`、`backend/public.ts`、`workers/public.ts`。

依赖：通过契约与任务协议与平台交互；不持有流程状态机。

反例：不得在任何其他目录维护同名 `key@version` 能力或 `id@version` 流程的第二份权威定义。
