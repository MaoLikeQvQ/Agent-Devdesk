# 任务监控与证据追踪

[开发文档](../../README.md) · [分派与恢复](dispatch.md) · [审查与交付](review.md) · [监控规格](../../../../openspec/specs/task-execution-monitor/spec.md)

判断「Worker 已完成，为什么还不能合入」时，先查分工结果，再查交付版本。监控负责展示运行事实，审批权限和检查有效性由交付服务核验。

## 主会话工具摘要

连续的命令、读取、搜索和编辑折叠为一行。展开后按实际调用顺序查看项目相对路径、搜索词、范围和文件筛选。目录未传时显示实际默认范围。长内容可以用 Tab 聚焦，再用 Enter 或空格展开。缺少详情的旧记录不推断搜索条件。

两套主会话共用 [ActivityRecorder](../../../../apps/service/src/activity-trace.ts) 和 [SessionActivity](../../../../apps/web/src/features/session/session-trace.tsx)。服务发布前分别检查路径、搜索词和筛选值，凭据、项目外链接和无法确认的目标显示为已隐藏。调用标识关联开始与结束，公开记录不附带整份参数或工具结果。本机命令详情继续使用独立授权接口。

服务回归见 [主会话记录](../../../../apps/service/tests/main-file-trace.test.ts) 与 [公开字段测试](../../../../apps/service/tests/activity-trace.test.ts)。在 Web 开发服务打开 `/test/session-trace.html?targets&dark&narrow` 可检查窄屏下的键盘操作与换行。

## 从页面定位记录

[任务客户端](../../../../apps/web/src/engine/project.ts) 以下列路径读取 Git 工程任务。路径相对 `/api/v2/projects/:projectId/tasks/:id`。先核对工程与任务，再核对下表中的标识。

| 问题 | 读取入口 | 关联方式 |
| --- | --- | --- |
| 谁还在执行 | [团队视图](../../../../apps/web/src/features/runtime/task/team.tsx) 与 `/monitor/team` | 当前目标版本下查分工 ID、依赖和成员状态。显示名可重复 |
| 哪一次执行失败 | `/monitor/executions/:executionId`、[事件日志](../../../../apps/web/src/features/runtime/task/event-log.tsx) | 对齐执行 ID、起止时间、工具活动与工作项结果。取消后的文件变更还需检查工作树 |
| 成员看到了什么 | `/skill-usage`、`/memory?view=records` | 核对调用身份和版本。目录提示、成功读取、自动注入和实际采用分别判断 |
| 为什么用量不一致 | `/monitor` 和[用量采集](../../../../apps/service/src/engine/model-usage.ts) | 对照监控覆盖数、会话与任务统计范围。缺报保留未知，缓存命中率与知识召回率无关 |
| 交付是否有效 | `/deliveries/:revision`、该版本的 `/diff` 与 `/evidence/:evidenceId`、`/reports/:checkId` | 按目标版本、交付版本、候选、阶段及代码提交核对最新检查。旧消息指向的版本可能已被替换 |

## 实时状态与历史状态

[团队更新](../../../../apps/web/src/engine/team.ts)把实时成员变化与团队快照按事件序号合并，忽略过期补丁，避免已结束成员被迟到的运行中消息覆盖。临时输出中断时先重新读取团队和执行详情，随后检查[会话事件订阅](../runtime/sessions.md)。

[监控服务](../../../../apps/service/src/engine/monitor.ts)按执行 ID 关联持久化快照、事件和模型活动。切换目标或重新执行时要分开看各次尝试。用量汇总要同时看 `coverage.recorded`、`total` 和 `complete`。仅部分成员有用量时，已知总数不能代表全部成本。

例如退款任务中，页面 Worker 提交了修复，依赖它的联调用例仍可能失败。查联调分工的执行结果，确认它测的是本次修改。再对照交付页查最新候选的正式检查，合入后另查正式复验。不要用页面成员的单项成功放行整条链路。

## 回归

```sh
pnpm --filter @agent-devdesk/service exec vitest run --maxWorkers=2 \
  tests/monitor-execution.test.ts tests/monitor-delivery.test.ts
```

重点检查 SDK 会话重开后旧执行用量保持原样、后续调用只算增量，两个并行任务先后合入时交付差异不混入其他任务。页面另测刷新、切换任务和从历史提醒打开旧版本。
