# 02 一条消息如何变成可追溯的回复

[总览](README.md) · [上一章](01-startup.md) · [下一章](03-development.md)

会话串起用户输入、模型调用和可见历史。**Main** 接收日常对话和新需求，**TaskLead** 处理特定任务的追问与实施。一个会话可以经历多轮回复，每轮还可能发出多次模型请求。

## 2.1 从输入框找到执行者

```mermaid
flowchart TD
    Write["输入文字、附件或显式引用"] --> Client{"当前入口"}
    Client -->|未分组| Free["原工作台 Main，无项目目录"]
    Client -->|原项目| Legacy["原 Main 或任务消息接口"]
    Client -->|Git 工程| Action{"用户执行的动作"}
    Action -->|回答问题| Answer["answers 核对待答问题"]
    Action -->|确认提案| Confirm["confirm 核对当前提案"]
    Action -->|普通消息| Send["messages 进入 Runtime.send"]
    Send --> Kind{"会话归属"}
    Kind -->|Main| Main["按会话取得 Main 实例"]
    Kind -->|任务会话| Status{"当前任务状态"}
    Status -->|正在暂停或已删除| Block["阻止发送"]
    Status -->|待审| Review["绑定当前交付的审查对话"]
    Status -->|其他可用状态| Lead["交给相应 TaskLead"]
```

Git 工程的会话请求在 `/api/v2/projects/:projectId/sessions/:id` 下。已有目标变更卡时，服务还兼容少数不带附件和引用的确认短语。提问、修改目标和批准交付各有校验，单凭一条聊天消息不能推断当前候选已获批准。

入口见 [工程聊天](../../../apps/web/src/features/runtime/chat/index.tsx)、[工程会话客户端](../../../apps/web/src/engine/project.ts)、[工程路由](../../../apps/service/src/engine/routes.ts)、[Runtime.send](../../../apps/service/src/engine/runtime.ts)和[原工作台接口](../../../apps/service/src/http/api.ts)。

## 2.2 Git 工程普通消息如何进入模型

```mermaid
flowchart TD
    Draft["输入草稿"] --> Select["按需选择 @文件、$技能或附件"]
    Select --> Resolve["解析附件，取得角色和模型"]
    Resolve --> Validate{"图片能力、文件位置和引用有效吗"}
    Validate -->|否| Reject["提示重新选择，结束本次发送"]
    Validate -->|是| Files["写入附件文件"]
    Files --> Save{"用户消息保存成功吗"}
    Save -->|否| Undo["清理本次新附件并释放执行资源"]
    Save -->|是| Message[("消息 ID 与附件元数据")]
    Message --> Context["组合用户输入、引用材料和授权上下文"]
    Context --> Actor["交给当前会话执行者"]
    Actor --> Model["发出模型请求"]
    Model --> Tool{"本轮还要调用工具吗"}
    Tool -->|是| Run["校验权限，执行并回传结果"]
    Run --> Model
    Tool -->|否| Finish["结束回复并记录状态"]
```

`@` 的候选跟随当前工程或任务工作树，`$` 的候选跟随角色分配。HTTP 202 表示服务受理了输入。回复是否完成要看消息和活动状态，模型看到的具体材料要看[角色与上下文](06-resources.md)。

代码见[引用候选](../../../apps/service/src/engine/chat-candidates.ts)、[附件](../../../apps/service/src/engine/attachments.ts)和 [Agent 适配器](../../../apps/service/src/engine/agents.ts)。

## 2.3 回复没结束又发了一句

```mermaid
flowchart TD
    Follow["Main 回复期间继续发言"] --> Path{"当前入口"}
    Path -->|原工作台| Room{"待发少于五条吗"}
    Room -->|否| Full["提示队列已满"]
    Room -->|是| Queue[("保存待发消息与附件")]
    Queue --> Done{"当前轮正常结束吗"}
    Done -->|是| Next["按顺序发送下一条"]
    Done -->|否| Hold["保留待发项，用户继续或移除"]
    Path -->|Git 工程| Tell["串行交给 SDK 接收"]
    Tell --> Steer["追加输入，等待当前或下一轮消费"]
    Steer --> Consume{"停止前已消费吗"}
    Consume -->|是| Anchor["按用户消息 ID 关联回复段"]
    Consume -->|否| Held["当前实例暂存，后续普通发言时带入"]
```

已经发出的模型请求不会因追加而改写。Git 工程中用户补充通过 `steer` 进入，系统跟进使用 `followUp`。排查重复文字时比对 `anchorUserMessageId`。临时暂存随执行实例存在，跨重启恢复要另查持久历史。

停止 Main 会终止当前调用及当轮调查，已生成的公开正文可保留。停止任务会话可能转入暂停流程，待审中的审查请求也可单独取消。要再查任务与分工状态才知道是否停完。

工作台把停止提示留在对应的会话记录里，折叠的执行记录会分别统计失败和中断数量。例如 5 条命令中有 1 条失败、1 条中断时，展开可查看每条命令的结果。普通停止不会在输入框上方重复报警，超时和服务错误仍显示具体原因。

[会话时间线](../../../apps/web/src/features/session/edit-timeline.ts)用最后一条用户消息关联执行记录。共享工作区只进行过检查时可点击「继续检查」，涉及修改时显示「继续修改」。这会在原会话发送一条跟进请求，已停止的进程不会自行恢复。需要转为隔离任务时，使用继续按钮旁的「更多会话操作」并确认。

代码见[原工作台排队](../../../apps/service/src/workflow/discussions.ts)、[回复分段](../../../apps/web/src/features/runtime/chat/reply-timeline.ts)和[会话手册](../modules/runtime/sessions.md)。

## 2.4 Git 工程 Main 如何并行调查

```mermaid
flowchart TD
    Ask["Main 判断需要哪些证据"] --> Split{"有可独立核对的线索吗"}
    Split -->|直接查| Own["Main 自行读取和搜索"]
    Split -->|决定分派| Spawn["spawn_agent 指定目标"]
    Spawn --> Budget{"工程名额与当轮预算允许吗"}
    Budget -->|否| Wait["等待或由 Main 自查"]
    Budget -->|是| Agent["独立内存会话，只读调查"]
    Agent --> Record["报告发现、证据或反例"]
    Record --> Board["本轮共享记录"]
    Board --> Verify["Main 重查版本并处理冲突"]
    Own --> Sum["汇总证据和未确认项"]
    Wait --> Sum
    Verify --> Sum
    Sum --> EndTurn["结束调查组，取消未完成成员"]
```

调查员只接收获准的目标、补充和发现。等待超时仍可继续查询，发起成功也可能在执行中失败。当前默认每轮最多发起 3 项，同工程最多并行 3 项。进入正式任务时由 Main 把仍适用的证据写进范围或提案，任务按自己的目标版本维护共享记录。

代码见[调查组](../../../apps/service/src/engine/investigation.ts)、[协作调度](../../../apps/service/src/engine/collaboration.ts)、[共享发现](../../../apps/service/src/engine/shared-board.ts)和[调查工具说明](../collaboration.md)。

## 2.5 为什么刷新后还能看到回复

```mermaid
flowchart TD
    Open["进入工程视图"] --> Snapshot["读取快照和 lastSeq"]
    Snapshot --> Match{"运行实例 ID 一致吗"}
    Match -->|否| Expired["标记实例已过期，重新打开工程"]
    Match -->|是| Stream["从游标订阅事件流"]
    Stream --> Kind{"收到什么事件"}
    Kind -->|change| Seq["推进游标并合并刷新快照"]
    Kind -->|delta| Text["按会话和回复段更新正文"]
    Kind -->|reply_activity| Activity["更新工具活动与耗时"]
    Stream -->|连接中断| Offline["标记离线，重连前核对身份"]
    Offline --> Match
    Text --> Show["聊天记录"]
    Activity --> Show
    Seq --> History[("重新读取已保存的消息与活动")]
    History --> Show
```

服务可补发正在进行的回复快照。临时文字片段不推进持久事件游标。结束后可从消息的 `replyActivity` 核对活动状态。原工作台另用 `/api/events`，将任务事件和 Main 增量分别更新到查询缓存。归档改变可见性，SDK 上下文文件和公开消息的保存位置见[第 08 章](08-data.md)。

代码见[事件发送](../../../apps/service/src/engine/app.ts)、[工程订阅](../../../apps/web/src/features/runtime/use-runtime.ts)、[事件解析](../../../apps/web/src/engine/events.ts)、[原工作台订阅](../../../apps/web/src/shared/api/task-events.ts)和[轨迹契约](../../../packages/contracts/src/engine/trace.ts)。

复查入口包括[工程聊天](../../../apps/service/tests/chat.test.ts)、[回复活动](../../../apps/service/tests/reply-activity.test.ts)、[调查工具](../../../apps/service/tests/investigation.test.ts)、[未分组会话](../../../apps/service/test/ungrouped-sessions.test.ts)和[原工作台增量](../../../apps/web/test/main-stream.test.ts)。

[← 上一章](01-startup.md) · [总览](README.md) · [下一章 · 共享开发与原工作台任务 →](03-development.md)

## 主会话的正式提案

拟提案时记录会话的工作区模式。共享模式在临时目录编写草稿，只读查看原项目。用户确认实施后，服务将审阅过的提案写入当前项目，按任务顺序执行和验收。工作区快照覆盖暂存区及 Git 可见的本地改动，任务差异只展示提案和受管文件写入。通过验收后保留本地修改，不自动提交、归档或合入。

隔离模式及没有模式记录的旧提案沿用独立工作树。失败或中断的单项隔离提案只有在尚未实施、原规划完整且基线未变时才能迁回共享。迁移保留旧目录和历史，生成新修订，需重新确认实施。
