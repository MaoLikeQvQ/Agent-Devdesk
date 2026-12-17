---
name: openspec-propose
description: 为 Agent-Devdesk 自身新建 OpenSpec 变更提案，按项目 schema 编写需求、设计、增量规格和任务。
license: MIT
metadata:
  project: Agent-Devdesk
---

# 创建开发提案

从仓库根目录执行。用简短的 kebab-case 名称替换 `<name>`，先核对 `list` 返回的根目录和已有变更。已有同一提案需要修订时使用 `openspec-update-change`。

```sh
apps/service/node_modules/.bin/openspec list --json
apps/service/node_modules/.bin/openspec new change "<name>"
apps/service/node_modules/.bin/openspec status --change "<name>" --json
apps/service/node_modules/.bin/openspec instructions "<artifact-id>" --change "<name>" --json
```

按 status 的依赖顺序为每个就绪工件读取 instructions 和前置文件。在返回的输出路径写入内容，再复查 status。遵循模板、条件和项目规则，保留既有能力的完整相对路径。将可观察的行为及失败场景写进增量规格，把影响范围、实现取舍与可复现的检查分别落实到提案、设计和任务。

运行 `apps/service/node_modules/.bin/openspec validate "<name>" --type change --strict`，报告变更路径和仍需决定的事项。仅请求提案时止于规划，不改应用代码。
