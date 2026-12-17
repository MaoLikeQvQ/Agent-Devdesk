# Agent-Devdesk 开发指引

- 使用 pnpm workspace 管理 Web、桌面、服务和共享契约。前端、服务各自声明实际使用的依赖，接口类型由 `packages/contracts` 维护。
- 桌面层负责窗口和本地服务生命周期；React 工作台位于 `apps/web`，功能归入 `src/features`，交互控件使用 Radix Themes，轻动画使用 Animate UI。浅色与深色从 `src/styles/theme.css` 读取语义变量；任务状态、授权校验、版本和验收条件由服务端负责。
- 服务端按 HTTP API、任务状态机、持久化、文件与命令、Agent 和浏览器适配划分。调用外部能力时保留超时、取消、来源和版本信息。
- 首版文案写简体中文。固定界面文案纳入语言资源。用户文字、代码、Agent 输出和原始日志保留原文。
- 维护任务状态时同时检查 OpenSpec 提案版本、实际 Git 提交和检查证据。每个任务在自己的 worktree 实施，目标仓库合入通过显式动作。
- 修改前端、服务或契约后运行 `pnpm typecheck` 和适用的 `pnpm test`。桌面集成开发检查运行 `cargo check --locked`。发行阶段使用 `pnpm build:desktop --ci`，然后在临时数据目录核对安装包启动和退出。
- 新引入的第三方组件注明源码、版本、许可和改动。项目方案位于 `docs/agent-devdesk/implementation-plan.md`。

## 开发本仓库

- 开发工具从 [`.agents/skills/`](.agents/skills/) 读取项目技能。产品供用户导入的 [`skills/`](skills/) 独立维护。修改开发指引时只改前者。
- 新增、调整或审查工作台界面时使用 [ai-workspace-ui](.agents/skills/ai-workspace-ui/SKILL.md)。审查任务、会话、分工与交付流程时使用 [devdesk-review](.agents/skills/devdesk-review/SKILL.md)。
- 采用 OpenSpec 时，按需求从探索、提案、修订、实施、验证、同步或归档中选择[对应的开发技能](docs/agent-devdesk/skills.md#仓库开发技能)。从仓库根目录运行 `apps/service/node_modules/.bin/openspec`，规格与变更保存在本仓库的 `openspec/` 中。普通咨询和小改动无需先建提案。
- 修改业务行为前，按[能力对照表](docs/agent-devdesk/capability-map.md)定位[正式规格](openspec/specs/)，同时核对当前变更和相关测试。更新正式规格后执行 `apps/service/node_modules/.bin/openspec validate --specs --strict`。
