---
name: openspec-sync-specs
description: 用户明确需要将 Agent-Devdesk 活动变更的增量规格同步到正式规格，同时保留该变更时使用。
license: MIT
metadata:
  project: Agent-Devdesk
---

# 单独同步正式规格

从仓库根目录运行 `apps/service/node_modules/.bin/openspec status --change "<name>" --json` 和 `apps/service/node_modules/.bin/openspec validate "<name>" --type change --strict`。先检查其他活动变更是否修改同一需求。仅要求预览时列出差异并保持只读。

将 `openspec/changes/<name>/specs/<能力路径>/spec.md` 与 `openspec/specs/<能力路径>/spec.md` 逐一比对。保留嵌套目录，按需求标题和实际语义合并到正式规格。

- 新增时补入完整需求及场景，新能力补齐 Purpose 和 Requirements。已存在相同内容时跳过。
- 改名时匹配旧名和目标名，再处理同一需求的修改。修改时保留仍有效的场景和无关需求。
- 删除只针对明确移除的需求。若存在重名、目标漂移或并行修改冲突，先解决歧义，避免覆盖。

运行 `apps/service/node_modules/.bin/openspec validate --specs --strict`，复查正式规格差异和重复执行是否会产生额外修改。报告同步范围，保留变更目录及增量文件。
