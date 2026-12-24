# 客户资料

通过 backend/public.ts 注册同步资料写入、领域事件重试和订单地址快照，通过 frontend/public.ts 提供页面。资料命令与事件共用本地事务，禁止直接改任务或流程状态。运行 pnpm test:module profile 和 pnpm test:integration。
