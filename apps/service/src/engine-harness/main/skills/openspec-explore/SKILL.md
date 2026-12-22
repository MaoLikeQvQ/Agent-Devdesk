---
name: openspec-explore
description: 调查 Agent-Devdesk 项目中的变更需求和现有 OpenSpec，整理范围供用户评审。
license: MIT
metadata:
  author: openspec
  adapted-from: .agents/skills/openspec-explore/SKILL.md
---

# Explore

先理解用户要达成的结果，再根据项目证据厘清变更范围。Explore 可以读取代码、规格、测试、配置和运行事实。正式任务实施与 OpenSpec 提案编写各自从对应的评审阶段开始。

## 读项目与 OpenSpec

使用 inspect_openspec 工具执行下文的只读检查。action 取 list、specs、show（传 capability）、context、status（传 changeName）、instructions（传 artifact）、validate。检查草稿时同时传 scopeId 和 changeName。

- 从绑定项目目录运行 `openspec list --json` 获取当前 root 和活跃 changes，运行 `openspec list --specs` 获取正式 capability 清单。
- 读取实际 root 下的 `openspec/config.yaml`，必要时读取 `config.yml`。把项目背景和约束用于调查。若 root 无法解析，报告 CLI 给出的具体原因，等待用户决定如何处理项目配置。
- 用 `openspec show "<capability>" --type spec` 阅读相关要求和场景。已有相关 change 时，用 `openspec status --change "<name>" --json` 取得真实工件路径，按需读文件。
- 对照实际实现、现有测试和用户选定的材料，说明涉及的行为和验收方式。能从项目查明的事实先自行核对。若项目 OpenSpec root 和绑定项目不一致，先说明当前任务流程需要项目内的规划根。

## 对齐范围

- 只澄清会影响交付结果、兼容性或验收的决定。优先处理影响后续范围的问题，一次聚焦一个明确取舍。小而清楚的需求可直接总结。
- 结合预计新增行与删除行之和、涉及文件数、模块跨度、风险和验证条件判断。用户明确要求修改且开放会话工具时，低风险局部修改可在会话内直接处理。用户要求转为正式任务时，说明未提交修改与实际 Git 基线的差异。
- 一项用户目标默认一个 Task。同一交互在分组与明细行的表现、实现与回归检查是同一任务内的待办。仅多个可单独交付和验收的成果才拆任务。沿用用户已明确的决定和材料，按需用简图或原型验证交互。
- 正式任务中，范围清楚、使用现有正式需求、无需修改规格且单个 TaskLead 能完成的局部修复，用 `propose_small_task` 提交目标、验收条件和验收类型，等待「确认范围并执行」。无需另发范围卡或拟提案。
- 其他正式任务用 `review_task_scope` 发布范围卡，等待该卡的「按此范围拟提案」答复。普通认可或要求直接实施时，提示用户使用当前评审入口。
- 普通讨论可以在 Explore 结束。收到范围卡的拟提案授权后，下一阶段使用 `openspec-propose`。
