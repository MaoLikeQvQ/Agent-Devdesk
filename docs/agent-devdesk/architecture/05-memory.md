# 05 记忆与知识库

[总览](README.md) · [上一章](04-delivery.md) · [下一章](06-resources.md)

## 5.1 一句话怎样影响下一次工作

例如用户在项目里说“以后发布前必须跑单元测试”。开启自动学习后，服务可以从原话提取项目约定。下次 Main 讨论发布时，还要开启知识召回，且该约定仍有效、与问题相关、能放进请求。TaskLead 和 Worker 各自检查权限。

```mermaid
flowchart TD
    Chat["日常对话"] --> User["已获回复的 Main 用户原话"]
    Edit["会话直接开发"] --> User
    User --> Queue["按范围开启的学习队列"]
    Task["Git 工程正式任务"] --> Event["公开分工与交付事件"]
    Event --> Queue
    Edit -.符合复盘条件.-> Review["开发过程复盘"]
    Finished["工作台或工程任务结束"] -.完成且允许复盘.-> Review
    Review --> Queue
    Queue --> Extract["规则、知识模型或结构化处理"]
    Extract --> Check{"来源和内容有效吗"}
    Check -->|无有效内容| Skip["跳过"]
    Check -->|可保存| Save["新增、修订或标为冲突"]
    Save --> DB[("当前范围的知识库")]
    History["指定历史任务"] --> Preview["预览复盘并确认保存"]
    Preview -->|复核版本| DB
    DB --> Manage["用户管理和查询"]
    DB --> Recall["按角色和当前工作召回"]
    Recall --> Agent["Agent 获得可用资料"]
    Agent -.新的合格事件.-> Event
```

同一次直接开发可以贡献两种资料。用户原话用于提取偏好和约定，开发复盘另取公开报告和检查依据。文件差异、工具原始输出和附件不会因此整份加入队列。手动维护知识和同步文档还有单独入口。调查和任务成员主动分享的发现另有[时效与范围](../collaboration.md)。

## 5.2 两套入口怎样找到同一份资料

```mermaid
flowchart TD
    Web["工作台知识库管理"] --> Scope{"查看范围"}
    Scope -->|角色记忆总览| Overview["汇总工作台 Main 角色记忆"]
    Scope -->|未分组| Solo[("独立知识库，仅供未分组 Main 召回")]
    Scope -->|普通项目| Path["按真实目录定位项目编号"]
    Path --> Running{"工程已启动吗"}
    Running -->|否| Adapter["工作台按需打开受管文件"]
    Running -->|是| Engine["复用工程运行时的记忆服务"]
    Git["Git 工程知识库管理"] --> Engine
    Adapter --> Project[("项目 knowledge.sqlite")]
    Engine --> Project
    Adapter --> Roles[("项目和全局角色记忆库")]
    Engine --> Roles
```

[工作台适配器](../../../apps/service/src/http/workspace-memories.ts)在工程接管前释放原文件句柄。同一目录的两套会话和任务仍保留各自的 ID。未分组不接入全局角色库、项目文档或任务共享。两套[知识路由](../../../apps/service/src/engine/knowledge-routes.ts)分别挂在 `/api/workspace-knowledge/:scope` 和 `/api/v2/projects/:projectId` 下。

**角色记忆另有写入入口。** 用户可在[运行设置](../../../apps/web/src/features/runtime/settings/memory.tsx)按角色和范围维护。工程 Main 也可用 `propose_memory` 提议变更，用户在原会话 30 分钟内确认后，[记忆服务](../../../apps/service/src/engine/memory.ts)按操作核对版本并执行。旧工作台条目以 `M-legacy-` 前缀供工程只读引用，仍由原记录控制可见性。

## 5.3 后台如何接收和处理一条作业

自动学习、Agent 知识召回、跨任务检查共享各有开关，初始都关闭。开启学习后默认使用离线规则。手工创建知识和同步文档不依赖学习开关。

```mermaid
flowchart TD
    Workspace["普通项目或未分组 Main 派发消息"] --> Consent["记录本轮学习授权"]
    Consent -->|授权仍有效且回复已保存| Pair["用户消息和回复 ID"]
    Git["Git 工程从学习游标读取事件"] --> Kind{"事件类型"}
    Kind -->|Main 回复| Anchor["按已完成片段定位用户消息 ID"]
    Kind -->|任务事件| Seq["保留事件序号和类型"]
    Pair --> Jobs[("learning_jobs 按指针去重")]
    Anchor --> Jobs
    Seq --> Jobs
    Jobs --> Read["按指针重读原始依据"]
    Read --> Type{"依据类型"}
    Type -->|用户原话| Text["过滤拒记、敏感信息和不合格语句"]
    Text --> Extract["离线提取或调用获准的知识模型"]
    Type -->|结构化事件| Structured["核对分工、检查或交付记录"]
    Extract --> Verify["复查原文、版本与来源有效性"]
    Structured --> Verify
    Verify --> Done["处理有效结果并移除作业"]
```

- [工作台 Main](../../../apps/service/src/workflow/discussions.ts)在派发时取得授权。暂停学习会使尚未返回的本轮授权失效。[工程事件读取](../../../apps/service/src/engine/knowledge-events.ts)从启用时的事件序号起步，暂停保留已入队的普通学习作业，重新开启跳过暂停期间的事件。开发复盘有独立的清理规则，见下文。
- [学习队列](../../../apps/service/src/engine/knowledge-learning.ts)将模型调用放在数据库事务之外。用户陈述必须能对应合格原句，正文取自引文。没有合格内容也能正常消费作业。选择远程连接时，知识模型可能收到同一消息中未被选中的句子，详见[提取规则](../modules/memory/extraction.md)。
- 模型学习预算耗尽时，队列保留待处理资料，仍可处理结构化任务事件。单项累计失败 3 次后停止自动重试，可从学习设置检查错误并重试。

## 5.4 新规则与旧规则冲突时如何处理

沿用发布前测试的例子，“以后发布前改为只跑集成测试”带有明确修订信号。若只说“以后发布前必须跑集成测试”，新旧两条可能同时进入冲突状态。

```mermaid
flowchart TD
    Input["自动提取的用户陈述"] --> Repeat{"来源或内容重复吗"}
    Repeat -->|是| Skip["跳过重复内容"]
    Repeat -->|否| Match{"有可比较的旧条目吗"}
    Match -->|无| New["新建有效条目"]
    Match -->|有| Order{"能确定修订关系吗"}
    Order -->|新规则替代旧规则| Update["单条沿用 ID 升版，多条先停用再新增"]
    Order -->|已被替代的旧消息迟到| Disable["保存为停用"]
    Order -->|无法确定| Conflict["冲突项暂停注入，保护人工维护的旧条目"]
    New --> Index[("版本历史与全文索引")]
    Update --> Index
    Disable --> Index
    Conflict --> Index
```

[知识服务](../../../apps/service/src/engine/knowledge.ts)按主题、标题、角色集合、任务、模块和适用版本筛选可比较的条目。修订先后以原消息顺序为准。到复核或到期时间后，条目进入待复核状态。编辑、停用、恢复和遗忘需带预期版本。停用可以恢复。[遗忘](../../../apps/service/src/engine/knowledge-index.ts)移除条目、历史和采用关联，保留防重放指纹。原始消息及历史接收记录仍可能存在。

## 5.5 任务结果怎样成为下一次可用的经验

```mermaid
flowchart TD
    Work["公开分工结果"] --> Case["当前任务 TaskLead 可见的案例"]
    Test["检查名称、版本和退出码"] --> Case
    Merge["首次记录合入提交"] --> Record["工程内 TaskLead 可见的合入记录"]
    Case --> Group["按主题、角色和任务分组"]
    Record --> Group
    Group -->|案例数量达三的倍数或结果相反| Summary["归纳并引用案例，保留相反结论"]
    Case -->|人工选择有效检查| Manual["编写经验并指定角色"]
    Case -->|已开启检查共享| Auto["核对检查时间、名称、阶段与结果"]
    Delivery["正式交付完成事件"] --> Recheck["核对目标、交付版本、合入提交和复验清单"]
    Recheck -->|匹配已有成功案例| Auto
    Auto -->|符合共享条件| Advice["生成项目检查建议或历史结果"]
    Advice --> Next["新任务按相关性召回并重新验证"]
    Manual --> Next
```

分工完成只说明成员交回结果。检查成功取决于退出码，正式交付建议还要求对应合入后的成功复验。项目经验依赖原案例，来源失效后会影响召回。详见[跨任务分享与撤销](../modules/memory/profiles.md)。

## 5.6 开发复盘怎样进入知识库

在[项目学习设置](../../../apps/web/src/features/runtime/knowledge/settings.tsx)里，自动学习和「自动复盘开发过程」分别控制。也可以在开启学习后单独预约一项工作。对于已经结束的任务，[复盘接口](../../../apps/service/src/engine/knowledge-routes.ts)还提供单次预览和保存。未分组无法调用项目复盘。

```mermaid
flowchart TD
    Enabled["项目开启学习"] --> Source{"复盘来源"}
    Source -->|会话开发| Edit["核对本轮请求和受管编辑结果"]
    Source -->|正式任务| Task["按来源游标读取完成事件"]
    Edit --> Allowed{"有有效预约或开启自动复盘吗"}
    Task --> Allowed
    Allowed -->|否或明确拒绝| Skip["跳过"]
    Allowed -->|是| Queue["加入学习队列的复盘作业"]
    Queue --> Evidence["重读证据，跳过失败和重复结果"]
    Evidence --> Auto["按设置本地整理或请求知识模型"]
    Auto -->|再查授权和版本| Save["保存项目经验，初始供 Main 使用"]
    History["指定历史任务和目标版本"] --> Preview["获取复盘草稿并核对依据"]
    Preview -->|提交标题、正文与版本| Check{"证据版本仍匹配吗"}
    Check -->|否| Refresh["拒绝旧版本，重新预览"]
    Check -->|是| Save
```

服务通过 [WorkReviews](../../../apps/service/src/engine/work-reviews.ts) 区分普通项目和工程的任务事件，明确拒绝优先于自动选择。关闭自动复盘会移除自动复盘作业，关闭学习还会清理复盘预约、游标和待处理复盘。已保存条目按来源版本重新核对，遗忘过的同版材料不会再次生成。

手动路径从[原工作台任务详情](../../../apps/web/src/features/task-detail/task-detail.tsx)或[工程任务详情](../../../apps/web/src/features/runtime/task/index.tsx)追到[知识客户端](../../../apps/web/src/engine/knowledge.ts)。原任务传入 `goalVersion`，工程任务传入 `goalRevision`，两者都按 [POST /knowledge/review 的操作契约](../../../packages/contracts/src/engine/knowledge.ts)绑定任务和目标版本。预览不直接保存。失败任务可单独复盘，自动流程会跳过失败结果。

## 5.7 历史复盘可以引用哪些依据

开启学习不会遍历全部旧聊天和历史任务。复盘前，[证据读取函数](../../../apps/service/src/engine/work-evidence.ts)把执行者自述和服务端能核实的检查分开。已入库的案例也可手动触发同组归纳。

```mermaid
flowchart TD
    Turn["会话直接开发的轮次"] --> Files["核对轮次结束、未撤销改动与公开回复"]
    Files --> Edit["提取目标、处理自述、变更文件数和命令成败数"]
    Edit --> Unknown["失败或效果待核对"]
    Task["工作台或工程历史任务"] --> Goal["核对任务归属、目标版本和结束状态"]
    Goal --> Reports["筛选公开报告与检查结果"]
    Reports --> Verified{"任务结果有何依据"}
    Verified -->|任务失败| Failed["记录失败"]
    Verified -->|缺乏对应复验| Unknown
    Verified -->|有对应合入后复验| Passed["列出复验通过的检查"]
    Unknown --> Evidence["生成带版本的复盘材料"]
    Passed --> Evidence
    Failed --> Evidence
```

直接开发中的命令成功次数不能证明正式验收通过。另一条独立路径是[离线回放脚本](../../../apps/service/scripts/knowledge-replay.ts)，它使用临时样例验证召回和版本变化。

## 5.8 用户查询与 Agent 读取如何分流

```mermaid
flowchart TD
    Home["工作台或工程知识库首页"] --> Local["ask-local 只提交问题"]
    Local --> Sources["发现获准的本机来源，分批检索"]
    Sources --> Answer["按归属整理事实、冲突与引文"]
    Answer --> Recheck{"返回前重新核对来源"}
    Recheck -->|通过| Show["显示结果和完整性提示"]
    Recheck -->|已变化| Retry["丢弃旧结果，提示重试"]
    Manage["管理页选择一个范围"] --> Search["knowledge/search 全文检索与规则排序"]
    Search --> Detail["按条目 ID 和版本查看详情"]
    Agent["Agent 自动召回或主动搜索"] --> Access["限制角色、任务和有效状态"]
    Access --> Rank["检索、复核来源和排序"]
    Rank --> Context["自动选择上下文，或按版本主动读取"]
```

[首页](../../../apps/web/src/features/knowledge/workspace-knowledge.tsx)使用[本机问答](../../../apps/service/src/engine/local-lookup.ts)，查询已有资料，不调用模型，也不写入学习队列。[管理页](../../../apps/web/src/features/knowledge/workspace-management.tsx)按范围查找条目。单范围接口 `/knowledge/ask` 另可返回直接答案、冲突、原文摘录或获准的模型回答。具体排序与查询限制见[检索与注入](../modules/memory/retrieval.md)。

## 5.9 怎样确认 Agent 真的拿到了正文

以 Git 工程为例。自动注入和主动读取都能留下记录。排查时应按同一角色、会话、运行和条目版本核对。

```mermaid
flowchart TD
    Request["当前角色的模型请求"] --> Roles["按项目和全局范围选角色记忆"]
    Request -->|开启知识召回| Query["根据分工、当前问题或任务目标选知识"]
    Roles --> Budget["共用正文与标题预算"]
    Query --> Budget
    Budget --> Payload["在最终请求中检查完整资料块并去掉临时标记"]
    Payload -->|收到成功响应或流事件| History["记录加载状态，区分正文、目录和省略"]
    Tools["Agent 主动检索"] --> Read["按权限和版本读取知识正文"]
    Read -->|成功| Evidence[("本次执行的读取记录")]
    History --> Evidence
    Evidence -->|同会话已获有效知识正文| Apply["TaskLead 可报告采用"]
    Apply -->|提供检查 ID| Check["另核对当前目标和接收后的检查结果"]
```

角色偏好和召回正文共用约 3,000 Token，角色记忆标题目录另有约 1,000 Token。仅出现标题不能证明正文已进入请求。工程侧由[请求观察器](../../../apps/service/src/engine/memory-context.ts)与[模型适配器](../../../apps/service/src/engine/agents.ts)记录，再从[任务记忆记录](../../../apps/web/src/features/runtime/task/memory-records.tsx)查看。原工作台由[资源上下文](../../../apps/service/src/resources/memory-context.ts)记录。接收、报告采用和检查通过分别取证。

## 5.10 按现象找回归用例

| 现象 | 先核对 | 对应用例 |
| --- | --- | --- |
| 切到 Git 工程后找不到原知识 | 项目真实目录、范围与文件接管 | [统一记忆](../../../apps/service/test/unified-memory.test.ts) |
| 开启学习后没有新条目 | 完整回复、启用时间、过滤和队列错误 | [学习队列](../../../apps/service/tests/knowledge-learning.test.ts) |
| 旧规则仍出现 | 原消息顺序、人工编辑和冲突状态 | [修订与防重放](../../../apps/service/tests/knowledge-reliability.test.ts) |
| 首页可查，Worker 没拿到 | 授权范围、正文预算和本次执行记录 | [本机问答](../../../apps/service/test/local-knowledge.test.ts) · [工程召回](../../../apps/service/tests/knowledge-runtime.test.ts) |

[总览](README.md) · [上一章](04-delivery.md) · [下一章](06-resources.md)
