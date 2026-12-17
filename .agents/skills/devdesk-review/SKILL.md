---
name: devdesk-review
description: 在 Agent-Devdesk 仓库开发或审查任务、会话、角色和交付功能时，按真实调用路径核对变更与验收证据。适用于本仓库的研发工作，不用于工作台内的项目验收。
---

# 核对 Agent-Devdesk 的开发变更

先把用户目标写成一条可观察的行为。沿相关入口检查即可。区分正在开发的工作台和工作台管理的目标仓库，后者的测试、归档与合入规则不要套用到前者。

## 按改动定位

从 `apps/web/src/features` 的操作和请求，追到 `apps/service/src/http` 的路由与服务。字段、状态或事件有变化时，同查 `packages/contracts`、持久化读取和重新打开页面后的展示。界面沿用 Radix Themes、现有语言资源与 `apps/web/src/styles/theme.css`。

- **主会话与提案**。核对 `workflow/discussions.ts` 的只读咨询、范围卡、临时提案和确认入口。用户改目标、换原型或重新生成后，旧版本还能否被确认？
- **角色与技能**。从 `workflow/role-run.ts`、`resources/resources.ts` 追到 `agent/agent.ts`。核对实际选中的项目、角色、工具与模型输入。区分可用索引、正文传入和成功读取。确认重新分配后历史记录仍对应旧运行。
- **分工与恢复**。在 `workflow/workflow.ts`、`workflow/orchestration.ts` 核对依赖、写入范围、取消后残留的文件以及重试时仍有效的结果。让测试覆盖本次变更影响的失败分支。
- **验收与合入**。沿 `workflow/proposals.ts` 和 `workflow/delivery.ts` 核对确认的提案版本、候选提交、验收批次与目标分支。检查换候选后，旧的成功记录能否错误地放行新版本。

以上服务路径均相对 `apps/service/src`。改到桌面拖放、进程生命周期或打包资源时，另查 `apps/desktop` 的原生入口。

## 如何交回

每条要求对应实际改动、验证入口和结果。按仓库 AGENTS.md 选择检查，测试从 `apps/service/test` 定位。模拟模型只验证调用路径，浏览器回归只覆盖实际操作的页面，原生行为需在桌面端单独核对。仅审查时保留工作区原样，先报告能复现的问题、触发条件、影响和代码位置。
