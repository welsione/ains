# 脚手架验收记录

日期：2026-12-23（Asia/Shanghai）
环境：macOS / Node v26.11.1 / pnpm 10.30.3 / 本地 Chromium（Playwright cache）

仓库结构：`templates/base`（可运行模板/参考应用）、`packages/create-ai-native-app`（脚手架 CLI）、`docs/`（蓝图/规范/手册）。

## 1. 模板验收

```bash
cd templates/base
pnpm verify
```

实测退出码：`0`。

| 检查 | 结果 | 证据 |
|---|---|---|
| TypeScript 严格检查 | 通过 | `tsc --noEmit` 无输出 |
| 流程状态机 + API 单测 | 12/12 通过 | `ℹ tests 12 / pass 12 / fail 0` |
| 前端构建 | 通过 | `vite build` 成功，产物在 `templates/base/dist/` |
| API + Worker E2E | 通过 | 正常流程 `COMPLETED`；`retry-` 首败后重试完成；`agent-fail-` 失败在 B；相同业务键幂等返回同一 processId；页面 Schema 出口正常 |
| 浏览器 UI E2E | 通过 | Amis 页面由 `/api/pages/processes` 下发并渲染；提交表单触发 `POST /api/processes`；**Amis 自定义渲染器 `process-state-summary` 可见，状态汇总从 0 更新为 1**；React 扩展页显示任务/审计时间线并包含 `COMPLETED`；`pageErrors=[]`、`consoleErrors=[]` |
| 截图 | 已保存 | `docs/artifacts/ui-template-initial.png`、`ui-after-submit.png`、`ui-extension-timeline.png` |

## 2. 脚手架 CLI 验收

```bash
# 仓库根目录
pnpm test:scaffold
```

实测：`4/4` 通过。

- `--help` 显示用法并退出 0；
- 生成项目：复制契约/服务/前端/脚本/CI，排除 `node_modules/dist/data/artifacts`；
- 自定义 `--name acme-orders --title "Acme Orders"` 写入 `package.json`、README H1、`web/index.html` `<title>`、`web/src/App.tsx` 品牌；
- 默认包名由目标目录生成并转 kebab-case（`Acme_Orders!` → `acme-orders`）；
- 非空目标目录拒绝覆盖且不删除原文件。

## 3. 生成项目冒烟验收

```bash
pnpm verify:scaffold
```

流程：`create-ai-native-app` 生成全新的 `scaffold-smoke` 项目（`--no-install`）→ 在目标目录执行 `pnpm install --frozen-lockfile --prefer-offline` → `pnpm verify:core`（TypeScript + 12 单测 + 前端构建 + API/Worker E2E）。

实测退出码：`0`：

- `scaffold smoke passed: generated app installs, typechecks, tests, builds and passes API/Worker E2E`
- 正常流程 `COMPLETED`（`scrape#1 / analyze#1 / persist#1` 全成功）
- 幂等启动返回同一 `processId`
- `retry-` 首败后重试完成
- `agent-fail-` 在 B 不可重试失败
- 页面 Schema `processes` v1 正常下发

## 4. 根仓库全量验收

```bash
pnpm verify
```

顺序：`verify:template`（含 UI E2E）→ `test:scaffold`（4 项）→ `verify:scaffold`（全新项目安装 + core E2E）。

实测退出码：`0`（见根仓库 CI 同款流程）。

## 单测覆盖的流程语义

1. 正常路径：平台唯一状态机推进 `A(scrape) → B(analyze) → C(persist)`，B/C 输入来自上一步输出契约。
2. 启动幂等：相同 `(tenant, app, workflow, businessKey)` 返回同一 processId；同键不同输入冲突；跨租户隔离。
3. 可重试失败：指数退避后创建 attempt 2；解决后继续完成。
4. 不可重试失败：流程进入 `FAILED`，不再派发后续任务。
5. 输出契约违规：拒绝 422，任务/流程失败并记录事件。
6. 过期 attempt（409）与重复成功回报（幂等返回，不重复事件/推进）。
7. 任务租约超时：平台扫描超时，按重试策略重排或失败。
8. 取消流程：排队/租约任务取消，后续回报冲突。
9. 版本固定：v1 运行中不受 v2 定义影响；未指定版本默认取最新。
10. API 层：页面 Schema、租户隔离、完整流程、422 错误。

## 备注

- 模板用 Node 内置 SQLite 与本地状态机运行时，目的是零 Docker 验证平台契约和语义；生产替换见 [PLATFORM-BLUEPRINT.md](PLATFORM-BLUEPRINT.md)（Conductor OSS / PostgreSQL / NATS / Keycloak 等）。
- E2E 脚本使用独立端口 `8799` 和临时目录（不碰 `pnpm demo` 的 `8787` 与 `templates/base/data/`）；可用 `E2E_PORT` 覆盖。
- `vite build` 会报告 Amis 生态的大 chunk 和依赖内 `eval` 提示（Amis 依赖 Monaco/图表等导致），不属于构建失败；模板已关闭 CSS minify 以绕过 Amis 6.x 的旧 IE CSS hack（LightningCSS 不接受）。
- `templates/base/node_modules/`、`templates/base/dist/`、`templates/base/data/`、`templates/base/artifacts/` 为运行/构建产物，已在 `.gitignore` 忽略。
