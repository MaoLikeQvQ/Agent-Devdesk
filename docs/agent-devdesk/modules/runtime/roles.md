# 角色指令、技能与工具授权

[开发文档](../../README.md) · [角色规格](../../../../openspec/specs/agent-harness/spec.md) · [技能规格](../../../../openspec/specs/project-skills/spec.md)

在 Git 工程中，Harness 决定角色收到的运行指引和扩展，Skill 提供按需使用的工作方法，记忆提供可追溯的历史事实与约定。服务根据当前角色、执行阶段、工程和路径核验操作。修改指令、技能或记忆都不能单独授予合入权限。

## 谁负责什么

| 角色 | 默认入口 | 关键边界 |
| --- | --- | --- |
| [Main](../../../../apps/service/src/engine-harness/main/instructions.md) | 澄清需求、调查、制作原型与待审计划 | 只允许写入获准的草稿和原型范围。可分派[只读调查](../../collaboration.md)。创建正式任务仍需用户确认 |
| [TaskLead](../../../../apps/service/src/engine-harness/task-lead/instructions.md) | 维护清单、组织实施、检查、退改和交付 | 团队任务按需分工，小任务独立执行。用户审批与程序校验见[交付](../tasks/review.md) |
| [Worker](../../../../apps/service/src/engine-harness/worker/instructions.md) | 按分工实施并交回结果 | 在同一任务工作树内按授权路径工作。验收阶段的临时只读复核另有限制 |
| 临时调查员 | [调查执行器](../../../../apps/service/src/engine/investigation.ts) | 独立上下文，复用本轮 Main 模型连接。隔离加载，不继承常规角色主包、技能和整段对话 |

## 为什么选择了技能却没生效

按以下顺序检查，优先找本次调用的证据。

1. **发现与选择**。从[全局与项目资源](../../../../apps/service/src/engine/agent-resources.ts)核对自管副本或外部目录、技能 ID、实际来源和可用状态。全局发现和加载后，还要检查工程「运行设置 → 角色与技能」分配。区分[本仓库的开发技能与产品技能](../../skills.md)。
2. **解析与装载**。[AgentFactory](../../../../apps/service/src/engine/agents.ts)按角色解析主包及补充包。普通角色的主包须提供可加载扩展，否则报 `HARNESS_LOAD_FAILED`。主包替换后核对自主调查等默认指引是否仍在。技能加载按本次已选列表限制，选中主包不代表可自动使用包内所有技能。
3. **运行中变更**。检查当前实例是否仍忙。资源使用期间某些编辑会被拒绝。角色资源变更后在空闲调用边界核对重建结果。工作台提供的角色工具权限及 Worker 并发在工程启动时读取，两者有不同生效时机。
4. **正文与工具**。核对本次提示注入或成功读取所选 `SKILL.md` 的记录。索引中显示名称只能证明可发现。读取成功后，还须核对输出和具体动作。文件操作受[工作区策略](../../../../apps/service/src/engine/workspace-policy.ts)约束，命令、第三方包和扩展仍可能以本机用户权限运行。
5. **结果**。从[任务监控](../tasks/monitoring.md)关联执行 ID、技能使用记录与检查。若期望跨会话保留用户纠正，另查[自动学习](../memory/extraction.md)。

## 回归

```sh
pnpm --filter @agent-devdesk/service exec vitest run --maxWorkers=2 \
  tests/agent-resources-runtime.test.ts tests/skill-usage.test.ts
```

在隔离的 A、B 两个项目创建同名但内容可辨的技能，仅给 A 的 Worker 分配。验证 A 的实际读取来源、B 的不可见性、忙时更改被阻止、取消后资源可释放。对替换过的主包，另用[角色基准](../../../../apps/service/benchmarks/harness/README.md)比较真实任务表现。真实连接会产生用量。
