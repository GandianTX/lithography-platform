<!-- docs/ui-design/colors.md -->

# 颜色规则

本项目的颜色规则用于防止页面、组件和 AI 生成代码把局部色值散落到代码里。

## 决定权

颜色语义只来自以下位置：

- Ant Design `ConfigProvider` token：正式业务 UI、状态色、链接、焦点、背景、边框。
- `src/index.css` 的全局语义 CSS 变量：Tailwind v4 `@theme inline` 别名、AI 区域少量专用变量、层级和布局变量。
- Ant Design 组件 API：`type`、`danger`、`color`、`status` 等明确语义状态。

页面、feature、lab、sandbox 和普通 shared 组件不直接发明颜色。

## Ant Design CSS 变量继承

Ant Design 的 CSS 变量不是天然全局变量。开启 `theme.cssVar` 后，变量会绑定到对应的
cssVar class 选择器上；如果原生 DOM wrapper 不在这个 class 覆盖范围内，`var(--ant-color-*)`
可能解析失败，相关 `border`、`background`、`color` 声明会整条失效。

当前项目的固定约定：

- `src/app/theme/index.ts` 设置 `cssVar.key = 'app-theme'`
- `src/app/layout/app-layout.tsx` 在 `app-shell` 上挂载同名 `app-theme` class
- 页面级原生 wrapper 只有位于 `app-shell app-theme` 下，才可以直接消费 `--ant-color-*`

不要在局部组件里手动复制 `app-theme` class。若发现原生 wrapper 上的 token 样式不可见，先检查
cssVar class 是否挂在上层壳层和实际运行页面中，而不是先加硬色值、fallback 色值或临时装饰色。

## 硬色值边界

十六进制、`rgb()`、`rgba()`、`hsl()`、`hsla()` 只允许出现在受控位置：

- `src/app/theme/index.ts` 中的 Ant Design token 声明。
- `src/index.css` 中少数已文档化的全局颜色 token。
- `public/` 下的品牌图片和图标资源。

除此之外，新增代码应使用：

- `var(--ant-color-*)`
- `var(--color-*)`
- Tailwind 语义类，如 `text-text-secondary`、`border-border`、`bg-bg-container`
- 基于既有 token 的 `color-mix()`

不要在局部 CSS、JSX `className`、inline style 或组件封装里写临时色值。

## AI 强调色

AI 强调色由 `--color-ai-accent` 及其派生变量承载，当前只服务于 AI 入口、AI sidecar 和 AI 交互区。

它不进入 Ant Design `colorPrimary`，也不用于普通页面标题、普通正文、普通导航或非 AI 业务按钮。允许用途：

- AI 图标、入口按钮和专用提示符号
- AI 区域边框、浅背景、focus outline
- 大号标签或标题级强调，且不是唯一信息载体

AI 区域的小号说明文字仍使用 `--ant-color-text`、`--ant-color-text-secondary` 或对应语义变量。

AI 诊断 Canvas 的 `--ai-geo-diagnostic-label-bg`、`--ai-geo-diagnostic-label-text`
和 `--ai-geo-diagnostic-verified` 分别用于模型标签底色、文字和已核实正常的路径。
集中登记保留离线小样验收过的颜色，只用于 Canvas，不用于业务表单。

## 状态色

错误、警告、成功、信息状态优先使用 Ant Design 的 `Alert`、`Result`、`Tag`、`Badge`、`message`、`Form.Item status` 等组件语义。

需要自定义状态视觉时，优先使用 Ant Design token，例如：

- `--ant-color-error`
- `--ant-color-warning`
- `--ant-color-success`
- `--ant-color-info`
- `--ant-color-border-secondary`
- `--ant-color-fill-secondary`

状态色进入容器时应降低声量，优先用小标签、状态点、细边框或低占比 `color-mix()`，不要整块铺色。

## 深色模式

深色模式由 Ant Design `darkAlgorithm` 与根节点 `.dark` 共同承担。

局部组件不写另一套硬编码暗色值；需要深色适配时，优先消费会随主题变化的 token 或在 `src/index.css` 中补全语义变量。

## 检查

`npm run lint` 会运行：

- ESLint 中的 JSX `className` 魔法色检查
- `scripts/lint-colors.mjs` 中的 CSS / TS / TSX 硬色值检查
- `scripts/lint-z-index.mjs` 中的层级检查

如果确实需要新增全局颜色 token，先更新本文件，再把色值放到 `src/app/theme/index.ts` 或 `src/index.css` 的受控 token 区域。

## 2026-12-01 紫青成品基准

本次美化目标由用户指定的《12月1日最新main紫青成品演示.html》（SHA-256 `6cc556ae…c830ac6`）确定，最终生效选项为「美化后 / 参考 03 · KnowDesk 细化 / 首选 · 分组列表 / 紫青 / 页面与界面动效开启」。基准色为深海军蓝 `#0A2540`、紫 `#635BFF`、青 `#00D4FF`、浅背景 `#F6F9FC`；实际取值以计算样式为准，不机械铺满四色。

新增受控 token 集中在 `src/index.css` 的「2026-12-01 紫青成品视觉基准」段：

- `--demo-*`：Demo 根样式中的紫青语义变量；`--kdm-*`：KnowDesk 细化动效与文字变量；`--polish-*`：本项目补充的中性色、阴影与状态变量。
- `--status-ok-*`、`colorSuccess`、`colorSuccessBg` 改为蓝紫语义，不再用绿色表达成功/启用；警告仍为琥珀色，错误仍为红色，并同时保留文字或图标。
- 主按钮 10px、卡片 18px、紧凑控件 10px，对应 AntD `theme.token.borderRadius*`，旧 8px/6px 规则仅保留在历史 V44 基线文档中，不作为本次验收值。
- 2026-12-04 第六轮 Q02 实测补充：普通表格表头首格左上圆角为 14px（Demo 计算值 `14px 0px 0px`），由 `frontend/src/index.css` 的 `.app-main .ant-table .ant-table-thead > tr > th:first-child` 单独收窄覆盖 `borderRadiusLG=18px`；卡片 18px 与资料库紧凑表首末表头 0px 不随之改变，三者不可混为一项。
- 背景图来自用户提供的 Demo，已本地化为 `public/brand/lithography-wafer.webp` 与 `public/brand/lithography-brand.webp`（WebP 压缩，43KB / 22KB）；不把 Demo 的 8.8MB 单文件、模拟数据或演示脚本带入产品。2026-12-02 第三轮进一步从品牌背景中移除素材自带的静态 LF 徽章，只保留 DOM 中的真实 `.brand-mark`，背景保留 Demo 波形/线路与右侧可操作折叠按钮空间。

新增颜色必须先在本文档登记，再写入 `src/index.css` 的受控 token 区和 `scripts/lint-colors.mjs` 白名单；组件侧只消费变量与 `color-mix()`。

2026-12-02 第三轮登记 `--demo-brand-text: #4334a9` 与 `--demo-brand-subtext: #43576f`：分别对应 Demo 品牌区主名称和英文辅行文字（1920/M 实测 `rgb(67,52,169)` / `rgb(67,87,111)`）；仅用于侧栏品牌文字，不替代主按钮紫色。
2026-12-02 第三轮登记 `--polish-scope-note-bg: #eef4f6`：用于历史维修记录基本信息的规则说明提示（Demo 实测背景 `rgb(238,244,246)`、左侧 3px 主题紫线、16px 正文色 `--polish-ink`）。它只服务独立规则/范围说明，不用于字段值、必填标记、校验错误、警告或空态。

同轮登记 `--polish-rule-text: #4a6373`：Demo 报修表单字段规则与整表规则提示文字色；仅用于规则说明，不用于错误、警告、空态或字段值。

2026-12-06 登记 `--demo-cyan: #67e8f9`：Demo 品牌区底部折线遮罩层的渐变末端色（`linear-gradient(110deg, --demo-accent, --demo-cyan)`，`opacity .65`）。仅用于侧栏品牌区折线与点阵装饰，不用于按钮、文字、边框或任何状态语义。

2026-12-06 品牌底图素材变更：品牌区底图改用 `public/brand/lithography-brand-bg.webp`（由 Demo 内嵌源图按其 `viewBox="60 50 1850 650"` 裁切的 1850×650 等价位图，77KB）与 `public/brand/lithography-brand-polyline.svg`（折线/点阵遮罩）；原 `public/brand/lithography-brand.webp`（整张 2032×774）保留但不再作为品牌区底图消费。Demo 展开态品牌区的 DOM 徽章实测为 `opacity:0`（标识由底图内烘焙的 LF 徽章承担），折叠态才显示 DOM 徽章，产品按同一口径处理。

## 2026-12-05 第八轮 S04 可访问性对比度收敛

浏览器逐节点合成实测发现旧弱化文字在白底仅 2.45–3.35:1，警告 Tag 前景 2.76:1，成功 Tag/状态胶囊前景 4.14:1，均低于小号文本 4.5:1。按 WCAG AA 收紧既有语义 token，不改状态含义，也不引入绿色：

- `--empty-text`、`--kb-text-faint` 从 `#94a3b8` 改为 `#5b6478`，用于空/加载说明、三级文字与紧凑知识库小字；白底 5.93:1、`#f8fafc` 底 5.67:1。
- `--status-ok-text` 从紫青混合值改为 `#5046e5`，成功/启用仍为蓝紫且保留文字或图标；`#f0efff` 底 5.52:1。
- AntD `colorTextTertiary: #5b6478`、`colorWarningText: #92400e`、`colorSuccessText: #5046e5`；警告仍为琥珀、错误仍为红色，禁用态豁免不外推。
- `--status-warn-text` 消费 `--ant-color-warning-text`，404/受限页状态标题与警告胶囊不再用低对比琥珀；`ErrorBlock` 的中性/警告色改消费三级文字与警告文本 token。
- `colorLink: #5046e5`：链接在 `#f8fafc` 底由 4.49:1 提升到 6.0:1，主按钮紫 `#635bff` 不变。
- `colorTextPlaceholder: #5b6478`：Select/Input 占位文字由 quaternary 1.83:1 提升到 5.93:1；真实输入值语义不变。
- 客户工作台申请编号 `.activity-item-code` 回归使用 `--ant-color-primary-active`，`--demo-accent` 仅保留按钮底色与装饰图形；`#f5f8fa` 底对比度 4.4:1 → 6.0:1。
- 分页页码与激活 Tab 文字同样使用 `--ant-color-primary-active`，避免 `#635bff` 在 `#f8fafc` 底仅 4.29–4.4:1；选中态语义与位置不变。
- `.ant-tag-green` 填充态背景统一 `--status-ok-bg`、前景 `--status-ok-text`；不再出现 AntD 默认浅绿色成功 Tag，整体状态语义仍为蓝紫。
