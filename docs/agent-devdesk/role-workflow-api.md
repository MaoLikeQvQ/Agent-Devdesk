# 项目角色与任务交接接口

本页记录原工作台 `/api`。[开发文档](README.md)另列 Git 工程的[角色加载](modules/runtime/roles.md)、[分派](modules/tasks/dispatch.md)和[审批接口](modules/tasks/review.md)。

## 保存设置

全局角色沿用 GET /api/roles 与 PUT /api/roles。读取返回三个固定角色，写入提交完整的 roles 数组。每个角色的 version 代表本次读取的整组配置版本。原样带回可检测并发修改。

项目角色使用 GET /api/projects/:id/roles 和同路径的 PUT。现有页面继续提交完整角色数组，服务提取与全局不同的字段。数组中省略某个角色会让该角色整体恢复继承。旧库第一次启动新服务时按当时的全局值提取差异。原来恰好和全局相同的字段按继承处理。

| 返回字段 | 用途 |
| --- | --- |
| roles | 解析后的三个角色，含整组版本 |
| sources | 每个角色的总体来源，保留 global 和 project 两个值 |
| fieldSources | 每个角色各字段的来源，例如 fieldSources.taskLead.instructions |
| overrides | 当前项目明确指定的字段 |
| version | 当前项目和全局角色设置的组合版本 |

逐字段操作时，PUT 提交读取时的 version 和编辑后的整个 overrides 数组。保留其他角色和其他字段。省略字段可恢复继承，数组为空可恢复全部继承。显式指定与全局相同的值可以固定该值。connectionId 和 modelId 传 null 表示使用默认连接或所选连接的默认模型。skillIds、tools、extensions 传空数组表示不选资源。thinkingLevel 支持 off、minimal、low、medium、high、xhigh 和 max，开启前需要确认模型支持。

```json
{
  "version": "读取返回的版本",
  "overrides": [
    { "id": "taskLead", "instructions": "先运行项目已有的定向测试", "thinkingLevel": "medium" },
    { "id": "worker", "modelId": null, "tools": ["read", "grep"] }
  ]
}
```

版本冲突返回 HTTP 409 和 ROLE_VERSION_CHANGED。保留当前草稿并重新读取配置。旧版不含版本的整组请求仍兼容，尤其是清空全部覆盖时，建议显式发送 version。

## 旧配置迁移

启动时在 SQLite 事务中保留原始角色配置快照。planner 转为 main，builder 转为 taskLead。worker 初始继承旧 builder 的连接、模型、思考强度、技能选择和文件工具，不继承命令、扩展或旧 verifier 的配置。旧 verifier 专属记忆与 Harness 保留在原记录中，不自动分享给其他角色。历史运行和验收结果不改写。

## 任务交接

每个角色启动时读取该项目的最新设置。任务详情 runs 保存当时的 config、fieldSources、实际模型、连接名、Skill 和会话 ID。运行中的设置保持不变。Main 仅可编辑提案。Worker 仅可写入每项授权的范围。获准实施的 TaskLead 和有命令权限的可写 Worker 可在任务工作区执行命令。只读分工不获得命令工具。角色工具限制适用于工作台提供的工具，加载本地 Pi 扩展仍需信任扩展代码。

任务 progress 来自 OpenSpec 送审和实施结束时的结果，包含 total、complete、remaining。审批快照的 approvedAt、baseSha、targetBranch 保留审批时的值。正式验收时，当前批次由 task.verificationId 标识，检查结果需同时匹配 revision、sha 和 verificationId。旧记录缺少批次时需要复验。历史结果继续保留。

| 入口 | 行为 |
| --- | --- |
| POST /api/tasks/:id/messages | 在 text 之外带上待答问题的 questionId 可拒绝重复或过期回答。普通补充消息兼容原格式。 |
| GET /api/tasks/:id/delivery | 核对已检出的目标分支，返回 targetBranch、baseSha、targetSha、candidateSha 和 moved。 |
| POST /api/tasks/:id/actions | verify 只复验。repair 将同批次的失败报告交回实施，沿用归档，完成后再次验收。两者可携带 candidateSha。 |
| 同一 actions 接口的 refresh | 同时提交核对过的 candidateSha 和 targetSha。目标前进且没有冲突时，只更新任务分支并复验。Git 需要支持 merge-tree --write-tree。发生冲突保留原候选。 |
| POST /api/sessions/:id/confirm | 创建提案对应的任务。界面明确传入 approval，auto 授权通过后合入，human 等待人工验收。省略按 human 处理。 |
| 同一任务 actions 接口的 merge | 新策略任务人工合入时同时提交 goalVersion、revision、candidateSha 和 verificationId。已合入的任务仅可正式复验。 |
| POST /api/tasks/:id/request-changes | 人工验收可从 workbench 或 task_chat 提交 source 和文字 feedback，附上述四个版本字段。TaskLead 收到修改要求并重新验收。 |
| GET /api/tasks/:id/reviews/:checkId/materials/:materialId | 按任务和交付报告读取登记的材料，核对文件内容摘要、版本和类型。 |

任务动作异步执行。HTTP 接受请求后，继续读取事件和任务状态。页面确认实施时带上提案修订号，确认合入时带上候选提交。返工和更新候选可从任务详情发起。项目角色设置仍支持整组保存。

## 目标版本和会话

任务操作、消息、配置、文件保存、撤销 Worker 和停止咨询都带上读取时的 `goalVersion`。省略时按第 1 版处理。目标版本不匹配返回 HTTP 409 和 `GOAL_CHANGED`。重新读取任务后再核对用户意图，避免将旧操作直接重放到新目标。

| 入口 | 行为 |
| --- | --- |
| POST /api/tasks/:id/goal | 提交 goal、version、revision、updatedAt 和 candidateSha。没有候选时填 null。工作和咨询停止后才能更改目标。保留旧版本，新建工作区重新规划并等待明确审批。 |
| POST /api/tasks/:id/workers/cancel | 提交 workerId、round 和 goalVersion。停止该项并阻止依赖项执行。 |
| POST /api/tasks/:id/questions/cancel | 提交 goalVersion，单独停止只读咨询。 |
| GET /api/events | SSE 推送任务事件和 Main 回复增量。按会话 ID 与开始时间匹配增量，结束后读取持久化消息。 |
| POST /api/sessions/:id/queue | 主会话回复期间按发送顺序保存文字和附件，最多 5 条。 |
| POST /api/sessions/:id/queued | 提交 queueId 和 action。discard 移除指定消息，resume 从队首继续。 |

停止主会话或出现错误时，服务保留已生成的正文，等待用户决定是否继续发送队列。详见[任务对话与调度](orchestration.md)。
