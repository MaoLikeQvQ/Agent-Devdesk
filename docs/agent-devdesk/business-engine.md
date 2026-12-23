# 项目业务引擎

[开发文档](README.md) · [工程身份和本地存储](modules/runtime/projects.md) · [会话与事件](modules/runtime/sessions.md) · [任务开发](modules/tasks/dispatch.md)

Agent-Devdesk 的本机服务在同一端口提供工作台接口和工程接口 `/api/v2`。所有会话入口使用[统一知识库](knowledge.md)。原有会话和任务保留各自的入口。详见 [Web 客户端](../../apps/web/src/engine/index.ts) 和 [服务端入口](../../apps/service/src/http/engine.ts)。

## 新建会话与打开工程

[工作台](../../apps/web/src/features/workbench/workbench.tsx)始终使用同一个[项目侧栏](../../apps/web/src/features/workbench/project-sidebar.tsx)。项目菜单的「打开项目」和项目行的「新建会话」都会检查工程是否已运行。前者优先打开已有内容，后者进入空白会话。两者都不会启动已停止的工程。

```mermaid
flowchart TD
    A[首页顶部新建会话] --> B[工作台未分组会话]
    C[添加项目或在项目行新建会话] --> D{该目录有运行中的工程吗}
    J[项目菜单打开项目] --> D
    D -->|没有| E[工作台项目会话]
    D -->|有| F[复用当前工程实例]
    G[在项目控制面板打开 Git 工程] --> H[启动或复用工程实例]
    K[选择工程历史会话] --> H
    H --> I[核对工程和会话身份]
    I --> L[在工作台内显示工程内容]
    F --> L
```

浏览最近会话列表不会启动工程。点击其中一条工程会话时，工作台按原工程和会话 ID 查找记录。切换到首页或其他项目后，已启动的工程继续运行。要恢复同一目录的工作台会话写入，先确认没有需要继续执行的任务，再到「项目控制面板」选择「停止」并确认。

## 普通文件夹与工程项目

| 操作 | 工作台接口 | 工程接口 |
| --- | --- | --- |
| 登记与讨论 | 允许普通文件夹 | 登记时核验 Git 根目录、元数据归属和系统 Git 2.43 以上版本 |
| 按范围拟提案 | 没有分支或提交时，在服务数据目录生成只供审阅的草稿。原项目仅供读取。已有基线时用独立工作树 | 从已提交版本读取 OpenSpec 配置、schema 和正式规格，在会话规划区生成 change |
| 执行与交付 | 复核提案、分支、提交和原型。普通草稿必须重新拟提案 | 根据已评审工件建立任务，按目标版本和交付版本核验检查证据 |
| 合入 | 确认时按所选按钮授权 | 新建时省略 approval 默认人工验收，明确选择 auto 才自动合入。历史记录保留原策略 |

小说、文档等非应用成果可以按文件和命令验收。正式任务仍需要 Git，方便保留原文、隔离多项改动和核对被验收的提交。整个过程可只使用本机 Git，无须远程仓库。服务不替用户初始化仓库或创建初始提交。普通草稿使用临时 OpenSpec 默认配置，准备好版本后按原范围重拟并重新审阅。重拟失败时保留上一份草稿。

## 接入一个已登记的工程

前端通过已有的桌面连接发起请求。开发浏览器通过 Vite 代理连接。以下片段演示从项目控制面板打开工程，`workspaceProjectId` 来自工作台快照。

```ts
const summary = await api.engine.openFromWorkspace(workspaceProjectId)
const project = api.engine.project(summary)
const snapshot = await project.snapshot()
const controller = new AbortController()
const events = project.subscribe(controller.signal, snapshot.lastSeq, onEvent)
```

- 原项目保留自己的 ID。登记桥接按真实目录复用新版 ID，返回本次启动的 runtimeId。切换对象时取消旧订阅。实例重启后重新取得项目摘要和快照。旧 runtimeId 无法接入新事件流。
- 读取操作可以并存。同一路径有活跃会话、排队输入、任务、咨询或预览时，先结束这些操作。新版运行期间原流程的任务和会话写入返回冲突。工作台仍可调整项目启动命令授权。退出前取消订阅，按需调用 `api.engine.stop(summary.id)`，有活动时需明确确认停止。
- 连接库按修订保存。用户明确选择后才可用 `api.engine.importWorkspaceModel({ connectionId, expectedRevision })` 在本机复制连接，修订号来自 `api.engine.models.settings()`。接口不返回密钥。新引擎使用自己的模型分配、技能选择和记忆。
- 原数据库保留在数据目录。新项目数据位于 `engine/projects/<项目 ID>/`，公共连接和全局记忆位于 `engine/`。不自动搬迁原历史或用户配置。删除登记与清空任务回收站是独立动作。

## 从工作台使用项目运行时

首页打开「项目控制面板」，选择已登记的 Git 项目并点击「打开」。在[工程内容区](../../apps/web/src/features/workbench/project-content.tsx)顶部切换任务看板、任务演进和项目文件。点右上角「工程操作」可查看会话列表、消息中心和运行设置，也可打开项目控制面板。工作台会话仍可从同一侧栏进入，在其中查看项目文件不会启动运行时。

| 入口 | 可以做什么 | 使用范围 |
| --- | --- | --- |
| 项目菜单与标签页 | 打开其他项目、切回原项目，浏览器还可在新标签页打开运行中的项目 | 关闭标签页保留运行实例。刷新只恢复已有实例，停止项目需要确认 |
| 会话与并排查看 | 用 `@` 选择文件，`$` 选择技能，`/resume` 切换会话，`/model` 打开模型设置。宽度足够时可并排查看文件、看板或任务演进 | Main 另支持 `/new` 和 `/thinking`。同一标签页刷新保留输入文字与引用，待发送的附件只保存在内存中 |
| [Main 并行调查](collaboration.md) | 直接提问或指定并行调查，在回复活动中查看调查短名、状态和用量 | Main 按需分派临时只读调查员，停止回复会取消尚未结束的调查 |
| [工程知识库](knowledge.md) | 搜索原文、查看引用、管理文档和约定，分别设置自动学习和 Agent 知识召回 | 工程资料按来源和角色授权，临时调查发现不会自动成为长期规则 |
| 会话中的原型 | 切换方案、放大、查看源码、打开独立预览。目录原型还可导出 ZIP | 原型可用 `window.piPreview.setView({ page: 'details' })` 报告浏览位置，重新打开时从 `window.piPreview.view` 读取。切换方案会清空位置。独立预览链接临时有效，停止项目后失效 |
| 任务看板与演进图 | 按标题、编号或标签定位任务，进入详情查看成员、日志、记忆和技能使用 | 消息中心的待审提醒保留交付版本。仅在目标版本一致时显示采用的原型供对照 |
| 运行设置 | 管理模型、角色、用量和提醒，恢复回收站任务，选择任务导出执行记录 | 执行记录可能含项目内容，分享前请检查。恢复任务后需手动继续 |
| 全局技能库 | 发现外部技能、保存加载选择，或创建和维护自管技能 | 在具体项目的「运行设置 → 角色与技能」分配给角色。是否实际使用可从任务详情核查 |

## 与 PiDone 的功能对照

对照基准为 [PiDone 0.6.0](https://github.com/pphboy/pidone/tree/1d547fb9874b3a90ce83fc4e7467bb9bae6b4474) 的固定提交。下面记录截至 2026-12-17 源码核查中仍存在的差距。

| 领域 | 待补齐的操作 |
| --- | --- |
| 交付验收 | 历史完成消息打开对应的交付版本，按所选版本和实例状态控制成果链接，标记当前和历史检查证据，按版本保留返工草稿并接入 TaskLead 验收对话 |
| 会话与原型 | 保留提问卡勾选项，接入提案目录阅读，支持会话、任务和交付版本的直接链接。独立原型窗口仍缺方案切换及返回来源 |
| 任务排查 | 日志跟随与阅读位置保护，成员用量对比，记忆快照跳转，以及恢复前从回收站查看完整任务详情 |
| 项目与技能 | 展示项目准备状态，接入同名技能替换确认、项目技能正文浏览及角色分配矩阵。首次使用目前提供技能提示和模型设置入口 |

原工作台使用 `/api`，工程运行时使用 `/api/v2`。项目登记能连接两套入口，工作台模型连接可按需导入工程引擎。技能选择、记忆、会话和任务历史仍分别维护。当前没有跨两套历史记录的统一查询或批量迁移入口。

此前已在临时项目中验证项目切换、草稿恢复、技能分配、原型交互、看板筛选、回收站恢复和导出。真实模型的验证范围以对应的场景和日期为准。当前界面的完整交付链路以及 macOS 原生拖放、通知、独立窗口和安装包仍需单独复验。详见 [验收记录](live-acceptance.md)。

## 业务与验证入口

下表的服务模块位于 [engine](../../apps/service/src/engine/)，服务回归位于 [tests](../../apps/service/tests/) 和 [test](../../apps/service/test/)。

| 业务 | 服务模块 | 关键检查 |
| --- | --- | --- |
| 登记、启动、停止、移除、重新打开、文件查询 | project-registry、project-runtime、project-files | 同一 Git 元数据不能重复登记，核对实例身份、请求释放和数据隔离 |
| 主会话、附件、排队、提问、原型和提案 | runtime、attachments、prototype-files、change-reader | 范围确认、原型快照、提案身份、队列恢复与取消 |
| 只读调查与共享发现 | collaboration、investigation、shared-board、project-files | 并发和预算、定向补充、停止传播、目标版本隔离、文件变化后证据失效 |
| 工程知识库 | knowledge、knowledge-learning、knowledge-statements、knowledge-index | 版本更新与冲突、召回相关性、来源权限、遗忘后防止同一来源重放 |
| 三角色、技能、记忆与模型 | agents、agent-resources、memory、model-settings、workspace-policy | Main 仅能写当前范围草稿与本会话编辑中的原型。项目启动工具要求原项目绑定和命令授权。只读复核 Worker 不可写文件或执行 Shell |
| 分工、取消、依赖、并行和结算 | worker-dispatch、work-item-result、worker-observability | 采用工作台配置的工具及 Worker 并发数。独占与并行分工分别检查，文件工具核对分工路径 |
| 交付、返工与恢复 | engineering、runtime-delivery、delivery-store、delivery-verification | 独立工作树、候选预览、证据、版本审批、合入、正式复验及中断恢复 |
| 任务监控、计时、消息、用量与导出 | monitor、model-usage、routes、store | 按项目、连接及任务查询，消息已读按项目保存，成员状态按事件更新，任务支持回收与导出 |
| 角色基准 | [题库和命令](../../apps/service/benchmarks/harness/README.md) | 12 题、三套题库、单人和多角色、版本对比、独立验收与报告导出 |

工作台角色工具与并发配置在新版项目启动时读取。允许的命令和扩展以用户权限运行，文件工具边界不能隔离任意系统命令。只对可信项目、模型和扩展开放执行能力。

## 本地复查

```sh
pnpm typecheck
pnpm test:web
pnpm --dir apps/service exec tsx --test test/project-engine.test.ts test/engine-policy.test.ts test/workflow.test.ts
pnpm --dir apps/service test:engine
pnpm build
```

受控模型验证 SDK 收到的工具、事件和状态，不代表真实模型能自主完成业务。实际模型、桌面安装包和每个页面接入需要分别验证。基准的 run 命令会调用所选模型并产生用量，要求本地有已提交的源码版本。
