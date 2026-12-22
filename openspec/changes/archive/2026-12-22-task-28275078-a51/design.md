## Context

`command-trace.tsx` 中的 `CommandTrace` 以 `.command-group` 渲染分组，`Command` 以 `.command-trace` 渲染独立和组内命令。二者共用 `ActivityDisclosure`。现有 `command-trace.css` 只在支持悬浮的设备上隐藏 `.command-list` 内折叠按钮的末尾 SVG，未覆盖分组和独立命令。

## Goals / Non-Goals

- 统一命令记录三种位置的箭头规则，保留按钮布局、焦点轮廓和原展开逻辑。
- 不修改共享折叠组件、普通工具记录、命令输出或复制操作。不依赖并行任务的实现或规格。

## Decisions

1. 在 `command-trace.css` 替换原组内限定规则。以 `.command-group` 和 `.command-trace` 的直属 `.activity-toggle` 为目标，仅在 `aria-expanded=false` 且按钮自身既非 `:hover` 也非 `:focus-visible` 时，将直属 `.activity-chevron` 的透明度设为零。其余状态沿用默认可见样式和旋转。无需新增 React 状态，也不以父容器悬浮或焦点推断子项状态。
2. 按箭头类名定位而非 SVG 顺序，保留终端图标和箭头占位。折叠规则不依赖设备是否支持悬浮，键盘聚焦可独立触发；无悬浮输入仍可点击完整标题展开。
3. 不改 `firstOpen`、`autoOpen` 和 `manual ?? autoOpen`。由实际展开状态驱动箭头，不以命令状态或列表长度另行决定显隐。

## Risks / Trade-offs

- 触屏用户没有悬浮提示，保留完整按钮热区及展开后的箭头。若发生图标误隐藏、层级联动或成组后状态丢失，先核对按钮层级、计算样式与 `aria-expanded`，回退命令局部样式即可隔离问题，不改共享状态机补偿。

## 验收说明（Web）

候选预览可用后，在浏览器打开含独立命令和多条命令的会话。分别对独立命令、组标题和组内命令执行悬浮、移出、Tab 聚焦、移焦、展开、再折叠。核对折叠时仅目标按钮在悬浮或键盘聚焦时显示箭头，展开移焦后仍显示，兄弟项互不影响，文字不跳动。

分别在首条命令展开和收起时追加第二条，核对仅前者自动展开组和首条；手动收起组后追加第三条应保持收起。合入后在相同会话条件下复验上述流程，覆盖浅色、深色与窄窗口，并确认普通工具记录未受命令样式影响。
