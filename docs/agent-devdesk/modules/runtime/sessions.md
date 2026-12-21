# Git 工程会话与回复轨迹

[开发文档](../../README.md) · [模型与上下文](models.md) · [调查员与共享发现](../../collaboration.md) · [任务运行时规格](../../../../openspec/specs/task-runtime/spec.md)

本文只跟踪 Git 工程。下文的请求路径相对 `/api/v2/projects/:projectId`。原工作台和未分组会话由 [workflow/discussions.ts](../../../../apps/service/src/workflow/discussions.ts) 处理，两边的队列和历史分开保存。

## 一条消息怎么进入模型

1. **定位会话。** [聊天面板](../../../../apps/web/src/features/runtime/chat/index.tsx) 按工程、运行实例和会话挂载。[工程客户端](../../../../apps/web/src/engine/project.ts) 调用 `POST /sessions`。无 `taskId` 时创建独立 Main，有 `taskId` 时复用该任务的会话或创建一个。工程首次启动时若没有 Main，运行时补建一条。
2. **接收输入。** [会话路由](../../../../apps/service/src/engine/routes.ts) 将 `POST /sessions/:id/messages` 交给 [Runtime.send](../../../../apps/service/src/engine/runtime.ts)。普通发送先校验附件、图片能力和显式选择的文件、技能引用，再保存用户消息并启动回复。文件写入后如果消息事务失败，会清理本次新附件。HTTP 202 仅表示服务已受理。
3. **选择执行者。** Main 按会话复用执行实例，任务对话交给相应 TaskLead。待审任务走单独的审查路径。回答待处理问题走 `/answers`，确认提案走 `/confirm`，分别校验问题或提案身份。普通消息还兼容对已有目标变更卡的部分确认短语，携带附件或引用时仍按对话处理。
4. **追加与归属。** Main 的 `tellMain` 只串行交接到 SDK 接收输入。回复过程中继续发言时，[Agent 适配器](../../../../apps/service/src/engine/agents.ts) 用 `steer` 追加用户输入，系统跟进用 `followUp`。SDK 决定排入当前执行或另起一轮，已经发出的模型请求不会被改写。消息分段用 `anchorUserMessageId` 关联真正消费的输入，相同文本也按 ID 辨认。

## 停止、归档和恢复

| 操作 | 服务行为 | 如何确认 |
| --- | --- | --- |
| `POST /sessions/:id/stop` 停止 Main | 取消当前调用和本轮调查，保留已生成的公开正文。未消费的普通追加输入由当前实例的 `heldInputs` 暂存，下次普通发言时先带入 | 等待回复状态和 `busySessionIds` 更新，后台任务应继续。内存暂存无法保证跨重启恢复 |
| 停止任务会话 | 运行中、暂停中或正更新目标时进入任务暂停流程。待审中的审查请求可单独取消 | 同时查任务状态、分工和审查请求，不能凭停止接口返回 202 判定已经暂停 |
| `PUT /sessions/:id/archive` | 切换归档标记，归档时关闭关联浏览器。保留消息、最后活动时间和任务状态 | 恢复后读取原会话 ID 下的消息 |
| 重启后继续 | [SQLite 存储](../../../../apps/service/src/engine/store.ts) 保存会话、公开消息、附件元数据和已结束的回复轨迹。持久化的 Main 和 TaskLead 另由 `sdkSessionFile` 指向工程数据目录的 `sessions/` 下的 SDK 会话文件 | 新建执行实例时校验路径并打开已有文件。文件缺失时会创建新 SDK 会话。能在界面翻到旧消息只证明公开历史还在 |

排查“刚补充的要求没生效”时，先核对用户消息是否已入库，再看下一次模型请求是否带上补充，最后核对回复锚点。原工作台的五条排队限制不能直接用来判断 Git 工程是否丢失输入。

## 为什么刷新后活动记录会变化

[服务端事件流](../../../../apps/service/src/engine/app.ts) 和 [客户端解析](../../../../apps/web/src/engine/events.ts) 用 `GET /snapshot` 的 `lastSeq` 衔接 `GET /events?runtimeId=…&after=…`。只有持久化的 `change` 推进游标。运行实例更换时，旧订阅会收到 409，应重新读取工程状态和快照。

- **正在回复**时，`delta` 传递公开正文片段，`reply_activity` 传递活动。重连时服务补发正在进行的活动和当前文本快照，客户端按会话和分段替换快照，避免重复拼接。
- **回复结束**时，服务将完成、失败或暂停状态及活动附到消息的 `replyActivity`，通过 `GET /sessions/:id/messages` 复查。重启后不能按事件游标逐字回放临时流。
- **只见“搜索”，看不到内容**时，对照[轨迹生成](../../../../apps/service/src/activity-trace.ts)和[共享契约](../../../../packages/contracts/src/engine/trace.ts)。工具开始和结束用调用 ID 配对，可展示过滤后的相对路径、搜索词、范围、状态和耗时。隐藏参数、敏感值或无法解析的输出可能只留下工具名。工具执行成功也可能返回零条结果。

## 回归入口

从仓库根目录执行。重点看引用校验失败时是否留下消息、重复输入能否正确关联、停止时能否保存部分正文、归档后历史是否一致。

```sh
pnpm --filter @agent-devdesk/service exec vitest run --maxWorkers=2 \
  tests/chat.test.ts tests/reply-activity.test.ts tests/activity-trace.test.ts \
  tests/session-archive-api.test.ts tests/agents.test.ts
```

需要确认界面时，用临时工程打开两个 Main 会话。在 A 连发两条内容相同的消息并停止，在 B 继续提问。刷新后核对 A 的部分回复、两条消息的 ID 和 B 的独立活动。随后重启运行时，再核对历史和下一次请求实际带入的上下文。涉及模型请求时可使用受控端点，避免记录真实凭据和私有正文。
