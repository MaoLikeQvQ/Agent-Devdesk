---
name: openspec-verify-change
description: TaskLead 和只读 Worker 对照已确认需求、归档规格、候选实现和当轮检查核验交付证据。
license: MIT
metadata:
  author: openspec
---

# 核验候选与规格

使用本轮目标、候选提交、归档路径和验收证据。核实检查对应当前候选、提案版本及验收批次。缺少依据时明确指出。保持仓库只读，不执行命令、不改清单、不归档或合入。

1. **完整性**。从归档中读取适用工件和清单，按验收要求找到入口、实现、测试和交付物。标出未完成条目、缺失要求和未经验证的场景。不要把可选工件当成硬性要求。
2. **正确性**。对每个场景沿 WHEN 到 THEN 核对调用链、状态更新、错误处理及实际检查输出。区分代码可见行为、模拟测试、真实浏览器操作和模型自述。不能用勾选状态或 Worker 报告替代运行证据。
3. **一致性**。比较设计约束、增量与同步后的正式规格、实现和现有项目惯例。核对改名、删除、兼容与失败恢复是否符合已确认边界。区分影响交付的问题和非阻塞建议。
4. 必需行为不符或缺少必需证据时报告阻塞，给出具体场景、文件位置或失败现象及最小复验步骤。全部必需条件有依据才可通过，说明实际覆盖。可选建议不单独阻断通过。

只读 Worker 最后单独调用 `submit_work_item_result`，只传 `status`（`completed`、`blocked` 或 `failed`）和非空的 `summary`，列出发现、证据和未验证项。候选验收时，`web` 需测试和浏览器断言通过，`non_application` 需测试通过。仅由 TaskLead 在核实最新成功回执后调用 `submit_delivery`。原样传入 `candidateSha`、`verificationId`，提供摘要 `summary`、实际使用方法 `usage`、限制列表 `limitations` 和未验证项列表 `unverified`，空列表填 `[]`。在 `evidence` 中至少列一项，按 `evidenceRefs` 填写 `kind`、`title`、`description`，检查用 `checkRef`，文件用 `materialRef`。不得自造引用或引用源码预检。

提交报告后结束本轮，服务按任务授权自动合入或等待人工确认。新策略任务合入后由服务独立复验。仅在该阶段提供 `finish_task` 且正式复验证据充分时，提交非空 `summary`。复验失败保留合入结果，只能重新正式复验。

本版为 Agent-Devdesk 适配稿。仅使用本轮授权的工具和目录，upstream 原稿只供溯源。
