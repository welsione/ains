# Ant Design 实现附录

v1.2 · 2026-12-21 · 配套《控制台与管理后台 UI/UX 通用设计规范》v2.6

适用于使用 Ant Design（antd）或 Ant Design Vue 的 Web 控制台、管理后台与内部工具。正文（UIUX-design-universal.md）规定“用户看到什么、何时出现、怎么核对”；本附录规定“用 token、组件和原生行为怎样落地”。两者冲突时以正文为准；具体 API 以项目所用版本为准（以下按 antd 5.x / ant-design-vue 4.x 的公开 API 表述，升级后按版本文档核对）。

## 0. 接入顺序

1. 建**一个**项目主题入口：只填 seed token 和必要的组件 token；页面和组件不得再单独定义颜色、字号、圆角。
2. 外壳用 `Layout` + `Sider` + `Menu`；内容区与外壳共用背景、文字、边框变量（对应正文 §3.1）。
3. 浮层统一用 `Drawer` / `Modal` / `Popconfirm` / `Popover` / `Tooltip`，焦点、遮罩、层级交给组件；不手写浮层（§2.3、§4.1）。
4. 列表用 `Table` / `List` / `Descriptions`，表单用 `Form` + `Form.Item`；状态与反馈用 `Empty` / `Alert` / `Result` / `message` / `notification`（§4.3–4.6）。
5. 交付前按 §8 实现验收，并记录正文 `AC-10`、`AC-12` 及 `UI-31`–`UI-36`、`UI-39`、`UI-40` 的结果。

## 1. Token 与主题

### 1.1 三层 token

| 层 | 谁来改 | 常用字段 | 规则 |
|---|---|---|---|
| Seed token | 项目层 | `colorPrimary`、`colorSuccess`、`colorWarning`、`colorError`、`colorInfo`、`colorLink`、`colorTextBase`、`colorBgBase`、`fontFamily`、`fontSize`、`borderRadius`、`controlHeight`、`lineWidth`、`motion`（按版本） | 只在这里定品牌与基准；派生色由算法生成，不手挑 hover/active 色 |
| Map token | 算法生成 | `colorText`、`colorTextSecondary`、`colorTextTertiary`、`colorTextDisabled`、`colorBgLayout`、`colorBgContainer`、`colorBgElevated`、`colorBorder`、`colorBorderSecondary`、`colorSplit`、`colorFillAlter`、`colorPrimaryBg`、`colorSuccessBg`、`colorWarningBg`、`colorErrorBg`、`boxShadow`、`boxShadowSecondary`、`borderRadiusSM/LG`、`fontSizeSM/LG`、`fontSizeHeading4/5`、`controlHeightSM/LG` | 页面不直接读；“必要文字不得用 `colorTextTertiary` 及以下”（默认值在纯白上低于 4.5:1，需实测或覆盖） |
| 组件 token | 项目层按需 | `Table`：`headerBg`、`headerColor`、`cellPaddingBlock`、`cellPaddingInline`、`rowHoverBg`；`Menu`：`itemBg`、`itemSelectedBg`、`itemSelectedColor`、`itemColor`；`Layout`：`bodyBg`、`headerBg`、`siderBg`；`Form`：`labelColor`、`labelFontSize`、`itemMarginBottom` | 只在公开字段里改，字段名以版本为准；不改组件内部 DOM 结构 |

- React 用 `ConfigProvider theme={{ algorithm, token, components }}` 注入；Vue 用 `a-config-provider :theme`（结构相同的 theme 对象）。
- 全局消息、通知、弹窗用组件库的上下文实例：React 在 `ConfigProvider` 内套 `App`，业务取 `App.useApp()` 的 `message` / `notification` / `modal`；Vue 用对应的 `App.useApp()`。不要用静态方法绕过主题和语言。
- 组件库未开放的 token（常见于 ant-design-vue 4.2）用项目前缀变量桥接（如 `--qys-*`），在项目规范里登记：对应角色、覆盖范围、移除条件。升级后能删就删。
- 主题用 `defaultAlgorithm`；深色用 `darkAlgorithm` 并重新核对比度。密度需要时用 `compactAlgorithm` 或组件 `size`，不手改行高。
- 关闭动画：当前版本支持 `motion: false` 就在 token 设；否则用 `prefers-reduced-motion` 媒体查询兜底。加载指示不能被一起关掉。

最小主题入口（React 形态；Vue 映射到 `a-config-provider`）：

```tsx
import { App, ConfigProvider, theme } from "antd";
import zhCN from "antd/locale/zh_CN";

const appTheme = {
  algorithm: theme.defaultAlgorithm,
  token: {
    colorPrimary: "brand-seed", fontSize: 14, borderRadius: 6, controlHeight: 32,
    fontFamily: '"PingFang SC", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif',
  },
  components: { Table: { headerBg: "token-or-value" } },
};

<ConfigProvider locale={zhCN} theme={appTheme}>
  <App>{/* 根路由/外壳 */}</App>
</ConfigProvider>
```

### 1.2 颜色角色与约束

| 语义 | Ant Design token | 约束 |
|---|---|---|
| 主动作、选中、链接、焦点 | `colorPrimary`、`colorLink` | 只用于主操作、当前项、链接与焦点；不做装饰和成块底色 |
| 成功 / 警告 / 错误 / 信息 | `colorSuccess`、`colorWarning`、`colorError`、`colorInfo` 及各自 `color*Bg` / `color*Border` | 只表达对应状态；必须同时出现文字或图标；不与装饰色混用 |
| 文字层级 | `colorText`、`colorTextSecondary`、`colorTextTertiary`、`colorTextDisabled` | 正文用 `colorText`；说明用 `colorTextSecondary`；必要信息不靠 tertiary；禁用用 `colorTextDisabled` 而非 `opacity` |
| 背景层级 | `colorBgLayout`（画布）、`colorBgContainer`（卡片/容器）、`colorBgElevated`（浮层）、`colorFillAlter`（表头/浅底） | 背景靠层级区分，不叠多层边框和阴影 |
| 边框与分隔 | `colorBorder`（控件边框）、`colorBorderSecondary`（卡片边、分隔）、`colorSplit` | 分割线比控件边框更弱；不做三重视觉边界 |
| 填充与悬停 | `colorFillSecondary`、`colorFillTertiary`、`colorFillQuaternary`、`colorPrimaryBg` | 鼠标态、选中浅底；必须与对应文字色成对使用 |
| 可视化色板 | 项目图表色板变量 | 不占语义色；分类色另行定义并检查色盲可辨 |

- **页面与业务组件禁止裸色值**（`#xxx`、`rgb()`、`hsl()`）；颜色只在主题入口或图表色板定义。
- 一个色相只承担一种语义。状态色必须“颜色 + 文字（或图标）”，灰度/色盲模拟下仍可区分。
- 新颜色先问现有 token 能否表达；确需新增，先加语义 token 并登记到项目规范，再使用。

### 1.3 字体、字号与尺寸

正文 §2.2 给的是范围；落到 Ant Design 的方式是“改 token，不改页面样式”：

| 角色 | 落点 | 约束 |
|---|---|---|
| 页面标题 20–24px | `fontSizeHeading4/3`（20/24）或 `Typography.Title level={4/3}` | 每页一个；不用默认 `h1`（38px）当页面标题 |
| 区块/卡片标题 16–18px | `fontSizeLG`（16）或 `Typography.Title level={5}`；需要 18 时先登记为项目字阶 | 不随意加 17、19 等中间值 |
| 正文 14–16px | `fontSize` token 全局设 | 不改局部 `font-size`；表单、表格、按钮继承 |
| 辅助/元信息 12px | `fontSizeSM` | 关键内容不低于 12px；更小只作非必要标记 |
| 表格正文 13–14px | 组件 `size` 或 Table 组件 token | 不手改行高与字号覆盖 |
| 数字/指标 | `Statistic` 或统一数字样式 + `font-variant-numeric: tabular-nums` | 比较列右对齐；带单位/时间范围/对象的文案见正文 §5.3 |
| 编号/路径/代码 | 项目等宽 CSS 变量 + `Typography.Text copyable` 或复制按钮 | 允许完整查看与复制，不能只凭末四位辨认 |

尺寸与间距：

- 基础 4px：`Space` / `Flex` 的 `size` 用 4 / 8 / 12 / 16 / 24 / 32；栅格用 `Row gutter`；页面边距与卡片内边距在项目布局 token 里统一，不散写。
- `controlHeight` 按正文 §2.2 取 32–40px 基准（桌面常用 32，触屏或主表单可 40）；表单不用 `size="small"`。图标 14–18px，随文字尺寸和基线对齐。
- 圆角用 `borderRadius`（6）、`borderRadiusLG`（8）、`borderRadiusSM`（4）；阴影用 `boxShadow` / `boxShadowSecondary`。不新增圆角/阴影档位。
- 触屏目标 44×44px 建议值，桌面命中区域至少 24×24px（正文 §7）。

### 1.4 覆盖与覆盖层规则

- 优先用组件公开属性与 token；没有公开能力时才写局部样式，并登记“为什么、影响范围、何时删”。
- 禁止全局覆盖 `.ant-*` 内部选择器与滥用 `!important`；禁止用负 margin 挪控件；禁止用页面级 CSS 穿透组件结构。
- 主题/组件升级前先跑受覆盖位置的回归；没有存在理由的覆盖直接删除。

## 2. 组件选型（对应正文 §4.1–4.6）

| 正文需求 | 首选 Ant Design 组件 | 边界 |
|---|---|---|
| 全局导航 | `Layout` + `Sider` + `Menu`（`items`） | 不做页内重复导航；`Menu` 不放动作按钮 |
| 同一对象的平行视图（可深链） | `Tabs`（`items`，与路由同步） | 仅页面级；不用作筛选；不嵌套同款下划线 Tab |
| 页内少量互斥视图 | `Segmented` | 2–5 项；不承担全局导航 |
| 线性多步流程 | `Steps` | 可回退并保留输入；分支流程不用 Steps 硬做 |
| 层级位置 / 长页章节 | `Breadcrumb` / `Anchor` | 侧栏与面包屑不重复堆信息 |
| 低频命令集合 | `Dropdown`（menu items） | 高频动作留在外面；不把表单塞进菜单 |
| 多对象多字段对比 | `Table` | 对齐比较列；长原文与次要字段进详情 |
| 1–2 字段条目流 | `List` | 竖排阅读；不要用表格硬挤 |
| 异构 / 富内容对象 | `Card`（网格） | 不把同构数据排成卡片墙，不卡片套卡片 |
| 单对象字段全集 | `Descriptions` | 空值“—”；窄屏降列数 |
| 关键指标 | `Statistic` | 带范围/单位；无真实下钻不给点击暗示 |
| 查看/处置单对象并保留上下文 | `Drawer` | 多字段、纵向滚动走这里；移动端全宽 |
| 停下核对重大后果 / 轻量确认 | `Modal` / `Modal.confirm` / `Popconfirm` | 长表单不进 Modal；后果说明写清对象与影响 |
| 短暂结果反馈 | `message`（经 `App.useApp()`） | 不代替字段错误；不堆多条 |
| 后台/异步事件 | `notification` | 带对象、结果与后续入口；同类节流 |
| 持续提示 / 逐页结果 | `Alert` / `Result` | 需要驻留和读全文；`Result` 给返回/重试 |
| 空态 / 首次加载 | `Empty` / `Skeleton` / `Spin` | 区分无数据、无匹配、无权限；不闪空态 |
| 表单与录入 | `Form` + `Form.Item`（`Form.List`），字段用原生控件 | 标签、规则、错误统一由 Form.Item 管理 |
| 状态 / 分类标识 | `Tag` / `Badge` | 色 + 文字双通道；未知枚举保留原值 |
| 状态与进度 | `Alert` / `Progress` / `Spin` / `Skeleton` | 只展示真实进度；错误给修正入口 |

常用录入控件：`Input`、`Input.TextArea`、`InputNumber`、`Select`、`TreeSelect`、`Cascader`、`AutoComplete`、`DatePicker`/`RangePicker`、`TimePicker`、`Upload`、`Switch`、`Radio`、`Checkbox`、`Transfer`、`Slider`、`Rate`、`Mentions`。直接使用组件原始交互，不在外面另写回车、上下键、Esc、焦点或搜索逻辑。

## 3. 组件使用约束

### 3.1 浮层：Drawer / Modal / Popconfirm / Tooltip / Popover

- 统一传送到 `body`（Ant Design 默认）：不传 `getContainer={false}` 或把浮层硬挂到局部容器；不手写遮罩、滚动锁和 `z-index`。
- 用受控 `open`（不要用旧版 `visible`）；关闭途径保留 X、Esc、遮罩（未保存修改先确认）；`title` 提供可访问名称，自定义头部也要有 `aria-label`。
- 底部按钮使用组件内置 footer：`okText`/`cancelText` 写动词与对象，提交中用 `confirmLoading`，危险动作 `okButtonProps={{ danger: true }}`；不手写页脚。提交中禁止重复触发；提交完成后按正文 §5.2 用服务端结果更新。
- `Drawer`：宽度按内容分档并 `min(宽度, 100vw)`；正文独立滚动，动作放 `footer`；关闭后返回来源列表的筛选、页码与滚动。`Modal` 只放轻量确认、短表单与预览，不放长表单或长滚动内容。
- `Popconfirm` 用于行内低风险单对象确认；不可逆/影响大的用 `Modal`。`Tooltip` 只放可错过的纯文本，不承载交互或必要约束；交互内容用 `Popover`。禁用按钮上的 Tooltip 需外包 `span` 才能收到事件。
- 层级最多两层；不要在抽屉里再开抽屉做确认；第二层关闭后第一层仍可用。

### 3.2 表格 Table

- `rowKey` 用稳定业务主键，不用数组下标；加载用 `loading`，保留表头与列宽，不先卸载表格闪空态。
- 分页交给 `Table` 的 `pagination`（`current`、`pageSize`、`total`、`showSizeChanger`）；用 `onChange(pagination, filters, sorter, extra)` 收敛筛选/排序/翻页；筛选或排序改变时在查询层重置 `current = 1`；删除最后一页最后一行后回退到有效页码。
- 服务端分页/排序/筛选时：`sorter: true` + 受控 `sortOrder`，不要在 `dataSource` 只有当前页时在前端排序却展示全量总数。
- 空态用 `locale.emptyText` 传真实原因与入口，不沿用默认“暂无数据”；无匹配给出清除筛选，无权限说明权限。
- 宽表在表格容器内滚动：合理使用 `scroll={{ x: 'max-content' }}`（或 `scroll.y` 吸顶表头），页面本身不得横向溢出；`size` 控制密度（small/middle/large），不手改行高。
- 长文本列用 `ellipsis` + 详情查看；关键信息不能只靠 hover 的 title 才可见。数字右对齐；空值统一“—”。
- `rowSelection`：只做真实批量动作；跨页选择必须显式声明范围（“本页 20 条 / 全部匹配 238 条”）；范围、筛选或对象变化时按正文 §4.3 清理/说明选择；操作前写清数量和例外。
- 列设置、密度等显示偏好按“用户 + 租户 + 视图”持久化，可恢复默认；只保存白名单显示字段。
- 列操作固定在右侧（`fixed: 'right'`）只通过当前 API 实现，不用 CSS 位移；操作列保留明确文字（“查看”“编辑”），不只有图标。

### 3.3 表单与录入

- `Form layout="vertical"` 用于抽屉、弹窗和窄屏；标签必须可见，不把 `placeholder` 当标签；`Form.Item name` + `rules` 管必填与格式；提交走 `onFinish`，不手写校验绕过。
- 错误就近字段显示；服务端字段错误用 `form.setFields([{ name, errors }])` 映射；`scrollToFirstError` 只负责滚动，聚焦首个错误要按正文要求实现；非字段错误放 `Alert`。
- 提交中防重复：`submitting` 状态、按钮 `htmlType="submit"` + `loading`，等待期锁定本次参数快照；失败保留输入，不清空 `form`；只有切换对象/范围才重置。
- `Form.List` 至少保留一行；删除已有项先确认；新增默认空行聚焦到首字段。
- `Select`：固定选项用 `options`；可搜索空间大时开 `showSearch`（`filterOption={false}` 做服务端搜索），输入防抖约 300ms 并丢弃乱序响应；选项文本与值分离时用 `labelInValue`；`allowClear` 只给选填项。
- `DatePicker` / `RangePicker`：范围需求用一个 `RangePicker`；日期格式、时区和边界在接口适配层转换（`dayjs`），提交给 API 用 ISO 8601 带偏移，不提交本地化字符串；`disabledDate` 显示边界；跨年/时区场景测试。
- `InputNumber`：明确 `min`/`max`/`precision`/`step` 与单位（`addonAfter`）；不把非法数字交给后端；空值和 0 分开展示。
- `Upload`：`beforeUpload` 校验类型与大小；使用真实上传/`customRequest` 显示进度；失败可重试、可移除，不伪造成功；服务端返回文件标识后再引用。
- `Switch`：只用于即时生效的设置；请求期间 `loading` 且控制为受控值；失败回滚并说明；提交型开关不替代主提交动作。
- 搜索/筛选：区分生效条件与草稿条件；支持输入法合成（`compositionstart/end`）、Enter 立即提交、防抖 300ms；筛选变更回第 1 页并清理失效条件。
- **表单复杂度参考（项目起点，非硬规则）**：字段 <7 不分组；7–15 建议分组；动态增减表单项 ≤3 项；可编辑表格 2–5 项；折叠面板编辑 6–8 项；抽屉编辑 >8 项。来自 Ant Design 表单页研究，按实际任务测试取舍。
- **折叠/手风琴**：`Collapse` 的 `accordion` 模式一次只开一节；不嵌套折叠；不把决定必需信息放进折叠；表单区块有独立提交按钮时，写清作用于当前区块还是整个表单。

### 3.4 导航

- `Menu` 的 `selectedKeys` 由路由派生、`openKeys` 与折叠状态持久化；只用它做导航，不放业务动作；收起态图标要有可读名称。
- `Tabs` 的 `items` 与 URL 同步，支持直达与后退；切换不重置其他 Tab 的已保存状态；不用于筛选。
- `Segmented` 只承担页内 2–5 个互斥视图；不冒充全局导航；与 `Tabs` 不用在同一层级表达同一依赖。
- `Breadcrumb` 的父级可点击、当前项为文字；`Steps` 的后退保留前面输入；`Anchor` 只用于长文档/只读页。
- `Dropdown` 用于低频命令集合；项用动词短语；分组用分割线；打开/关闭支持键盘，Esc 可关（旧版组件缺 Esc 时只补最小监听，不重写菜单行为）。
- 导航用链接（router/`a`），执行用 `Button`；不用 `href="#"` 绑定点击。

### 3.5 反馈与状态

- 结果反馈只出现一次：原位已显示就不要再加 message + Alert；表单字段错误不弹 message；持续性错误用 `Alert`/`Result`，瞬时成功用 `message`。
- `message` / `notification` / `modal` 通过上下文实例（`App.useApp()`）取得；`notification` 才承载后台任务与长内容；同类事件节流。
- 首次加载用 `Skeleton` / `Card loading` 保持布局；局部刷新用 `Spin` / `Table loading` 保留旧内容；只有整页确实无可用内容时才全屏遮罩。
- `Empty` 文案区分“无数据 / 无匹配 / 无权限”，并给下一步；`Result` 的 `status` 用对（403/404/500/success），带返回/重试入口。
- `Tag` 颜色由项目状态映射决定，未知枚举保留原值；同一对象/一屏标签不过量；`Badge` 计数超过阈值显示 `99+`。
- `Progress` 只展示真实进度，显示能否取消；不可取消就不给取消按钮。

### 3.6 按钮、图标与自定义组件

- `Button` 用 `type="primary"` 做主动作（一区域一个）、`danger` 做不可逆动作、`type="text"`/`link` 做次要与行内动作；`loading` 时自动禁用重复点击；禁用原因需要可见或经可聚焦说明提供。
- 纯图标按钮加 `aria-label`（含对象）与 `Tooltip`；图标风格全项目统一，不混用多套图标库或 emoji；装饰图标 `aria-hidden`。
- 业务语义薄组件（如状态映射 `StatusTag`）只做映射，不重写底层控件的键盘、焦点、弹层、校验、分页。
- 自研/第三方组件必须：读取同一主题（`theme.useToken()` 或项目 CSS 变量）、支持键盘与可见焦点、提供可访问名称、纳入 §8 验收；不引入第二套 UI 库。

### 3.7 机器值与复制

- 主视图不渲染 ID、Hash、原始 key、状态码、数据版本等机器值（正文 §1.5）；用业务标题/人话说明对象。
- 需要时把值变成动作：`Tooltip`（悬停与键盘聚焦都可触发）显示完整值；旁边放 `Button` 或图标按钮「复制编号」，`aria-label` 带对象名称（如“复制任务 A17 的编号”）。
- 点击复制用 `navigator.clipboard.writeText` 写入剪贴板，成功用经 `App.useApp()` 取得的 `message.success` 提示；失败时降级到可手动选中的文本（或 `Typography.Text copyable` 的回退），不能静默失败。
- 详情元数据区可用 `Typography.Text copyable` 或独立复制按钮按需列出；不要只用 `:hover` 显示值，也不能要求用户记住或手抄编号；键盘与触屏都能操作。
- 业务编号（合同号、订单号等用户会称呼、搜索的编号）属于人话，按正常字段展示，不当机器值藏起来。

## 4. 数据与格式实现

- **时区**：`DatePicker` 默认使用本地时区；接口值用 ISO 8601 带偏移（或项目契约规定的时间格式）；显示时标明时区；日期边界用服务端时间计算，不把本地日期当服务端边界。
- **数字**：千分位、精度、单位、正负号集中用格式化函数（如 `Intl.NumberFormat`）；比较数值对齐用 `tabular-nums`；0、空、未知、未上报分开；分母为 0 按正文 §5.3 显示。
- **长内容**：`Typography.Paragraph`/`Text` 的 `ellipsis` 只能统一裁切；完整内容可进详情或用可访问的展开；编号用等宽与复制；截断后仍要能辨认对象（不能只剩末四位）。
- **URL 状态**：路由守卫按白名单解析并校验页码、排序、枚举、Tab；非法值回默认；敏感数据与草稿不进 query/hash。

## 5. 可访问性落地（正文 §7）

- 用 `Form.Item` 的 label 关联控件；无可见 label 的控件必须有 `aria-label`。错误文本与字段关联，错误时聚焦到字段。
- `Modal` / `Drawer` 用 `title` 提供名称；自定义头部用 `aria-label`/`aria-labelledby` 补上；不要用 `closable={false}` 去掉唯一关闭入口；验证焦点进入、Tab 限制在顶层、关闭后归还触发点。
- 纯图标按钮 `aria-label` + Tooltip；Tooltip 的内容不是唯一信息来源；禁用按钮的说明用可聚焦/可读方式给，不靠悬停。
- `Table` 的表头排序、选择框、展开按钮语义由组件提供，不覆盖 `role`/`tabIndex`；`Empty` / `Result` 的说明可读。
- 结果与阻断错误用 `Alert` 角色或 `message` 的 live 播报；不要把所有变化都设为 `aria-live`。
- 对比度（正文 ≥4.5:1 / 3:1）与色不单独表意；`prefers-reduced-motion` 下关闭非必要动效；文字 200% 与 320px 宽度重排可用。
- Ant Design 默认行为是底线：不因自定义 CSS 隐藏 outline、压缩焦点环、覆盖 aria 属性或改坏键盘顺序。

## 6. 响应式实现

- 用栅格断点（`xs <576`、`sm ≥576`、`md ≥768`、`lg ≥992`、`xl ≥1200`、`xxl ≥1600`，或项目 CSS 同等值）；窄屏重排参考正文 §6，不把桌面卡片逐行堆叠。
- `Sider` 在窄屏收起为 `Drawer` 菜单：切页自动关闭并归还焦点；遮罩阻断背景；不要同时渲染两套可交互菜单。
- 宽表用 `scroll` 的 `x` 在表格容器内横滚，固定操作列按屏幕需要；容器和栅格子项 `min-width: 0`，用 `minmax(0, 1fr)` 防撑破；筛选条换行，窄屏搜索独占一行、次要筛选收进 `Drawer`。
- 弹层在手机上全宽（`Drawer`）或 `calc(100vw - 32px)`（`Modal`），内容内部滚动；表单标签在上、主提交按钮可通栏；触屏目标 ≥44px，不依赖 hover 才出现操作。
- 自适应验收：1440 / 1280 / 1024 / 768 / 390px 下 `scrollWidth <= innerWidth`、表格只在自身容器横滚、弹层完整在视口内；200% 缩放与 320px 仍可完成主流程。

## 7. 实现层反模式（对应正文编号）

| 实现反模式 | 对应编号 | 正确做法 |
|---|---|---|
| 页面/组件里硬编码颜色、字号、圆角、阴影 | UI-31 | 引入 §1 token；新值先加 token 并登记 |
| 全局覆盖 `.ant-*`、`!important`、负 margin 挪位 | UI-32 | 用组件 token / 公开属性；例外登记并设移除条件 |
| 重造 `Select`/`DatePicker`/`Table` 分页/弹窗页脚 | UI-09、UI-33 | 用 Ant Design 原生组件与内置行为 |
| 用 `getContainer={false}` 或自写 z-index/滚动锁 | UI-10 | 保持默认传送到 `body`；焦点/遮罩交给组件 |
| 长表单或多字段编辑塞进 `Modal` | UI-07 | 用 `Drawer` 或独立页面；`Modal` 只留确认与预览 |
| `placeholder` 当标签、无 `rules`、错误只弹 toast | UI-11 | `Form.Item` 标签 + `rules` + 字段级错误 |
| 提交按钮无 loading、可重复点击、提交中改参数 | UI-12 | `loading`/`confirmLoading` + 提交快照 + 防重 |
| 提交失败清空表单、提前更新/移除行 | UI-13 | 保留输入、按服务端结果更新 |
| 只对当前页前端排序/筛选却显示全量总数 | UI-17 | 服务端分页/排序/筛选，受控 `sorter` |
| 改筛选/排序不回第 1 页；页码越界 | UI-18 | 查询层重置页码；删除后校正页码 |
| `Empty` 默认“暂无数据”且无出口 | UI-19 | 区分无数据、无匹配、无权限并给重置/新建/返回 |
| 0、空、未知、未上报混成“—/暂无” | UI-20 | 统一格式化函数，按正文 §5.3 分开展示 |
| 状态 `Tag` 只靠颜色或颜色随意手挑 | UI-24 | 项目状态映射表 + 文字标签 + 语义色 |
| 首次加载闪空态；刷新清空表格/丢位置 | UI-26 | 首次 `Skeleton`，刷新保留旧数据与位置，`loading` 就地 |
| 旧响应覆盖新条件；离开后仍更新/轮询 | UI-27 | `AbortController` 或请求序号；卸载清理定时器与监听 |
| 409 静默覆盖；写超时自动重试 | UI-29、UI-28 | 展示差异；结果未明先查权威记录，不重发 |
| `rowKey` 用数组下标；跨页选择不说明范围 | §4.3、§5.2 | 稳定业务 ID；范围变化时清理/说明选择 |
| 用 `visible` 等过期 API；手写分页/校验 | UI-09、UI-33 | 按当前版本用 `open` 等公开 API 与组件能力 |
| 纯图标按钮无名称；表单控件无 label；弹层无名称 | UI-39、UI-40 | `aria-label`、`Form.Item` 标签、`title`/`aria-labelledby` |
| DatePicker 直接提交本地化字符串；时区靠猜 | AC-05 | 接口用 ISO 8601 带偏移；显示时标明时区 |
| 只换主题主色，浮层/浮层内控件仍用旧色 | AC-10、AC-12 | 用 `ConfigProvider` token 注入，浮层与触发器一起回归 |
| 机器值（`wk-…`、`inv-…`、原始 key、`dataCommit`）直接铺在卡片/列表 | UI-54 | 主视图用人话标题；悬停/聚焦显示编号 + 复制按钮复制并反馈；详情元数据按需列出 |
| 通用提示在每张卡片重复（如“决定会记入时间线…”） | UI-55 | 区块级说明一次或放进帮助入口 |
| 默认铺解释/教程段，或每个词都放 `?` | UI-56 | 默认不写；非显然术语唯一 `?` 入口，键盘/触屏可达；决定前提直接可见 |

## 8. 实现验收（对照正文 AC-10、AC-12 及相关 AC/UI）

- [ ] **Token 单源**：主题入口唯一；页面无硬编码色值/字号/圆角（可脚本扫描）；深色/密度开关下浮层、触发器、图表色板一起切换且对比度通过（正文 AC-10）。
- [ ] **浮层**：打开焦点进入、Tab 限制在顶层、Esc/X/遮罩可关、关闭后焦点归位、背景不可操作；内容在弹层内滚动；无手写 z-index/滚动锁（AC-12、AC-06）。
- [ ] **下拉/日期面板**：触发框与面板共享主题（边框、阴影、圆角、选中、焦点）；方向键/Home/End/Enter/Esc 可用；搜索防抖与乱序处理正确，选项不被遮挡（AC-12）。
- [ ] **表单**：标签可见、规则与字段错误就近、服务端字段错误回映射、失败保留输入、提交 loading 防重、离开前未保存确认、切换对象才重置（AC-02、AC-03、AC-04、AC-11）。
- [ ] **表格**：服务端分页/排序/筛选、筛选回第 1 页、删除后页码正确、`rowKey` 稳定、加载保布局、空态有原因与出口、长文本可查看、过滤/批量范围与实际请求一致（AC-05、AC-21、UI-17、UI-18、UI-19）。
- [ ] **反馈**：`message` 只做瞬时结果且经 `App.useApp()`；字段错误不弹 toast；持续错误用 `Alert`/`Result`；后台结果用 `notification`，同一结果不重复提示（AC-02）。
- [ ] **按钮与图标**：纯图标按钮有名称；禁用有原因；危险动作确认文案写清对象与后果；提交中 loading（UI-39、UI-40）。
- [ ] **机器值与复制**：主视图不出现 ID、Hash、原始 key 等机器值；需要时可悬停/聚焦查看并用复制按钮成功复制；纯图标按钮有名称；业务编号正常展示（正文 §1.5、AC-22）。
- [ ] **披露控件与密度**：同一区块一个主要展开入口、位置固定、展开状态保持、无内容移除不禁用、手风琴单开不嵌套；高频角色可用紧凑密度，低频页面保持疏朗（正文 §4.2、§2.2）。
- [ ] **可访问性**：键盘全流程、焦点可见且归还、200% 缩放与 320px 重排、24×24（触屏 44）目标、减少动效下可用（AC-06、AC-07）。
- [ ] **桥接与升级**：任何 `--<prefix>-*` 桥接变量都有登记与移除条件；组件升级后对覆盖点与浮层做回归（AC-10）。
- [ ] **映射回写**：发现通用问题按正文 §10 关联 `UI-xx` / `AC-xx` 回写；项目特例留在项目文档。

## 9. 参考

- Ant Design 主题与 token：<https://ant.design/docs/react/customize-theme>
- Ant Design 组件总览：<https://ant.design/components/overview>
- ConfigProvider：<https://ant.design/components/config-provider>
- App（上下文 message/notification/modal）：<https://ant.design/components/app>
- Table / Form / Select / DatePicker / Modal / Drawer / Tooltip / Popover：<https://ant.design/components/table> 等组件页
- Ant Design Vue 主题：<https://antdv.com/docs/vue/customize-theme>
- 主规范：[UIUX-design-universal.md](UIUX-design-universal.md)（v2.6）
- Typography 的 `copyable`：<https://ant.design/components/typography>
- Ant Design 表单页研究：<https://ant.design/docs/spec/research-form-cn>

## 10. 变更记录

| 版本 | 日期 | 改动 |
|---|---|---|
| v1.2 | 2026-12-21 | 配套主规范 v2.6：补充表单复杂度参考阈值、Collapse 手风琴单开/不嵌套实现与披露控件/密度验收项。 |
| v1.1 | 2026-12-20 | 补充 §3.7 机器值与复制交互实现（对应主规范 v2.5 §1.5、AC-22）及相应反模式、验收项。 |
| v1.0 | 2026-12-20 | 初版：Ant Design token / 主题注入、组件选型与原生行为约束、数据格式、可访问性与响应式实现、实现反模式、验收清单。 |
