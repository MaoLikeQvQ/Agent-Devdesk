---
name: openspec-verify-change
description: 只读核对 Agent-Devdesk 的实现与 OpenSpec 提案、设计、需求场景和任务清单是否一致，定位缺失证据。
license: MIT
metadata:
  project: Agent-Devdesk
---

# 核对实现与规格

在仓库根目录执行以下检查，用活动变更名替换 `<name>`。若指定的是历史归档，直接读对应归档和当时的实现证据，不把当前分支的结果当作历史结论。

```sh
apps/service/node_modules/.bin/openspec status --change "<name>" --json
apps/service/node_modules/.bin/openspec instructions apply --change "<name>" --json
apps/service/node_modules/.bin/openspec validate "<name>" --type change --strict
```

- 完整性。逐项核对任务、增量需求与实际改动，标出遗漏和未完成项。
- 正确性。按每个场景追踪入口、条件、预期与失败路径。结合 [devdesk-review](../devdesk-review/SKILL.md) 核对关键调用链，按范围运行可隔离的检查。
- 一致性。检查设计约束、正式规格、共享契约与实际行为是否冲突。区分 CLI 校验通过、测试覆盖和真实浏览器或桌面验证。

按严重程度列出问题、文件位置、复现条件与建议。缺乏证据时明确标注。只做验证时保留代码、勾选状态和归档目录原样。
