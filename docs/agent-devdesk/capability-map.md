# Agent-Devdesk 能力与规格

[开发文档总目录](README.md) · [运行时设计](README.md#工程与运行时) · [记忆设计与回归](README.md#记忆与知识库) · [任务开发与验收](README.md#任务开发与交付)

开发当前工作台时，从下表进入对应的正式规格。涉及多个角色或交付步骤时，沿表中的代码入口核对实际调用和验收场景。每个领域的 `spec.md` 定义应当满足的行为，实际通过情况以对应版本的运行记录为准。

正文结合本项目代码、共享契约和测试编写。这里的规格属于工作台自身，与用户项目中的 OpenSpec 变更分开维护。

[项目业务引擎](business-engine.md) 记录了新版服务与客户端的调用入口、数据边界及验证方式，另见 [PiDone 功能对照](business-engine.md#与-pidone-的功能对照)。下表同时保留原工作台入口，页面接入进度与服务能力分别核对。

## 从业务行为定位

下表中服务代码相对 [apps/service/src](../../apps/service/src/)，服务测试相对 [apps/service/test](../../apps/service/test/)，标为 `tests/` 的引擎测试相对 [apps/service](../../apps/service/)。Web 功能相对 [apps/web/src/features](../../apps/web/src/features/)。测试列给出复查入口，不代表这些测试覆盖全部规格。

| 领域 | 本项目的关键约定与差异 | 实现入口 | 验证入口 |
| --- | --- | --- | --- |
| [项目管理](../../openspec/specs/project-management/spec.md) | 普通目录可拟草稿，执行前需要 Git 基线。新版工程引擎登记时检查 Git。移除登记保留项目历史 | `workflow/workflow.ts`、`http/api.ts`、`storage/store.ts` | `workflow.test.ts` |
| [模型配置](../../openspec/specs/model-configuration/spec.md) | 工作区连接、项目角色字段覆盖、Main 会话偏好，测试和保存分开 | `http/api.ts`、`workflow/role-run.ts` | `agent.test.ts`、`roles.test.ts` |
| [角色运行机制](../../openspec/specs/agent-harness/spec.md) | 默认 Main 按阶段使用 Explore 与 Propose，角色主包可替换，工具权限由服务校验 | `engine/agents.ts`、`harness/`、`engine/workspace-policy.ts`、`agent/harness.ts` | `tests/agents.test.ts`、`tests/git-agent.test.ts`、`engine-policy.test.ts`、`harness-packages.test.ts`、`harness-sources.test.ts` |
| [角色记忆](../../openspec/specs/agent-memory/spec.md) | 项目与全局记忆分组，跨组维护由原 Main 会话确认 | `resources/memory-context.ts`、`resources/memory-tools.ts` | `memory-tools.test.ts` |
| [全部记忆与开发复盘](../../openspec/specs/agent-memory/spec.md) | [跨库管理、整批导入、预约与历史复盘](knowledge.md#从开发过程形成记忆) | `resources/memory-overview.ts`、`resources/memory-transfer.ts`、`engine/work-reviews.ts`、`engine/work-evidence.ts` | `test/memory-management.test.ts`、`test/workspace-work-reviews.test.ts`、`tests/work-reviews.test.ts` |
| [统一知识库](../../openspec/specs/agent-memory/spec.md) | [自动学习与召回](knowledge.md)分别控制，按来源更新约定，保护人工编辑，过滤无关偏好 | `http/workspace-memories.ts`、`engine/knowledge-learning.ts`、`engine/knowledge-statements.ts`、`engine/knowledge.ts`、`engine/knowledge-index.ts` | `test/unified-memory.test.ts`、`test/workspace-knowledge-context.test.ts`、`tests/knowledge-reliability.test.ts`、`tests/knowledge-runtime.test.ts` |
| [用户偏好与项目经验](../../openspec/specs/agent-memory/spec.md) | [按场景召回、跨任务分享、到期复核与撤销](modules/memory/profiles.md) | `engine/knowledge-preferences.ts`、`engine/knowledge-lifecycle.ts`、`engine/knowledge.ts` | `tests/knowledge-preferences.test.ts`、`tests/knowledge.test.ts` |
| [记忆效果评估](modules/memory/regression.md) | 分开统计搜索排名、自动选取、正文接收和最终采用 | `engine/memory.ts`、`engine/memory-context.ts`、`engine/memory-history.ts` | [万条片段基准](../../apps/service/scripts/knowledge-benchmark.ts)、[自动选取回放](modules/memory/recall-sample.md) |
| [自主调查与共享发现](../../openspec/specs/task-runtime/spec.md) | [Git 工程 Main 并行调查](collaboration.md)按轮次隔离，正式分工按任务目标版本共享，确认前复核证据 | `engine/collaboration.ts`、`engine/investigation.ts`、`engine/shared-board.ts`、`engine/agents.ts` | `tests/collaboration-runtime.test.ts`、`tests/investigation.test.ts`、`tests/shared-board.test.ts`、`tests/investigation-trace.test.ts` |
| [项目技能](../../openspec/specs/project-skills/spec.md) | 保留 13 个可选内置技能，区分自管副本、外部引用和角色分配 | `resources/`、`agent/agent.ts`、Web `resources/` | `external-skills.test.ts`、`bundled-skills.test.ts`、`resources.test.ts` |
| [任务运行时](../../openspec/specs/task-runtime/spec.md) | 主会话排队、按目标版本独立运行、分工互斥与依赖、只读咨询 | `http/engine.ts`、`engine/project-runtime.ts`、`engine/runtime.ts`、`engine/worker-dispatch.ts`、`workflow/orchestration.ts` | `project-engine.test.ts`、`tests/runtime.test.ts`、`tests/worker-dispatch.test.ts`、`worker-pool.test.ts`、`worker-result.test.ts` |
| [Git 工程交付](../../openspec/specs/openspec-delivery/spec.md) | [小任务与团队分派](modules/tasks/dispatch.md)、[来源检查、候选与正式复验](modules/tasks/review.md)、[共享任务失败后接手](modules/tasks/shared-recovery.md)、[执行记录](modules/tasks/monitoring.md) | `engine/runtime.ts`、`engine/engineering.ts`、`engine/delivery-verification.ts`、`engine/monitor.ts` | `tests/delivery-confirm-api.test.ts`、`tests/runtime-delivery.test.ts`、`tests/monitor-delivery.test.ts` |
| [共享开发](../../openspec/specs/git-execution/spec.md) | 当前分支协作、文件占用与分工、按轮撤销和复核 | `workspace/session-edits.ts`、`workspace/shared-workspace.ts`、`engine/workspace-workers.ts` | `shared-workspace.test.ts`、`tests/workspace-workers.test.ts` |
| [隔离任务的 Git 操作](../../openspec/specs/git-execution/spec.md) | 系统 Git、独立工作树、目标更新时刷新候选、本地快进合入 | `workspace/commands.ts`、`workflow/delivery.ts` | `workflow.test.ts` |
| [提案与交付](../../openspec/specs/openspec-delivery/spec.md) | 以清单、提案版本、候选及批次为准，新策略任务合入后正式复验 | `workflow/proposals.ts`、`workflow/workflow.ts`、`workflow/review-evidence.ts` | `workflow.test.ts`、`delivery-tools.test.ts` |
| [任务监控](../../openspec/specs/task-execution-monitor/spec.md) | 分工与工具回执按运行身份关联，历史检查分批展示 | `workflow/review-evidence.ts`、Web `task-detail/` | `review-evidence.test.ts`、`resources.test.ts` |
| [任务工作台](../../openspec/specs/task-workbench/spec.md) | 工程运行时隔离会话、看板和用量，消息中心定位原交付版本。原有会话保留 | Web `workbench/`、`runtime/`、`session/`、`task-board/`，服务 `previews/` | [工作台实测](live-acceptance.md)、 `session-name.test.ts`、`previews.test.ts`、[预览实测方法](previews.md) |
| [模型用量](../../openspec/specs/project-model-usage/spec.md) | 工作区累计和当日统计。缺价时只计 Token，新版服务另按项目、连接、任务和主会话提供明细 | `agent/model-usage.ts`、`agent/model-prices.ts`、`storage/usage.ts` | `model-prices.test.ts` |
| [角色验证与基准](../../openspec/specs/harness-benchmark/spec.md) | 用受控测试与真实模型验收分开衡量协作和交付，[本地基准](../../apps/service/benchmarks/harness/README.md)支持套件评分与脱敏导出 | `workflow/review-evidence.ts`、`verification/browser.ts` | `orchestration.test.ts`、[真实验收记录](live-acceptance.md) |
| [发行](../../openspec/specs/npm-distribution/spec.md) | 沿用上游目录名，实际发行目标为 Apple Silicon macOS 的应用与 DMG，无 npm 工作台发行入口 | [桌面资源打包](../../scripts/pack-sidecar.mjs)、[桌面服务](../../apps/desktop/src-tauri/src/service.rs) | [仓库发行检查](../../AGENTS.md)，独立数据目录启动和退出安装包 |

## 从一次调用复查技能隔离

1. 使用独立数据目录、临时用户目录和两个临时项目。先不导入技能，检查默认 Main 在调查和拟提案时分别收到相应阶段资源。普通咨询不应自动创建任务。
2. 在用户和项目 A 的技能目录准备两个同名、内容可辨的来源。刷新后检查发现列表、已加载的全局选择和项目角色分配。只加载全局来源时，不能由此推断任何角色已读正文。
3. 为 A 的某个角色选择项目来源。核对该角色的实际模型输入或成功读取记录。项目 B 不应获得 A 的候选或文件。重启、移除来源并再次刷新，确认既有引用不能悄悄改指同名来源。
4. 复查自管技能的重复导入、编辑和删除，确认原始目录不变。模型自主使用、界面操作和桌面安装包需分别取证。

## 规格维护

在仓库根目录运行以下命令核对正式规格。严格校验覆盖文档结构和规则，不执行应用测试。目标行为变化时，还需复查表中对应入口与跨模块影响。

```sh
apps/service/node_modules/.bin/openspec list --specs
apps/service/node_modules/.bin/openspec validate --specs --strict
```
