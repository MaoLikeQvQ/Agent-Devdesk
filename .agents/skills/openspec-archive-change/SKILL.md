---
name: openspec-archive-change
description: 用户要求归档 Agent-Devdesk 已完成的 OpenSpec 变更时，核实完成情况、正式规格同步和归档结果。
license: MIT
metadata:
  project: Agent-Devdesk
---

# 归档已完成变更

从仓库根目录确定活动变更并检查归档指引。

```sh
apps/service/node_modules/.bin/openspec list --json
apps/service/node_modules/.bin/openspec status --change "<name>" --json
apps/service/node_modules/.bin/openspec instructions archive --change "<name>" --json
apps/service/node_modules/.bin/openspec validate "<name>" --type change --strict
```

核对任务完成情况、验证证据、增量与正式规格的差异及目标归档目录。存在未完成任务、校验失败或冲突时说明具体影响，不强制绕过。用户只要求检查时不执行归档。

用户已授权归档并同步规格，且核对过具体差异后，执行 `apps/service/node_modules/.bin/openspec archive "<name>" --json --yes`。其中 `--yes` 确认 CLI 对正式规格的更新。若同步范围尚未确定，先列出受影响的规格。只有逐项确认增量已经完整同步时，才可追加 `--skip-specs` 避免重复应用。失败时检查实际文件状态再决定下一步。

核对归档实际路径、活动列表和正式规格，运行 `apps/service/node_modules/.bin/openspec validate --specs --strict`。报告结果，不附带提交或推送。
