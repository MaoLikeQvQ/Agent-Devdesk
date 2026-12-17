---
name: openspec-apply-change
description: 在 Agent-Devdesk 仓库开始或继续实施一个已选定的 OpenSpec 变更，按实际验证结果更新待办。
license: MIT
metadata:
  project: Agent-Devdesk
---

# 实施开发变更

在仓库根目录核对当前变更和工作区。用 `apps/service/node_modules/.bin/openspec list --json` 消除名称歧义。依次读取状态与实施说明。

```sh
apps/service/node_modules/.bin/openspec status --change "<name>" --json
apps/service/node_modules/.bin/openspec instructions apply --change "<name>" --json
```

读取返回的上下文文件、进度、待办和指引。若被前置工件阻塞，指出具体缺口。若已完成，对照实际差异和验证证据复核，避免重复实施。

按依赖完成范围内的任务。前端查 `apps/web`，接口契约查 `packages/contracts`，状态和授权查 `apps/service`，桌面集成查 `apps/desktop`。涉及界面时使用本仓库 `ai-workspace-ui`。保留已有用户改动。

按根目录 AGENTS.md 和计划运行相关检查，只勾选已完成且有证据的任务。复查进度，报告修改范围、验证结果和未完成项。归档、提交或推送依用户授权另行执行。
