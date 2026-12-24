# orchestration

职责：平台唯一流程状态机、任务派发/租约/超时/重试/取消、幂等启动、契约版本固定与资源预留；提供按作用域与精确能力版本的只读任务统计。

公开入口：`backend/public.ts`（`WorkflowRuntime`、`WorkflowRegistry`、`validateCapabilityWorkflow`、`createTaskStatsProvider`、`registerOrchestrationRoutes`、`ensureOrchestrationSchema`）。

数据归属：拥有 `processes`、`tasks`、`events`、`resource_usage` 表；Worker 心跳通过注入的 `HeartbeatStore` 在同一事务记录；不直接依赖治理页面或业务模块实现。

依赖：`foundation/runtime/{core,contracts,server}`，以及通过注入获得的治理能力解析接口与心跳接口。

测试：R4 起在 `tests/` 覆盖 v1/v2 流程、幂等、绑定校验、预留、取消、超时与隔离。

反例：业务服务不能修改流程状态或决定下一跳；缺失必需输入字段绑定或引用不存在字段必须返回带路径的 422。
