# Agent-Devdesk 开发指引

- 使用 pnpm workspace 管理 Web、桌面、服务和共享契约。前端、服务各自声明实际使用的依赖，接口类型由 `packages/contracts` 维护。
- 桌面层负责窗口和本地服务生命周期；React 工作台位于 `apps/web`，功能归入 `src/features`，交互控件使用 Radix Themes，轻动画使用 Animate UI。浅色与深色从 `src/styles/theme.css` 读取语义变量；任务状态、授权校验、版本和验收条件由服务端负责。
- 服务端按 HTTP API、任务状态机、持久化、文件与命令、Agent 和浏览器适配划分。调用外部能力时保留超时、取消、来源和版本信息。
- 首版文案写简体中文。固定界面文案纳入语言资源。用户文字、代码、Agent 输出和原始日志保留原文。
- 维护任务状态时同时检查 OpenSpec 提案版本、实际 Git 基线、工作区变更和检查证据。
- 修改前端、服务或契约后运行 `pnpm typecheck` 和适用的 `pnpm test`。桌面集成开发检查运行 `cargo check --locked`。发行阶段使用 `pnpm build:desktop --ci`，然后在临时数据目录核对安装包启动和退出。
- 新引入的第三方组件注明源码、版本、许可和改动。项目方案位于 `docs/agent-devdesk/implementation-plan.md`。

## 工作区与多 Agent 协作

- 日常开发、修复和联调默认使用当前工作区、当前分支。多个 Agent 共享代码，按模块和文件分工，不为每个任务或成员自动创建分支或 worktree。
- 开始前核对分支、暂存和未暂存改动及未跟踪文件。保留用户和其他任务的变更及暂存状态。同一文件的写入先协调顺序，动笔前重读最新内容，发现冲突先协调再继续。
- 各成员及时同步接口变化、修改范围和验证结果。主 Agent 协调冲突，统一审查整体差异并对最终版本回归。验收后相关代码发生变化时重新验证。
- 子 Agent 不自行切换分支、暂存、提交、回滚或清理工作区。提交、合并、推送由主 Agent 按用户明确授权执行。
- 用户明确要求隔离，或独立版本试验等确需独立环境时才使用 worktree。集中放在已忽略的隐藏目录或工具管理目录中，不在项目同级新建目录。隔离成果通过显式操作合入。

## 开发本仓库

- 开发工具从 [`.agents/skills/`](.agents/skills/) 读取项目技能。产品供用户导入的 [`skills/`](skills/) 独立维护。修改开发指引时只改前者。
- 新增、调整或审查工作台界面时使用 [ai-workspace-ui](.agents/skills/ai-workspace-ui/SKILL.md)。审查任务、会话、分工与交付流程时使用 [devdesk-review](.agents/skills/devdesk-review/SKILL.md)。
- 采用 OpenSpec 时，按需求从探索、提案、修订、实施、验证、同步或归档中选择[对应的开发技能](docs/agent-devdesk/skills.md#仓库开发技能)。从仓库根目录运行 `apps/service/node_modules/.bin/openspec`，规格与变更保存在本仓库的 `openspec/` 中。普通咨询和小改动无需先建提案。
- 修改业务行为前，按[能力对照表](docs/agent-devdesk/capability-map.md)定位[正式规格](openspec/specs/)，同时核对当前变更和相关测试。更新正式规格后执行 `apps/service/node_modules/.bin/openspec validate --specs --strict`。
