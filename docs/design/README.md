# 设计规范集

> 本目录是 AI 原生开发脚手架仓库中的设计规范分册；仓库入口见 [根 README](../../README.md)。

为设计师、开发者和 AI 编程助手整理可跨项目复用的设计原则、交互规则与验收方法。

## 规范目录

| 规范 | 适用场景 | 当前版本 |
| --- | --- | --- |
| [控制台与管理后台 UI/UX 通用设计规范](UIUX-design-universal.md) | Web 控制台、管理后台、内部工具、数据平台 | [v2.6](https://github.com/welsione/ai-native-scaffold/blob/uiux-v2.6/UIUX-design-universal.md) |
| [Ant Design 实现附录](antd-implementation.md) | 配合主规范在 Ant Design / Ant Design Vue 项目落地：token、组件选型、原生行为与实现验收 | [v1.2](https://github.com/welsione/ai-native-scaffold/blob/uiux-v2.6/antd-implementation.md) |

## 如何使用

- **开始设计**　从[快速使用](UIUX-design-universal.md#0-快速使用)入手，先确定用户眼下要做的决定，再安排[何时展示各项信息](UIUX-design-universal.md#12-逐项决定何时展示)。
- **开发组件**　对照[组件与表单样式](UIUX-design-universal.md#23-组件与表单样式)，一起检查输入框、下拉面板、选中标记和键盘焦点；Ant Design / Ant Design Vue 项目同时按[实现附录](antd-implementation.md)落 token 与组件行为。
- **评审交付**　按[验收场景](UIUX-design-universal.md#9-验收)实际操作，记录未通过的编号、复现步骤和证据。

给 AI 编程助手的提示词可以直接放在项目需求前。

> 请先阅读随项目提供的 `UIUX-design-universal.md`。页面只为人服务：围绕用户的主任务设计首屏，只保留当下判断所需的依据，按优先级逐层展开其余信息；主视图不放内部编号、Hash、原始 key、状态码等机器值，需要时用悬停/聚焦查看和复制按钮提供。一段只留一个核心，非显然术语的解释放进 `?` 帮助入口，决定必需的风险与后果直接可见。让表单、下拉面板与页面共用一套视觉规则。实现后在宽屏和窄屏完成关键操作，按适用的 AC 编号说明验证结果，未验证的项目单独列出。

## 版本与维护

每份规范独立版本化，`main` 保留当前生效的正文。需要稳定复现时，使用目录中的版本链接或 [Git 标签](https://github.com/welsione/ai-native-scaffold/tags)。公开标签从 `uiux-v2.4` 开始（当前 `uiux-v2.6`），更早的改动见[变更记录](UIUX-design-universal.md#11-变更记录)。

更新时优先合并已有规则，保留编号，补充能复现问题的验收步骤。新增规范时，在目录中写明适用场景、文档入口和版本。项目专属的业务口径与测试数据留在对应项目中。
