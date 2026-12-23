# Agent-Devdesk 运行架构图册

[仓库首页](../../../README.md) · [开发文档](../README.md) · [能力与规格](../capability-map.md) · [从启动读起 →](01-startup.md)

第一次看项目，先读这一页的三张图。想追一次操作，就从下表选择入口。各章先画业务流程，再给出代码和测试位置。实线表示调用、流转或数据读写，虚线表示条件触发、反馈或契约依赖。菱形表示分支，圆柱表示存储。

## 第一层 · 整个 App 由什么组成

桌面壳启动本机服务，工作台把用户操作交给服务。服务持有会话、任务状态和工具权限，调用模型并操作获准的项目。浏览器开发版沿用同一套 Web 代码。

```mermaid
flowchart TD
    User["用户"] --> Shell["Tauri 桌面壳"]
    Shell -->|加载界面| Web["React 工作台"]
    Shell -->|管理进程| Service["本机 Node 服务"]
    Web -->|HTTP 请求| Service
    Service -->|快照与事件| Web
    Service --> Flow["会话与任务调度"]
    Service -->|用户打开脱敏窗口并检查| Privacy["本机中英文实体识别"]
    Flow --> Agent["角色、模型与工具"]
    Flow --> Data[("运行记录与证据")]
    Agent --> Files["项目文件与 Git"]
    Agent --> Provider["模型与外部能力"]
    Flow --> Knowledge[("记忆与知识库")]
    Knowledge -->|授权范围内的上下文| Agent
```

Web 和本机服务共同使用 [packages/contracts](../../../packages/contracts/src/) 定义的请求、状态和事件。开发浏览器通过 Vite 访问同一类接口，跳过桌面壳。

| 从哪一层开始 | 这一章能回答什么 |
| --- | --- |
| [01 启动与工程](01-startup.md) | 窗口如何连到服务，普通目录和 Git 工程如何分流，谁能写同一目录 |
| [02 会话与调查](02-sessions.md) | 一句话发给谁，如何追加、调查、停止，刷新后为什么还能看到回复 |
| [03 共享开发与原工作台任务](03-development.md) | 谁能改当前文件，如何授权、分工、验证和撤销，原工作台怎样创建任务 |
| [04 Git 工程任务与交付](04-delivery.md) | 提案确认后怎样隔离实施，哪一版代码可以合入，失败后从哪里接续 |
| [05 记忆与知识库](05-memory.md) | 对话和执行结果如何提取、更新、检索，怎样确认 Agent 实际收到 |
| [06 角色、模型与算力](06-resources.md) | 谁决定可用技能、模型和工具，如何处理上下文、重试、用量和算力共享 |
| [07 工具与运行环境](07-tools.md) | 终端、预览、原型、浏览器、联网、媒体和扩展各自在什么范围运行 |
| [08 数据、监控与恢复](08-data.md) | 数据写在哪里，如何追踪执行证据和恢复历史，[本地脱敏](08-data.md#85-本地脱敏在什么时候调用模型)怎样使用双语模型、何时发送副本 |

## 第二层 · 从一句话到结果

以“看看保存按钮为什么没反应”为例，主会话（Main）可以先查事件绑定。如果用户接着要求修复，工作区选择和授权会决定代码写在哪里。需要走正式交付时，确认的提案会绑定执行范围。图中从 Main 发起，任务详情也有自己的操作入口。

```mermaid
flowchart TD
    Input["用户在 Main 提出问题"] --> Scope{"有项目目录吗"}
    Scope -->|无| Chat["未分组对话"]
    Scope -->|有| Goal{"这次需要什么结果"}
    Goal -->|解释或定位| Read["Main 查资料，按需只读调查"]
    Goal -->|直接修改| Edit["共享工作区按权限编辑"]
    Goal -->|隔离实施| Plan["拟提案，核对范围与基线"]
    Plan --> Decide{"用户确认且执行条件满足吗"}
    Decide -->|否| Draft["保留讨论或调整草稿"]
    Decide -->|是| Task["独立任务工作树与 TaskLead"]
    Task --> Verify["分工、审查和候选验证"]
    Verify --> Merge["按授权合入与复验"]
    Edit --> Diff["检查当前文件，展示差异与撤销入口"]
    Chat --> Result["回到会话或任务详情"]
    Read --> Result
    Draft --> Result
    Diff --> Result
    Merge --> Result
    Result -.符合学习条件的事件.-> Learn["学习与检索"]
    Learn -.供后续会话选用.-> Input
```

**同一个保存按钮问题，可以沿三条路径往下读。**

| 用户接着说 | 代码会怎样变化 | 从哪里看结果 |
| --- | --- | --- |
| “先帮我定位原因。” | Main 自查或派只读调查员，不写文件 | [2.4 调查](02-sessions.md#24-git-工程-main-如何并行调查) → [2.5 回复记录](02-sessions.md#25-为什么刷新后还能看到回复) |
| “直接在当前分支修好。” | Main 或共享开发成员按文件修改当前目录 | [3.2 文件分工](03-development.md#32-多个成员怎样协作修改) → [3.3 差异与撤销](03-development.md#33-怎么复查和撤销) |
| “单独建任务，验收后再合入。” | 用户确认提案后，任务负责人（TaskLead）在独立工作树实施，按需分派执行成员（Worker） | [4.2 提案确认](04-delivery.md#42-确认的是哪一份计划) → [4.6 候选验证](04-delivery.md#46-从任务工作树生成合并候选) → [4.7 合入与复验](04-delivery.md#47-审批写入本地分支和正式复验) |

切换到隔离模式会限制会话直接编辑，创建任务仍有提案与执行检查。后续若希望复用本次经验，可以接着看[开发复盘](05-memory.md#56-开发复盘怎样进入知识库)和[下次调用收到的正文](05-memory.md#59-怎样确认-agent-真的拿到了正文)。

## 第三层 · 请求实际走哪一套服务

同一个 Git 目录可能有两份会话历史。工作台用同一个侧栏列出最近会话，点开后按来源定位。判断调用链时先找请求前缀，再看项目和会话身份。

```mermaid
flowchart TD
    UI["工作台与项目侧栏"] --> API["同一 Fastify 服务"]
    API --> Old["工作台接口 /api"]
    API --> Engine["工程引擎 /api/v2"]
    Old --> Discussions["Discussions 与 Workflow"]
    Old -->|从已有项目打开工程| Bridge["按真实目录查登记"]
    Bridge --> Manager["工程运行时管理器"]
    Engine --> Manager
    Manager --> Runtime["每个运行工程一个 Runtime"]
    Discussions --> Original[("工作台 data.sqlite")]
    Runtime --> DB[("每工程 pidone.sqlite")]
    Discussions -.按目录复用.-> KB[("对应知识库")]
    Runtime --> KB
    Discussions --> Shared["共用的会话编辑与外部能力"]
    Runtime --> Shared
```

| 追踪对象 | Web 入口 | 服务入口 | 核对重点 |
| --- | --- | --- | --- |
| 首页、普通项目、未分组和原有任务 | [工作台](../../../apps/web/src/features/workbench/workbench.tsx) · [客户端](../../../apps/web/src/shared/api/client.ts) | [工作台路由](../../../apps/service/src/http/api.ts) · [流程](../../../apps/service/src/workflow/) | 原项目 ID、会话 ID、任务 ID |
| Git 工程 | [工程内容区](../../../apps/web/src/features/workbench/project-content.tsx) · [工程客户端](../../../apps/web/src/engine/) | [桥接](../../../apps/service/src/http/engine.ts) · [项目路由](../../../apps/service/src/engine/routes.ts) | 工程 ID、运行实例 ID、会话或任务 ID |
| 跨层字段、事件、状态 | [共享契约](../../../packages/contracts/src/) | [工程契约](../../../packages/contracts/src/engine/) | 同名字段要按所属 API 解释 |

图册记录当前工作区的实现。核对预期行为见[正式规格](../../../openspec/specs/)，查一次实测的环境和局限见[验收记录](../live-acceptance.md)。[持续演进规划](../project-evolution.md)和[记忆升级路线](../modules/memory/roadmap.md)单独维护。修改业务入口时，先更新对应章节的分支与源码链接，再检查本页的跨模块关系。
