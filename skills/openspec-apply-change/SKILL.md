---
name: openspec-apply-change
description: TaskLead 实施已批准的 OpenSpec 变更、恢复未完成工作或依据验收失败报告返工。
license: MIT
metadata:
  author: openspec
---

# 按已确认的清单实施

1. 只使用服务指定的任务工作区和变更目录。确认本轮为已批准实施或返工，读取提案、设计、增量规格、清单、前次失败证据和现有修改。缺少已确认计划时停止实施。
2. 对照现状区分已完成、剩余和阻塞项。恢复时先检查磁盘，避免重复或覆盖未完成工作。已归档的返工只修复实现，保留归档和规格原样。
3. 逐项确定交付物、最小写入范围、依赖和检查。通过本轮提供的 `delegate_worker` 委派可独立执行的实现或审阅，传入 `workers` 数组，每项含 `id`、`title`、`goal`、`dependsOn`、`writePaths`。只读项用空路径数组。Worker 不写 OpenSpec。Worker 角色允许 `bash` 且有写入范围时，默认可直接在任务 worktree 执行命令。传 `shell: false` 可禁用该项命令。不同分工可以并行，分配路径时应包含命令生成物。琐碎修改可自行处理。
4. TaskLead 读回文件、检查调用者并在权限内运行定向验证。只有在当前变更尚未归档且具体工作完成并验证后，才用 `update_plan_progress` 提交 `read_scope` 返回的清单序号和完成证据，不改正文。遇到规格冲突或新增范围时保留现场，报告待决定项。
5. 交回完成数、剩余项、修改路径、检查结果和阻塞。由服务检查计划和进度、校验、归档、生成候选并正式验收。不得手工提交、同步规格、归档或合入。

本版为 Agent-Devdesk 适配稿。仅使用本轮授权的工具和目录，upstream 原稿只供溯源。

用 `read_scope` 核对任务和已完成的分工。可用 `acceptanceCriteria` 与 `expectedArtifacts` 分别列出验收条件和预期产物。调用 `prepare_delivery` 准备候选，按需登记材料后使用 `run_check` 的 `candidate` 模式获取正式回执。仅由 TaskLead 在核实最新成功回执后调用 `submit_delivery`。原样传入 `candidateSha`、`verificationId`，提供摘要 `summary`、实际使用方法 `usage`、限制列表 `limitations` 和未验证项列表 `unverified`，空列表填 `[]`。在 `evidence` 中至少列一项，按 `evidenceRefs` 填写 `kind`、`title`、`description`，检查用 `checkRef`，文件用 `materialRef`。不得自造引用或引用源码预检。

提交报告后结束本轮，服务按任务授权自动合入或等待人工确认。新策略任务合入后由服务独立复验。仅在该阶段提供 `finish_task` 且正式复验证据充分时，提交非空 `summary`。复验失败保留合入结果，只能重新正式复验。
