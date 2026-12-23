# Agent-Devdesk 开发文档

[仓库首页](../../README.md) · [开发约定](../../AGENTS.md) · [能力与正式规格](capability-map.md) · [业务引擎接入](business-engine.md)

**第一次了解项目，先读[运行架构图册](architecture/README.md)。** 先看应用由哪些模块组成，再跟着一条消息进入具体流程。

[启动与工程](architecture/01-startup.md) · [会话与调查](architecture/02-sessions.md) · [共享开发与原任务](architecture/03-development.md) · [工程交付](architecture/04-delivery.md) · [记忆与知识库](architecture/05-memory.md) · [角色与模型](architecture/06-resources.md) · [工具与环境](architecture/07-tools.md) · [数据与恢复](architecture/08-data.md)

这里按业务行为组织文档。**维护当前 Git 工程先看模块手册，判断预期行为查正式规格，查看某次实测结果要核对当时的版本与环境。** 下列模块默认跟踪 `/api/v2`。普通项目和未分组也使用[统一知识库](knowledge.md)。原工作台 `/api` 的会话、任务操作和表结构单独列在后面。

## 按问题直接查

| 我想知道 | 先看 | 接着核对 |
| --- | --- | --- |
| 一句“以后默认……”什么时候会被记住 | [自动提取、冲突与遗忘](modules/memory/extraction.md) | [学习设置与权限](knowledge.md) |
| 为什么知识库搜到了，Worker 却不知道 | [搜索、问答和模型注入](modules/memory/retrieval.md) | [实际接收记录](modules/tasks/monitoring.md) |
| 调整提取或排序后，召回率有没有下降 | [回归方法和离线基线](modules/memory/regression.md) | [跨会话回放命令](modules/memory/recall-sample.md) |
| 自动记忆比人工维护 Markdown 节省多少时间，什么时候需要向量库 | [记忆系统升级路线](modules/memory/roadmap.md) | [同题任务对照](real-task-comparison.md) |
| 为什么有时直接回答，有时派多个 Agent | [Main 只读调查和共享发现](collaboration.md) | [正式 Worker 的依赖、互斥和并发](modules/tasks/dispatch.md) |
| Worker 已完成，谁来审查，失败如何返工 | [审查、回归与合入](modules/tasks/review.md) | [按执行与交付版本查证据](modules/tasks/monitoring.md) |
| 为什么换了提交或重启预览就要重测 | [网页验收与预览实例](modules/tasks/previews.md) | [旧证据失效条件](modules/tasks/review.md#为什么旧证据不能继续用) |
| 追加消息、工具搜索和压缩到底做了什么 | [会话与回复轨迹](modules/runtime/sessions.md) | [上下文窗口、费用和重试](modules/runtime/models.md) |

## 模块架构

下面以 Git 工程为例。Main 可以只读调查、直接在共享工作区开发，或在用户确认提案后进入独立任务。图中的反馈只表示满足条件的公开事件可供学习，验收仍需核对当前代码。

```mermaid
flowchart TD
    App[桌面与 Web 工作台] --> Project[工程实例与本地数据]
    Project --> Main[Main 会话]
    Main -->|需要独立调查| Team[当轮只读调查与共享发现]
    Team -->|结论与证据| Main
    Main -->|共享开发| Edit[当前目录按文件分工与编辑]
    Edit --> Check[会话检查、差异与撤销]
    Main -->|用户确认正式提案| Lead[TaskLead 与任务工作树]
    Lead -->|团队任务| Workers[Worker 分派与结果复核]
    Workers --> Review[来源检查与候选验证]
    Lead -->|小任务| Review
    Review -->|退改| Lead
    Review -->|按策略授权| Merge[本地合入与正式复验]
    Main -.合格用户原话.-> Learn[自动学习与版本治理]
    Workers -.公开回报.-> Learn
    Merge -.检查与合入记录.-> Learn
    Learn --> KB[工程知识库]
    KB -->|按角色与任务召回| Main
    KB -->|按角色与任务召回| Lead
    KB -->|按角色与任务召回| Workers
```

### 工程与运行时

| 模块 | 设计与维护入口 |
| --- | --- |
| [桌面服务、工程实例、数据隔离](modules/runtime/projects.md) | 项目登记、两套 API、运行实例、SQLite 目录、停止恢复 |
| [会话生命周期与活动轨迹](modules/runtime/sessions.md) | 接收、追加、停止、历史、快照和事件流 |
| [模型连接与上下文](modules/runtime/models.md) | 连接选择、工具、压缩、单次请求估价、重试与取消 |
| [角色、Harness 与技能](modules/runtime/roles.md) | 默认指令、资源选择、加载、执行权限与读取证据 |
| [局域网算力共享](compute-sharing.md) | 设备间数据范围、连接调度、用量与验收边界 |

### 记忆与知识库

| 模块 | 设计与维护入口 |
| --- | --- |
| [记忆总体设计](memory-architecture.md) | 角色记忆、工程知识、当轮调查、任务共享发现的作用域及设计目标 |
| [用户偏好、项目约定与跨任务复用](modules/memory/profiles.md) | 新会话按场景选择、检查经验分享、期限设置、复核与撤销 |
| [自动写入](modules/memory/extraction.md) | 来源、事件游标、队列、规则与模型提取、经验归纳、修订和遗忘 |
| [检索与注入](modules/memory/retrieval.md) | 全文索引、重排、问答引用、授权、预算和接收证据 |
| [效果回归](modules/memory/regression.md) | 写入精度、Hit@K、Recall@K、误召、接收覆盖、采用率与成本 |
| [跨会话样例](modules/memory/recall-sample.md) | 在临时工程复测改写问法、版本更新和角色隔离 |
| [后续升级](modules/memory/roadmap.md) | 真实模型收益评估、Embedding 混合检索、可选 Milvus 与跨设备共享的引入条件 |

### 任务开发与交付

| 模块 | 设计与维护入口 |
| --- | --- |
| [自主调查与共享记录](collaboration.md) | 调查员上下文、权限、预算、消息补充、冲突与证据复核 |
| [提案、授权与任务分派](modules/tasks/dispatch.md) | 小任务与团队任务、Worker 依赖、路径、结算、取消及恢复 |
| [审查与回归验证](modules/tasks/review.md) | 来源、候选、正式复验，人工或自动审批、证据失效、退改与合入 |
| [浏览器、原型与预览](modules/tasks/previews.md) | 浏览器会话、项目进程、原型快照、正式网页证据 |
| [监控与排障](modules/tasks/monitoring.md) | 看板与团队事件、成员用量、技能与记忆记录、历史版本差异 |

## 开发和验收

各模块末尾给出定向回归入口，命令默认从仓库根目录运行。修改应用时按[开发约定](../../AGENTS.md)追加类型检查和适用测试。测试工作台自身时使用临时目录与样例仓库，用户工程的候选审批和合入属于另一条业务流程。

| 资料 | 适用范围 |
| --- | --- |
| [能力对照表](capability-map.md) · [正式规格](../../openspec/specs/) · [进行中的变更](../../openspec/changes/) | 从业务行为定位规格、实现和回归文件 |
| [Pi 接入与验收](pi-capabilities.md) · [联网](pi-web-access.md) · [媒体](pi-media.md) · [终端](pi-terminal.md) | 工具权限、搜索来源、扩展连接、外部费用和项目终端 |
| [开发技能与产品技能](skills.md) · [前端第三方组件](../../apps/web/THIRD_PARTY_NOTICES.md) | 维护开发工具、用户资源和前端依赖 |
| [受控基准与真实模型](../../apps/service/benchmarks/harness/README.md) · [同题任务对照](real-task-comparison.md) · [历史验收记录](live-acceptance.md) | 区分受控回放、真实模型表现、浏览器和桌面证据 |
| [产品与实施方案](implementation-plan.md) · [持续演进规划](project-evolution.md) | 设计取舍、阶段目标和待验证方向 |
| [Pi 能力接入清单](pi-integration-checklist.md) | 工具与联网、会话、扩展和模型的接入现状、首批建议及验收条件 |

**原工作台与兼容入口**包括[角色与交接接口](role-workflow-api.md)、[原工作台分工和验收](orchestration.md#执行路径)、[资源配置与角色记忆](resources.md)、[原型和成果预览](previews.md)。原工作台服务测试位于 [test/](../../apps/service/test/)，Git 工程引擎测试主要位于 [tests/](../../apps/service/tests/)，Web 回归位于 [apps/web/test/](../../apps/web/test/)。

## 后续如何维护

- 实现细节按所属模块维护，跨模块用相对链接引用。保留原有设计稿和历史记录的时间与适用范围。
- 新模块写清用户入口、触发条件、调用链、持久化和权限、失败恢复、验证步骤与局限。新增入口时更新本页和[能力对照表](capability-map.md)。
- 规则或阈值有变化时，同查正式规格、当前变更、源码和测试。实测结论注明版本、数据集、成功与失败数及未覆盖项。
