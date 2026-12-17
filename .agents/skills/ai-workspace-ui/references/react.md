# Agent-Devdesk 的 React 入口

以下路径相对 `apps/web/src/`，涵盖组件复用和交互验证方法。

- 从 `main.tsx` 进入 `features/workbench/workbench.tsx`。沿 `features/session`、`task-board`、`task-detail` 或 `settings` 的实际调用定位状态来源。切换项目和任务后，核对输入内容、发送目标及事件订阅是否仍对应同一对象。
- 在 `shared/ui/ui.tsx` 查找 Modal、Status、Loading、Empty 和 ErrorBox。使用 Radix Themes、Lucide 以及 `shared/ui/animate-ui/` 中已有的轻动画。保留键盘操作、弹层焦点恢复和减少动态效果偏好。
- 样式从 `styles/index.css` 进入，浅深色语义变量在 `styles/theme.css`。固定文案归入 `shared/i18n/zh-CN.ts`，保留用户文字、Agent 输出及原始日志。
- 请求沿 `shared/api/` 核对仓库的 `packages/contracts` 和 `apps/service/src/http`。状态与授权依服务端结果显示。原生行为再核对 `shared/platform/` 和 `apps/desktop/`。
