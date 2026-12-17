# 仓库开发技能与工作台内置技能

以下路径均相对仓库根目录。Agent-Devdesk 的可选技能库入口为 `skills/<名称>/SKILL.md`。技能只提供操作指导，不授予工具、目录、任务审批或合入权限。

## 仓库开发技能

在 Agent-Devdesk 仓库中，开发工具从 [`.agents/skills/`](../../.agents/skills/) 发现九个独立目录，涵盖 UI 规范、OpenSpec 工作流以及本项目的 [devdesk-review](../../.agents/skills/devdesk-review/SKILL.md)。开发技能与产品的同名技能分开维护，修改其中一份不会改变另一份。已打开的会话可能需要重新加载技能。

| 开发任务 | 仓库技能 |
| --- | --- |
| 工作台界面设计、实施与审查 | [ai-workspace-ui](../../.agents/skills/ai-workspace-ui/SKILL.md) |
| 只读探索需求或排查问题 | [openspec-explore](../../.agents/skills/openspec-explore/SKILL.md) |
| 创建提案或修订已有计划 | [openspec-propose](../../.agents/skills/openspec-propose/SKILL.md)、[openspec-update-change](../../.agents/skills/openspec-update-change/SKILL.md) |
| 按计划实施、核对实现 | [openspec-apply-change](../../.agents/skills/openspec-apply-change/SKILL.md)、[openspec-verify-change](../../.agents/skills/openspec-verify-change/SKILL.md) |
| 单独同步正式规格或归档变更 | [openspec-sync-specs](../../.agents/skills/openspec-sync-specs/SKILL.md)、[openspec-archive-change](../../.agents/skills/openspec-archive-change/SKILL.md) |

安装工作区依赖后，在仓库根目录执行 `apps/service/node_modules/.bin/openspec list --json` 可核对当前根目录和活动变更。项目使用 [spec-driven 配置](../../openspec/config.yaml)。例如，在开发工具中输入「$openspec-explore 梳理切换项目时如何隔离会话草稿」即可只读调查。

UI 开发技能提供审计脚本、设计规范、参考令牌与 React 适配指南。七个 OpenSpec 开发技能按阶段划分，调用服务依赖中的 OpenSpec 2.0.0，无需运行工作台或分配产品角色。

## 默认 Main 的工作流程

[内置 Main 主包](../../apps/service/src/harness/main/) 单独维护 [Explore](../../apps/service/src/harness/main/skills/openspec-explore/SKILL.md) 和 [Propose](../../apps/service/src/harness/main/skills/openspec-propose/SKILL.md)，配合本项目的范围卡、规划目录和校验流程使用。服务构建复制到 `dist/harness/main/skills`。默认 Main 按阶段获得对应文件路径，不依赖下方的可选库。详见[阶段说明及外部技能](resources.md#默认-main-的阶段技能)。

## 工作台内置技能

- 在工作台进入「工作区设置 → 本地技能 → 内置技能库」。可以单独导入，也可以导入全部缺少的技能。相同名称的已有版本不会被覆盖。服务构建把允许清单中的内置技能复制到 `apps/service/dist/skills`。
- 在「Agent Harness」中选择项目与角色，勾选并保存。主会话可用 `$openspec-explore` 引用已分配的技能，也可让模型自行选择是否读取。工作台按分配结果加载，编辑工作台副本不会修改仓库源文件。请先审阅技能与附带脚本，导入动作本身不会执行脚本。
- 五个 `devdesk-*` 技能提供角色通用流程；针对具体工件或 UI 工作再选下列技能。选择技能时以当前实际阶段为准，无须对所有角色同时启用全部技能。

### 角色与行为说明

| 技能 | 建议角色和阶段 | 在 Agent-Devdesk 中的行为 |
| --- | --- | --- |
| `ai-workspace-ui` | Main 调研、TaskLead 实施、Worker 限定路径修改或审阅 | 包含五份参考资料和标准库审计脚本。以目标项目的技术栈、主题和组件为准。无命令权限时直接核对源文件 |
| `openspec-explore` | Main 讨论 | 只读调查，在本轮开放时用 `review_task_scope` 提交范围卡，等待用户确认 |
| `openspec-propose` | Main 拟提案或任务重新规划 | 服务准备变更与状态，Main 只在指定目录编写工件，服务校验后进入评审 |
| `openspec-update-change` | 获准修订提案的 Main | 只改已有规划工件。已批准或已归档的计划不能原地改写，目标改变走重新评审流程 |
| `openspec-apply-change` | TaskLead 已批准实施或返工 | 按依赖分派和集成。未归档时仅勾选已验证的待办，归档后返工保持规格不变 |
| `openspec-sync-specs` | TaskLead 归档前后、只读 Worker 复核 | 只读核对完整能力路径、增删改名和场景。正式规格由服务调用 OpenSpec 归档流程同步 |
| `openspec-archive-change` | TaskLead 归档前预检或中断诊断 | 核查计划、清单和规格差异，不移动目录、不手动归档或提交 |
| `openspec-verify-change` | TaskLead、只读 Worker | 对同一候选和验收批次核查完整性、正确性和一致性，由 TaskLead 使用最新成功回执提交交付报告 |

服务流程以 `apps/service/src/workflow/discussions.ts`、`workflow.ts` 和 `proposals.ts` 为准。不会要求只读角色安装或执行 CLI。服务负责严格校验、核查已确认版本和清单、执行归档、生成候选与组织验收。通过验收后仍需用户确认合入。

### 许可和本地抽查

七个 OpenSpec 技能附带 `LICENSE-OpenSpec`（MIT，来自 `@fission-ai/openspec` 2.0.0，版权归 2024 OpenSpec Contributors）。

在仓库根目录可以用 Python 3.9 及以上执行只读抽查。

```sh
python3 -B skills/ai-workspace-ui/scripts/audit.py . --scope apps/web/src --token-file apps/web/src/styles/theme.css --limit 2
```

脚本只做本地文本扫描。默认成功退出表示完成扫描，匹配行供人工复核。视觉一致性、浏览器操作和模型自主选用技能需要另行验证。
