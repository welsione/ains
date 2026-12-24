# governance

职责：能力契约注册与校验、能力目录与字段流向查询、服务节点只读聚合视图、Worker 心跳存储接口与 `worker_heartbeats` 表。

公开入口：`backend/public.ts`（`CapabilityRegistry`、`buildServiceNodes`、`buildCatalog`、`createHeartbeatStore`、`registerGovernanceRoutes`）与 `frontend/public.ts`（服务节点页面、能力目录扩展贡献）。

数据归属：拥有 `worker_heartbeats` 表；不读取流程/任务表写入，只通过注入的 `TaskStatsProvider` 读取按作用域与精确版本的只读聚合统计。

依赖：只依赖 `foundation/runtime/{core,contracts,server,web}`、生成契约类型 `.ains/generated/modules/governance/contracts`；不依赖编排或其他业务模块内部实现。

测试：`tests/` 覆盖能力注册、独立只读投影、心跳状态、目录反查与路由投影。

反例：缺失/未注册能力引用或重复 `key@version` 必须失败；页面/前端不得直接读取任务表或跨模块写仓储。
