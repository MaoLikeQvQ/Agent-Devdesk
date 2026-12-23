# 04 正式任务怎样从提案走到交付

[总览](README.md) · [上一章](03-development.md) · [下一章](05-memory.md)

本章跟踪 Git 工程的 `/api/v2/projects/:projectId`。以[退款金额示例](../modules/tasks/dispatch.md)为例，要把 1234 分正确显示成 12.34 元，谁决定改哪些文件，谁验证页面，什么时候才算交付？

## 4.1 从 Main 进入正式任务

主会话默认共享当前工作区。选择隔离后，会话编辑工具拒绝直接改项目文件。**创建独立工作树的触发点是用户确认新任务提案。**

```mermaid
flowchart TD
    Main["用户向 Main 提出修改"] --> Mode{"开发方式"}
    Mode -->|共享| Edit["在当前分支编辑并检查"]
    Edit -->|本轮交回| Done["保留文件和会话记录"]
    Done -->|用户要求转为隔离任务| Base["重新核对 Git 基线和未提交修改"]
    Mode -->|隔离| Base
    Base --> Kind{"正式任务的范围"}
    Kind -->|常规任务| Scope["用户确认拟提案的范围"]
    Scope --> Plan["Main 准备 OpenSpec 草稿并发布快照"]
    Kind -->|沿用正式需求的小任务| Quick["服务生成单人计划和基线信息"]
    Plan --> Card["用户审阅提案并选择审批方式"]
    Quick --> Card
```

共享开发的文件留在原目录，转任务时不会自动搬入工作树。范围卡只授权拟提案。新任务卡还要确认实施。当前工作台默认选人工审批，用户也可授权候选通过检查后自动合入。

入口见[会话编辑服务](../../../apps/service/src/workspace/session-edits.ts)、[提案卡](../../../apps/web/src/features/runtime/chat/cards.tsx)和[提案与分派手册](../modules/tasks/dispatch.md)。

## 4.2 确认的是哪一份计划

提案卡通过 [`POST /sessions/:id/confirm`](../../../apps/service/src/engine/routes.ts) 传入提案 ID。[运行时](../../../apps/service/src/engine/runtime.ts) 的 `confirm` 将新任务和已有任务的目标变更分开处理。

```mermaid
flowchart TD
    Click["提交提案决定"] --> Current{"提案仍匹配原会话？"}
    Current -->|否| Refresh["拒绝旧请求，刷新提案"]
    Current -->|是| Action{"用户决定"}
    Action -->|拒绝| Back["清除待确认卡，返回讨论"]
    Action -->|确认修改目标| Change["核对目标版本，停止旧执行并更新计划"]
    Action -->|确认新任务| Check["核对范围或小任务基线、材料和角色模型"]
    Check --> Prepare["去重后准备任务分支和工作树"]
    Prepare --> Install{"快照安装成功且有效？"}
    Install -->|否| Retry["核对临时目录和原提案后再试"]
    Install -->|是| Save["保存任务、审批策略和验收类型"]
    Save --> Queue["目标版本从 1 开始，排队启动 TaskLead"]
    Change -->|更新完成| Continue["按新目标继续，沿用原审批策略"]
```

审批策略决定谁能批准。验收类型决定需要网页行为证据还是文件、命令证据。更改需求或验收标准要回到 Main 确认新目标。原目标内的修复可以在同一目标下产生新的交付版本。参见[确认与重试用例](../../../apps/service/tests/delivery-confirm-api.test.ts)。

## 4.3 TaskLead 如何拆分和复核

TaskLead 负责一个任务。团队内的 Worker 各自持有模型上下文，共用这个任务的工作树。任务之间使用不同工作树。

```mermaid
flowchart TD
    Lead["TaskLead 读取目标、验收条件和清单"] --> Solo{"单人小任务？"}
    Solo -->|是| Self["TaskLead 自行实施"]
    Solo -->|否| Split["按依赖和文件归属安排分工"]
    Split --> Pool["调度器分批启动 Worker"]
    Pool --> Results["收集各项结果、改动和检查记录"]
    Results --> Review["TaskLead 对照验收条件复核实际产物"]
    Self --> Review
    Review --> Pass{"满足当前目标？"}
    Pass -->|有缺口| Fix["说明复现步骤和修复范围"]
    Fix --> Solo
    Pass -->|满足| Todo["更新 OpenSpec 清单，进入来源检查"]
```

退款例中，接口约定已明确时，接口和页面可以并行。端到端用例依赖两者都成功。若两人都要改同一份类型文件，路径互斥只能让他们错开写入。若页面必须等到类型定义完成，还要显式声明依赖。

单人任务不提供 `delegate_worker`。团队流程见[默认 TaskLead 指令](../../../apps/service/src/engine-harness/task-lead/instructions.md)和[团队视图](../../../apps/web/src/features/runtime/task/team.tsx)。

## 4.4 一项分工为什么还没开始

调度器以任务和目标版本区分分工。收到 `accepted` 只代表已登记。下面跟踪一项结构化分工从登记到释放执行名额的过程。

```mermaid
flowchart TD
    Batch["提交分工 ID、依赖和负责路径"] --> Valid{"分工定义有效？"}
    Valid -->|否| Reject["拒绝本批，修正后重发"]
    Valid -->|是| Queue["按受理顺序检查队列"]
    Queue --> Parent{"前置项状态"}
    Parent -->|失败、中断或取消| Block["阻塞该项，独立分支继续"]
    Parent -->|尚在执行或排队| Wait["保留排位，等待调度"]
    Parent -->|全部成功或无依赖| Ready{"路径和名额可用？"}
    Ready -->|否| Wait
    Ready -->|是| Run["占用名额，复查路径后运行"]
    Run --> Settle["核对执行身份与取消状态，等待资源清理"]
    Settle --> Store["记录最终结果，释放占用"]
    Store -->|重新判断等待项| Queue
```

同一任务的各批分工共享执行名额。空路径列表和简单单项分派独占执行。Worker 通过 `submit_work_item_result` 回报，TaskLead 用 `read_scope` 查结算结果。查看[调度器](../../../apps/service/src/engine/worker-dispatch.ts)、[结果解析](../../../apps/service/src/engine/work-item-result.ts)和[跨批次调度用例](../../../apps/service/tests/worker-dispatch.test.ts)。

## 4.5 停止后从哪里继续

```mermaid
flowchart TD
    Stop{"中断范围"} -->|撤销单项| Cancel["按分工和版本请求取消"]
    Cancel --> Drain["等待取消结算，检查已写文件"]
    Drain --> Replace["用新 ID 接手，重排后继"]
    Stop -->|暂停整个任务| Pause["中止角色、命令与预览，等待清理"]
    Pause --> Resume{"请求恢复时的状态"}
    Resume -->|计划更新中断| Main["Main 整理目标和计划"]
    Resume -->|暂停前在待审| Review["恢复原版本待审"]
    Resume -->|可继续执行| Restart["入队并读取已有结果"]
    Restart --> Inspect["核对中断项和残留修改"]
```

撤销分工会停止继续执行，已落盘的改动需要另行检查。要区分同名成员的多次尝试，在[团队与监控](../modules/tasks/monitoring.md)里同时核对任务、目标版本、分工 ID 和执行 ID。

## 4.6 从任务工作树生成合并候选

假设接口和页面的 Worker 都回报完成。此时先检查任务代码，再验证它和目标分支实际合并后的结果。仅当清单非空且全部完成、分工已结算、来源测试通过且代码未变化时，才可准备候选。服务把候选放在独立目录，目标分支保持原样。

```mermaid
flowchart TD
    Source["在任务工作树创建来源检查点并运行测试"] --> Ready{"来源检查通过且就绪？"}
    Ready -->|否| Repair["修复、完成清单或等待分工结算"]
    Repair --> Source
    Ready -->|是| Prepare["核对来源快照和目标分支当前提交"]
    Prepare --> Candidate["在独立目录按需归档提案并生成合并候选"]
    Candidate --> Test["在候选上重新执行正式测试"]
    Test --> Proof{"验收类型"}
    Proof -->|网页| Browser["启动受管预览，执行交互与断言并留存截图"]
    Proof -->|文件或命令| Material["登记受跟踪文件、命令结果或受管输出"]
    Browser --> Check{"测试与证据合格？"}
    Material --> Check
    Check -->|否| Rework["补证或重测，代码变化则重查来源"]
    Check -->|是| Submit["提交证据、使用方式和未验证范围"]
```

例如页面应显示“12.34 元”，浏览器检查就要验证显示值。预览重启后要在新实例重新断言。服务要求本阶段最新正式测试通过，并按任务、目标版本、交付版本、候选、阶段及提交匹配证据。网页还要核对实例 ID。参见[候选生成](../../../apps/service/src/engine/engineering.ts)、[验证器](../../../apps/service/src/engine/delivery-verification.ts)和[预览手册](../modules/tasks/previews.md)。

## 4.7 审批、写入本地分支和正式复验

[交付页](../../../apps/web/src/features/runtime/task/delivery.tsx)可查看历史版本。人工决定必须带当前交付版本的决策凭据，询问进展或请求运行不会批准合入。

```mermaid
flowchart TD
    Submit["候选送审"] --> Policy{"审批策略"}
    Policy -->|人工| Human{"用户决定"}
    Human -->|要求修改| Redo["反馈交给 TaskLead，修复后重走来源和候选检查"]
    Human -->|批准| Approved["记录当前版本的授权"]
    Policy -->|自动| Approved
    Approved --> Check{"版本与证据仍有效？"}
    Check -->|否| Stop["停止写入，补证或重建候选并重新授权"]
    Check -->|是| Apply["记录写入意图，快进本地目标分支"]
    Apply -->|确认已应用| Sync["同步任务工作树"]
    Sync --> Verify["在合入版本独立重跑正式测试和对应验收"]
    Verify --> Finish{"复验和清单通过？"}
    Finish -->|否| Block["保留实际合入状态，排查缺项"]
    Finish -->|是| Complete["TaskLead 提交总结，服务记录完成并通知"]
```

即便候选和合入版本的提交哈希相同，`candidate` 和 `integrated` 也要分别取证。完成只覆盖本地合入及复验。远端推送和生产发布另行处理。

## 4.8 写入期间中断怎么办

服务将写入意图、应用结果和同步结果分别持久化。重启后若发现未决意图，先查询真实 Git 状态，避免重复写入。

```mermaid
flowchart TD
    Pending["存在未决的写入意图"] --> Git{"目标分支的实际状态"}
    Git -->|已应用| Applied["补记结果，从同步任务工作树继续"]
    Git -->|确认未应用| Retry["复查候选、授权、目标和证据后再尝试"]
    Git -->|无法确认| Block["保留现场，报告阻塞原因"]
    Applied --> Verify["按合入后的阶段复验"]
```

写入前若目标分支已有新提交，旧候选的批准无法沿用。已经写入后遇到同步或复验失败，要从失败步骤恢复。若需改代码，重新检查来源并生成新候选。可沿[交付契约](../../../packages/contracts/src/engine/delivery.ts)、[交付存储](../../../apps/service/src/engine/delivery-store.ts)、[运行时恢复用例](../../../apps/service/tests/runtime-delivery.test.ts)和[审查手册](../modules/tasks/review.md)继续核对。

[总览](README.md) · [上一章](03-development.md) · [下一章](05-memory.md)
