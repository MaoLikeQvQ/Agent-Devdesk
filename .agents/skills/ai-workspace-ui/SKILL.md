---
name: ai-workspace-ui
description: 开发、调整或审查 Agent-Devdesk 的 React 工作台界面时使用，覆盖会话、任务、预览和设置的组件复用、主题与交互验证。
license: Apache-2.0
metadata:
  project: Agent-Devdesk
---

# 开发工作台界面

从用户正在操作的项目、任务和会话开始。确认查看对象、下一条消息的接收方和状态的证据。换肤时保持原有导航和交互，布局更改按需求单独验证。

1. 从仓库根目录运行只读检查，按需把 `--scope` 缩小到当前功能。输出是复核线索，不能直接当作缺陷清单。
   ```sh
   python3 -B .agents/skills/ai-workspace-ui/scripts/audit.py . --scope apps/web/src --token-file apps/web/src/styles/theme.css --limit 20
   ```
2. 按 [React 入口](references/react.md) 追踪操作、数据和事件。复用共享控件与语义变量，参考[视觉和交互规范](references/design-system.md)。参考色值与项目冲突时以当前主题为准。
3. 复现本次操作，检查键盘焦点、错误反馈及必要的草稿隔离。按[迁移与回归](references/migration.md)比较同一对象在浅色、深色和窄窗口的表现。按根目录 AGENTS.md 运行相关检查。分开报告静态扫描、浏览器和桌面端实测结果。
