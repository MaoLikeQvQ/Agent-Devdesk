# 任务开发 · 从提案到 Worker 分派

[开发文档](../../README.md) · [审查、回归与交付](review.md) · [任务运行时规格](../../../../openspec/specs/task-runtime/spec.md)

本文跟踪 Git 工程 `/api/v2/projects/:projectId`。排查原工作台 `/api` 时看[原有分工流程](../../orchestration.md)。排查 Main 在用户提问时自主发起的临时只读调查时看[调查与共享发现](../../collaboration.md)。调查组在当轮结束时清理，没有任务工作树，也不占正式 Worker 名额。

## 默认在当前分支协作

原工作台和 Git 工程都由 Main 处理项目主会话。普通咨询可以只读调查。用户明确要求修改后，Main 结合预计增删行数、文件数、涉及模块、风险和验证成本决定如何实施。日常开发、修复和联调直接在当前项目内进行。一个目标有多个步骤时优先用待办组织，只有能分别交付和验收的成果才拆成多个任务。

服务按本轮首次编辑前的实际文件内容核算新增行加删除行，同一文件只计一次。[范围检查](../../../../apps/service/src/workspace/session-policy.ts)在文件数量与改动量同时扩大时提示复核，不会按数量自动建任务。用户选择「转为隔离任务」后，Main 在原会话核对 Git 基线、待提交变更和已有检查。未提交的修改仍留在项目目录。

主会话默认「请求批准」。「帮我批准」自动处理低风险文本编辑和指定 Git 检查。「完全访问权限」在当前会话内直接执行修改、命令及受管项目启动，不给其他会话添加启动授权。命令以本机用户权限运行，可以访问项目外文件。正式任务的合入方式独立选择。

两套接口共用 [会话操作服务](../../../../apps/service/src/workspace/session-edits.ts)。在对应 API 前缀下，`GET /sessions/:id/edits` 读取权限、待批准操作和最近 100 轮记录，`POST` 处理模式、决定和撤销。`GET /sessions/:id/edits/diff` 按 `path` 和可选的 `runId` 读取本轮或累计补丁。快照限 512 KiB 以内的普通 UTF-8 文本，初始化时清理超过 30 天的记录。撤销前检查所有目标是否仍匹配，保留暂存区。命令额外写入的文件不在撤销范围内。

### 在一个工作区并行开发

输入框旁的「共享」和「隔离」控制本项目当前会话，独立于操作权限。只在会话空闲时切换。两套入口都通过 `POST /sessions/:id/edits` 提交 `{"action":"workspace","workspaceMode":"shared"}` 或 `isolated`。新会话及未设置的历史会话默认共享。未分组聊天没有项目写入权限。

- 在两个项目主会话分别开发不同模块，或由同一 Main 调用 [delegate_workspace_worker](../../../../apps/service/src/engine/workspace-workers.ts) 发出一批分工。每项填写短名 `name`、目标 `goal` 和具体文件 `paths`。同一项目同时最多 3 人，每批总计最多 60 个文件，最长 10 分钟。Main 等待本批结束后核对差异，处理接口冲突和验证。
- 成员使用 Worker 模型，仅有 Main 与 Worker 共同获准的项目文本读取和受限文件工具。每个人可以重读其他成员写入的最新内容。模型已读的旧上下文不会自动替换。主会话负责同步接口和决定。成员不能直接运行命令、操作 Git 或递归派发。
- [写入协调](../../../../apps/service/src/workspace/shared-workspace.ts)以真实路径为准。同一服务进程内，同文件占用至该轮结束，多个审批依次出现。分派后发现外部修改时停止覆盖。停止、失败或中断保留实际改动，撤销前核对分支和当前文件。编辑器、外部进程及完全访问下的自定义命令不受此写入协调约束。
- 共享开发按会话和用户消息记录分工、变更、分支和命令回执，不创建正式任务或自动提交。查看[共享检查的边界](review.md#共享工作区的检查)。需要独立版本、提案归档或正式合入时选择隔离。已有正式任务仍按原工作树和审批策略继续。

回归入口为 [跨会话保护测试](../../../../apps/service/test/shared-workspace.test.ts) 和 [双入口协作测试](../../../../apps/service/tests/workspace-workers.test.ts)。前者用临时 Git 仓库，后者通过真实 SDK 对接本机受控模型。

[真实模型协作验收](../memory/live-evaluation.md#共享工作区验收)另行验证两个成员的运行区间、实际写入、主会话统一测试及原有暂存内容。成员看到的修改范围统计覆盖整轮协作，检查自己负责的文件时无需把其他成员的计数当作越界。

## 隔离任务如何分派

Main 选择提案路径，用户确认是否实施。团队任务由 TaskLead 根据清单、依赖和文件归属提出分工，服务校验并调度。模型决定怎样拆分，服务控制哪些分工能同时运行。

| 路径 | 用户在主会话看到的操作 | 实施方式 |
| --- | --- | --- |
| 常规任务 | Main 用 `review_task_scope` 展示范围。用户确认拟提案后，Main 用 `prepare_task_plan` 准备隔离草稿，写好 OpenSpec 工件并通过 `propose_task` 发布快照。用户审阅后点「创建并执行」 | TaskLead 维护清单和交付，默认指令要求把应用和测试代码分派给 Worker。确认拟提案只允许准备计划 |
| 明确的小任务 | 局部修复且沿用正式需求时，Main 可用 `propose_small_task`。服务生成计划，用户核对范围、验收方式、目标分支和基线后点「确认范围并执行」 | `solo: true`，TaskLead 独立实施，不提供 `delegate_worker`。仍需正式检查和交付审批 |

两条路径在新建任务时都可选择「人工审批」或「自动审批并合入」。当前工作台默认选择人工审批。任务固化此策略，调整目标不会重选。两种策略都需要证据。验收类型 `web` 或 `non_application` 来自提案，与审批策略是两个字段。

[提案卡](../../../../apps/web/src/features/runtime/chat/cards.tsx) → [确认路由](../../../../apps/service/src/engine/routes.ts) `POST /sessions/:id/confirm` → [Runtime.confirm](../../../../apps/service/src/engine/runtime.ts)。服务检查原 Main 会话、待确认的 `proposalId`、范围或小任务基线、计划快照、所需角色模型和材料。拒绝不创建任务。确认成功后，每个 Task 有独立 Git 分支和工作树，安装已审计划，从 `goalRevision = 1`、`queued` 进入调度。创建失败先看原提案能否重试，避免另开重复任务。

## 怎样拆成可并行的工作

以修复「退款金额少了两个零」为例。假设接口单位已在提案中明确，页面和接口能分别用样例验证。下表只列分工的关键字段。

| 分工 ID | 实施目标 | dependencies | ownedPaths | 交回条件 |
| --- | --- | --- | --- | --- |
| `api` | 按约定返回整数分 | `[]` | `src/api/refund.ts` | 接口样例返回 1234 分 |
| `ui` | 页面从分换算为元 | `[]` | `src/ui/Refund.tsx` | 输入 1234，显示 12.34 元 |
| `flow` | 补充接口到页面的回归用例 | `["api","ui"]` | `tests/refund.spec.ts` | 真实入口跑通，并检查退款前后金额 |

接口和页面可并行。若页面必须先读到接口新增的类型，就给 `ui` 加上对 `api` 的依赖。若两者都要改共享类型文件，给该文件指定唯一负责人，或显式声明路径交叠。路径互斥保证写入顺序，业务前置关系仍须写入 `dependencies`。

[默认 TaskLead 指令](../../../../apps/service/src/engine-harness/task-lead/instructions.md)指导模型调用 `delegate_worker`。[调度器](../../../../apps/service/src/engine/worker-dispatch.ts)接受两种格式。

- 结构化分工顶层只传 `workItems`。每项写明 `id`、`name`、`objective`、`assignment`、`thinkingLevel`、`dependencies`、`ownedPaths`、`acceptanceCriteria` 和 `expectedArtifacts`。可用 `skillIds` 指定首轮需要的资料。只有一项但需要路径或依赖时，也放入数组。
- 简单单项直接传 `name`、`objective`、`assignment`、`thinkingLevel` 和可选的 `skillIds`。由服务生成 ID，独占执行。其他分工不能把这类 ID 作为结构化前置项。

## 从登记到结算

1. **登记**。服务检查重复 ID、依赖环、缺失前置与越界路径。依赖可跨批次引用同一 Task、同一目标版本已受理的结构化分工。回执 `accepted` 和 `assignmentIds` 仅说明已登记。
2. **调度**。每个任务有独立的 Worker 池，跨批次共享。工程启动时读取 Worker 配置，池支持 3 或 8 个槽位，未配置时默认 3 个。依赖全部成功、与在途路径无冲突且有空槽时，按受理顺序启动就绪项。等待依赖不占执行槽。上游失败、中断或取消会阻塞后继，其他分支可继续。
3. **执行**。Worker 有独立模型上下文，同一任务共用工作树。启动输入带本项要求、前置结果和相关材料。组内可发布发现和反例，按任务和目标版本隔离。TaskLead 可以提前看到写入线索，后继仍须等待正式结算。
4. **结算**。结构化 Worker 单独调用 `submit_work_item_result`，提交 `completed`、`failed` 或 `blocked` 以及非空 `summary`。未尝试工具时兼容符合相同结构的文本回报。服务核对执行身份、取消状态并完成清理后，才持久化结果、释放占用并调度后继。TaskLead 通过 `read_scope` 核对 `workItems`，逐项检查实际产物和测试，再更新 TODO。

**空路径数组表示独占执行，不能用于声明只读。** 绝对路径和上级目录会被拒绝。目录与子路径、大小写或 Unicode 等价路径按冲突处理，范围不确定时保守串行，启动前复查。工作台的[文件工具授权](../../../../apps/service/src/engine/workspace-policy.ts)还检查角色、工作树、写入范围和保留目录。授权 Shell 命令后，文件工具的路径检查无法约束命令内部的一切写入。验收阶段临时复核 Worker 另有只读限制。

## 分派卡住或中断时怎么查

先在任务详情打开「目标与清单」「团队与监控」「执行日志」。用 `taskId + goalRevision + workItemId` 定位分工，用执行 ID 区分同名成员。查看[团队视图](../../../../apps/web/src/features/runtime/task/team.tsx)、[持久化事件](../../../../apps/service/src/engine/store.ts)和[回报解析](../../../../apps/service/src/engine/work-item-result.ts)。

| 现象 | 核对与恢复 |
| --- | --- |
| 没看到 Worker | 先查是否为小任务，再查是否有分派回执。已登记但未启动时查依赖、路径占用和槽位，调度事件分别记录 `dependencies`、`path`、`slot` |
| 依赖失败或需要换人 | 先检查工作树中已留下的改动。撤销单项用 `cancel_work_item` 传分工 ID 和目标版本，等 `cancelling` 结算后再用新 ID 接手。已阻塞后继按新依赖重新安排，不能重用旧 ID |
| 需要用户补充或改变目标 | 目标内问题由 `ask_user` 按问题 ID 关联答复。改变目标或验收条件时由 `ask_main` 转回 Main 确认，核对原版本，停止旧执行并更新计划。新版本隔离旧分工、共享发现和交付凭据 |
| 任务暂停或重启 | 暂停时中止在途执行并等待清理。恢复时读取持久化结果，核对中断项与残留文件。暂停时正在待审的任务可恢复到待审。目标工件更新未完成时先由 Main 整理，已完成任务的后续修改另建任务 |

## 模块回归

从仓库根目录运行。第一组覆盖并行、依赖失败、跨批次引用、路径别名、撤销和结果归属，第二组覆盖确认去重、失败重试、审批策略及目标变更。

```sh
pnpm --filter @agent-devdesk/service exec vitest run --maxWorkers=2 \
  tests/worker-dispatch.test.ts tests/delivery-confirm-api.test.ts
```

做业务修改时再用临时工程回放上面的退款例子。观察两项独立工作是否重叠、`flow` 是否等到两项成功。让接口用例失败，再看页面项能否完成、`flow` 是否受阻。记录模型实际发出的分派和调度结果，分开判断拆分质量与调度正确性。下一步见[审查、回归与交付](review.md)。
