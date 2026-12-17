---
name: openspec-update-change
description: 根据新决定修改 Agent-Devdesk 现有的 OpenSpec 活动提案并同步受影响的设计、增量规格与任务。
license: MIT
metadata:
  project: Agent-Devdesk
---

# 修订已有开发计划

在仓库根目录用 `apps/service/node_modules/.bin/openspec list --json` 定位活动变更。名称不明确时根据上下文区分，无法唯一确定时再询问。保留归档历史，已归档需求的后续变化另拟提案。

1. 运行 `apps/service/node_modules/.bin/openspec status --change "<name>" --json`，读已有工件和对应正式规格。把新决定映射到受影响的需求、接口、验收场景和任务。
2. 对相关工件执行 `apps/service/node_modules/.bin/openspec instructions "<artifact-id>" --change "<name>" --json`，按依赖顺序修订，保留无关内容和实际完成记录。若验收标准变化，为尚未证明的部分补充待办。
3. 运行 `apps/service/node_modules/.bin/openspec validate "<name>" --type change --strict`，说明计划变化和对已实现工作的影响。本阶段仅修改计划工件。
