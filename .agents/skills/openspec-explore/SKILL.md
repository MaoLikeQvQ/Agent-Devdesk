---
name: openspec-explore
description: 在 Agent-Devdesk 仓库只读探索功能需求、排查问题或比较方案。用于 OpenSpec 探索阶段，可在没有提案时使用。
license: MIT
metadata:
  project: Agent-Devdesk
---

# 探索需求

在仓库根目录运行 `apps/service/node_modules/.bin/openspec list --json` 和 `apps/service/node_modules/.bin/openspec list --specs`。结合相关的 `openspec/specs/`、已有变更和 `docs/agent-devdesk/` 阅读实现。没有正式规格时先从调用者、测试和现行文档确定基线。

沿一个可复现的用户操作追到界面、共享契约、服务端状态与持久化。涉及角色时区分开发工具、本产品的 Agent 和其管理的目标项目。对比各方案的业务影响、兼容性和可验证性。

给出已知事实、待确认的关键取舍、建议范围和验收场景。探索阶段保持只读。后续如需提案，按用户请求进入 `openspec-propose`。
