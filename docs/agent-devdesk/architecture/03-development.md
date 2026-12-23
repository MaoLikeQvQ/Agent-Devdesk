# 03 共享开发与原工作台任务

[总览](README.md) · [上一章](02-sessions.md) · [下一章](04-delivery.md)

同一句“请修好保存按钮”，可以直接改变当前目录，也可以进入独立任务。先看文件应该落在哪里，再看谁有权修改。前三节适用于两套项目 Main，后两节追踪原工作台的正式任务。Git 工程的正式任务见[第 04 章](04-delivery.md)。

## 3.1 本轮能不能改当前目录

```mermaid
flowchart TD
    User["用户发起项目 Main 对话"] --> Mode{"需要开发吗"}
    Mode -->|仅咨询| Read["读取获准资料并回答"]
    Mode -->|需要| Workspace{"会话工作区选择"}
    Workspace -->|隔离| Proposal["准备正式任务，拒绝直接写当前目录"]
    Workspace -->|共享| Turn["绑定用户消息、项目根目录和工作区身份"]
    Turn --> Tool{"本轮工具操作"}
    Tool -->|编辑或新建| Prepare["核对文件内容，检查敏感信息和范围"]
    Tool -->|项目检查| Command["检查命令是否在当前权限内"]
    Tool -->|多人分工| Batch["先分配互斥文件，再逐项走写入检查"]
    Batch --> Prepare
    Prepare --> Auth{"操作需要单独批准吗"}
    Command --> Auth
    Auth -->|需要| Decision{"用户是否批准本次请求"}
    Decision -->|拒绝| Stop["停止该操作，保留此前结果"]
    Decision -->|批准| Check["复核轮次、目录和工作区身份"]
    Auth -->|无需| Check
    Check -->|有效| Run["执行并记入本轮记录"]
    Check -->|已变化| Block["拒绝旧操作，重新核对"]
```

未分组没有项目写入入口。项目会话空闲时可以分别调整工作区和工具权限。默认共享当前目录、逐次请求批准。普通目录也能直接编辑，正式任务另需可用的 Git 基线。

| 会话权限 | 文件操作 | 命令操作 |
| --- | --- | --- |
| 请求批准 `ask` | 每次显示差异供核对 | 指定 Git 检查与项目脚本需批准 |
| 帮我批准 `smart` | 部分低风险文本和样式可直接改，配置、风险路径或范围扩大时可能要求确认 | 指定 Git 检查可直接执行，项目脚本需批准 |
| 完全访问 `full` | 受管编辑跳过逐次确认，仍检查轮次与受保护路径 | 可运行自定义 Shell 命令，使用本机用户权限 |

操作通过 `/sessions/:id/edits` 管理。文件数、增删行数和跨模块范围用于提示复核。即使范围扩大，也不会自动创建正式任务。角色可用工具、会话审批与正式任务合入授权各自生效。

定位[会话面板](../../../apps/web/src/features/session/session-edits.tsx)、[操作路由](../../../apps/service/src/http/session-edits.ts)、[会话编辑](../../../apps/service/src/workspace/session-edits.ts)和[授权规则](../../../apps/service/src/workspace/session-policy.ts)。

## 3.2 多个成员怎样协作修改

```mermaid
flowchart TD
    Main["Main 调用 delegate_workspace_worker"] --> Grants["取 Main 与 Worker 授权工具的交集"]
    Grants --> Assign{"名称、目标、文件与并发名额有效吗"}
    Assign -->|否| Reject["拒绝本批，调整分工"]
    Assign -->|是| Claim{"可以占用全部指定路径吗"}
    Claim -->|否| Conflict["提示重叠或其他会话正在修改"]
    Claim -->|是| Parallel["记录派发时的文件版本，并行调用成员"]
    Parallel --> Queue["同批短写入和审批依次进行"]
    Queue --> Same{"文件在分工内且版本仍匹配吗"}
    Same -->|否| Refuse["阻止覆盖并报告原因"]
    Same -->|是| Write["按本轮权限修改，更新文件版本"]
    Refuse --> Collect["等待成员返回并收集结果"]
    Write --> Collect
    Collect --> Review["Main 回读文件、统一检查并汇报"]
    Review --> Release["结束本轮，释放路径占用"]
```

每批 1 至 3 项，合计最多 60 个具体文件。同一项目共享开发成员同时最多 3 名。成员可以读获准文本，只能改所分配的文件，没有独立命令和再分派工具。成员返回后释放并发名额，文件占用保留到当前轮结束。

[路径协调](../../../apps/service/src/workspace/shared-workspace.ts)按同一服务进程内的文件路径生效。外部编辑器、其他进程和自定义命令仍可能改文件，所以写入时还要重读。分派入口见[共享成员工具](../../../apps/service/src/engine/workspace-workers.ts)。

## 3.3 怎么复查和撤销

```mermaid
flowchart TD
    Run["按会话与 runId 查看一轮"] --> Type{"查看什么"}
    Type -->|受管编辑| Patch["对比本轮首次修改前与最后写入后的内容"]
    Type -->|项目脚本| Result["读取退出码与检查时的文件记录"]
    Result --> Stable{"有可比记录且受管文件仍一致吗"}
    Stable -->|否| Retest["核对变更后重新检查"]
    Stable -->|是| Proof["结合脚本结果判断本轮改动"]
    Patch --> Ask["空闲时请求撤销单文件或整轮"]
    Ask --> Safe{"工作区、文件占用和当前内容允许吗"}
    Safe -->|否| Preserve["保留现状，先处理冲突或较新编辑"]
    Safe -->|是| Undo["恢复该轮修改前内容或移除该轮新建文件"]
    Undo --> Mark["标记已撤销并刷新差异"]
```

**停止、失败和中断会保留已经写入的文件。** 撤销只覆盖受管编辑快照。命令产生的文件、外部写入和 Git 操作不在撤销范围内。检查记录能说明当时受管文件的状态，不能代替隔离任务的候选验收。

当前轮仍有编辑、分工或阻塞时，服务会拦截转提案操作。结束后由用户明确转入任务，再核对基线和未提交修改。现有改动仍在原目录。

定位[文件记录与撤销](../../../apps/service/src/workspace/session-files.ts)、[编辑契约](../../../packages/contracts/src/engine/session-edits.ts)、[跨会话冲突测试](../../../apps/service/test/shared-workspace.test.ts)和[共享分工测试](../../../apps/service/tests/workspace-workers.test.ts)。

## 3.4 原工作台如何从讨论进入正式任务

以下沿 `/api` 的原工作台执行。这里有从 Main 审阅提案和从任务接口创建草稿两种入口。前者在确认时创建任务，后者已经有任务 ID。

```mermaid
flowchart TD
    Main["原项目 Main 整理范围"] --> Scope["用户确认按范围拟提案"]
    Scope --> Temp["临时目录或临时工作树生成 OpenSpec 草稿"]
    Temp --> Base{"有目标分支和基线提交吗"}
    Base -->|没有| Draft["仅审阅，准备好 Git 后重新拟提案"]
    Base -->|有| Confirm["用户确认提案、验收配置与合入方式"]
    Confirm --> Current{"提案、采用的原型和基线仍匹配吗"}
    Current -->|否| Stale["返回讨论，重新生成"]
    Current -->|是| Create["为方案中的任务建立工作树并安装提案"]
    Create --> Lead["依赖满足后 TaskLead 开始实施"]
    API["直接创建任务接口"] --> Task["先保存 draft 和任务会话"]
    Task --> Plan["请求规划，建立任务工作树并拟提案"]
    Plan --> Review["用户审批当前修订"]
    Review --> Lead
```

原 Main 的 `/plan`、`/confirm` 和 `/reject` 由 [Discussions](../../../apps/service/src/workflow/discussions.ts) 处理。直接创建以及已有任务的 `/actions` 由 [Workflow](../../../apps/service/src/workflow/workflow.ts) 处理。只读咨询、补充实施要求和变更目标分别处理，变更目标后要重新核对提案版本。

## 3.5 原工作台怎样把多项成果合在一起

```mermaid
flowchart TD
    Task["已确认的任务"] --> Team["TaskLead 按需分派 Worker 并复核"]
    Team --> Verify["核对清单、归档、生成候选并独立验证"]
    Verify --> Pass{"候选和证据通过吗"}
    Pass -->|否| Fix["修复或补证后再验证"]
    Fix --> Verify
    Pass -->|是| Kind{"方案中的位置"}
    Kind -->|子任务| Wait["保留候选，供依赖方纳入"]
    Wait --> Ready{"所有前置候选都符合要求吗"}
    Ready -->|否| Pending["等待前置任务恢复或解决冲突"]
    Ready -->|是| Integrate["下游或集成任务纳入前置成果"]
    Integrate --> Team
    Kind -->|独立或集成任务| Approval["按策略确认提案、候选和验收批次"]
    Approval --> Merge["复查目标后在项目队列中合入"]
    Merge --> Policy{"任务有 deliveryPolicy 吗"}
    Policy -->|历史任务无策略| Done["记录已交付"]
    Policy -->|有| Again["独立复验合入提交，核对总结"]
    Again -->|通过| Done
    Again -->|失败| Retry["保留合入记录，仅重试正式复验"]
```

方案中的子任务各有工作树和验收记录。只有集成候选用于整体合入。单个任务内的 Worker 是另一层分工。历史无策略任务需手动合入。详细规则见[原工作台分工和验收](../orchestration.md)、[交付处理](../../../apps/service/src/workflow/delivery.ts)、[流程测试](../../../apps/service/test/workflow.test.ts)和[证据测试](../../../apps/service/test/review-evidence.test.ts)。

[← 上一章](02-sessions.md) · [总览](README.md) · [下一章 · Git 工程任务与交付 →](04-delivery.md)
