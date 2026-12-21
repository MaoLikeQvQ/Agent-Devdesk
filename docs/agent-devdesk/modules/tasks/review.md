# 任务开发 · 审查、回归与交付

[开发文档](../../README.md) · [提案与分派](dispatch.md) · [交付规格](../../../../openspec/specs/openspec-delivery/spec.md) · [Git 规格](../../../../openspec/specs/git-execution/spec.md)

适用于 Git 工程 `/api/v2` 新建的团队任务和小任务。查看任务详情的「交付验收」时，先选交付版本，再核对目标、差异、正式检查和证据。**Worker 报告完成、候选获准合入、目标分支已更新、任务完成是四个独立事实。**

## 谁负责审查

- **TaskLead 复核实现**。对照已确认的验收条件与 OpenSpec TODO，检查实际差异、前置产物、被测版本、失败和未测范围。默认团队流程由 TaskLead 负责，可按需要安排独立复核，没有固定的第四个审查角色。发现缺口时给出复现步骤、预期与实际差异、修复范围和复测负责人，按[分派规则](dispatch.md)重派。小任务由 TaskLead 自行修复。
- **运行时核实证据和版本**。阻止在途分工与交付操作竞争，校验已确认目标、候选身份、最新检查、材料完整性和审批权限。模型的结论无法替代检查回执。
- **用户或固定审批策略授权**。人工审批时，用户判断结果是否满足需求，可以补问、要求运行、退回修改或批准。自动审批仍需通过同一组候选验证。服务能校验记录与结果，但测试断言是否覆盖业务风险需要审查者判断。

## 三次检查分别验证什么

| 阶段 | 运行位置与目的 | 通过后允许的动作 |
| --- | --- | --- |
| 来源 `source` | 在任务工作树用 `run_check` 创建检查点并运行测试，检查提交、工作区和目标版本未漂移 | `prepare_delivery` 检查计划和非空、全部完成的 TODO，准备隔离候选 |
| 候选 `candidate` | 在独立检出目录按需归档 OpenSpec 变更，结合目标分支当前提交生成实际合并候选。对该候选重新运行正式检查并取证 | 用 `submit_delivery` 提交受管证据、成果摘要、使用方式、限制与未验证项，进入审批流程。此时准备候选本身没有写入目标分支 |
| 正式复验 `integrated` | 获授权的候选已应用到本地目标分支，任务工作树已同步。重新运行正式检查及适用的浏览器或材料验证 | TaskLead 核实清单和本阶段证据后用 `finish_task` 提交总结。只有该步骤成功才显示任务完成 |

即使候选与正式版本的 Git SHA 一样，阶段也不同，必须独立复验。后台可用 `run_delivery` 连续执行当前阶段的检查，按回执补齐缺项。准备、提交、批准、合入和完成各有条件，组合工具不会一次性替用户批准。

### 网页与非应用如何取证

两类交付在候选和正式阶段都要求该阶段**最新一次正式测试退出码为 0**。用户确认的验收类型决定附加要求。

| 类型 | 应取得的证据 | 典型误判 |
| --- | --- | --- |
| 网页 `web`，含混合或未明确类型的任务 | 用 `start_preview` 启动当前版本的受管实例，用 `browser_check` 在同一次检查内执行交互与断言。检查须有结果及有效截图回执，审批或完成时仍要验证实例可达 | 编译通过、打开页面、模型描述正常或上一实例的截图都不足以证明当前行为 |
| 命令验收 `non_application`，限明确的文件、报告或命令成果 | 以 `register_delivery_material` 登记当前提交的受跟踪文件，或提供对应阶段可查的成功命令结果。命令生成物由 `run_check.outputs` 登记，路径相对 `PIDONE_DELIVERY_OUTPUT_DIR` | 任意本地路径、来源阶段输出或已丢失的产物不能证明当前版本 |

首次送审需要非空证据。补证时用 `submit_delivery` 只追加 `evidence`，已有说明和决定不因补证而被重写。当前待审候选的补证须来自用户发起的验收调用。正式复验按本阶段要求重新取证。网页检查步骤参见[预览文档](../../previews.md)。

## 审批、退改与中断恢复

下面的箭头表示交付版本的状态变化。任务本身另有运行、暂停、失败等状态。

```mermaid
flowchart TD
    A[候选通过并提交] -->|人工| B[pending_review 待审批]
    A -->|自动| C[authorized 已授权]
    B -->|批准当前版本| C
    B -->|说明问题| D[changes_requested 返工]
    D --> E[修改后重新检查来源和新候选]
    E --> A
    C --> F[applying 应用到本地目标分支]
    F --> G[syncing 同步任务工作树]
    G --> H[verifying 正式复验]
    H -->|检查通过且完成清单| I[completed 已完成]
```

人工验收从 [交付页](../../../../apps/web/src/features/runtime/task/delivery.tsx) 读取当前版本。以下[路由](../../../../apps/service/src/engine/routes.ts)相对 `/api/v2/projects/:projectId/tasks/:id/deliveries/:revision`。

- `GET` 详情返回决策能力和可用的 `decisionToken`，差异与材料分别从 `/diff`、`/evidence/:evidenceId` 读取。历史版本可查，不能替当前版决定。
- `POST /request` 发送消息或请求运行。团队任务可临时委派单项只读复核，不能在验收调用里派发实施批次。用户明确要求修改当前实现时，TaskLead 可用 `task_chat_feedback` 绑定本次用户原文退改。普通问答不授予合入权限。
- `POST /decision` 需带当前决策凭据。选择 `request_changes` 须附反馈，退回原任务修改。若改变目标或验收标准，交给 Main 重新确认。选择 `approve` 后运行时再次核对候选和证据，受理回执只表示决定已记录。

### 为什么旧证据不能继续用

[验证器](../../../../apps/service/src/engine/delivery-verification.ts)按 `taskId`、`goalRevision`、`deliveryRevision`、`candidateId`、`phase` 和 `codeSha` 对齐检查，网页还要匹配 `instanceId`。同一目标可以因返工产生多个交付版本。[交付存储](../../../../apps/service/src/engine/delivery-store.ts)分别记录决定、应用意图、实际应用结果和同步结果。

| 异常 | 恢复方式与检查点 |
| --- | --- |
| 新测试失败、预览重启、材料不可读 | 最新失败优先。核对检查命令和退出码，重启后在新实例重跑浏览器断言，补回可核实的证据。不得挑选旧成功结果 |
| 目标分支前进或候选漂移 | 核对预期与当前 SHA，旧候选不能沿用批准。检查差异并生成新候选，重新验证和授权 |
| 有分工未清理或验收操作繁忙 | `WORKERS_ACTIVE` 时等分工结算，`DELIVERY_BUSY` 时检查进行中的验收请求和待答问题。完成后刷新当前版本再决定 |
| 应用时中断，是否写入未知 | 运行时先核对持久化意图和真实 Git 状态。确认已写入就从同步继续，确认未写入才可重新应用。无法确认时保留现场并报告阻塞 |
| 已合入但同步或正式复验失败 | 查看 `application`、`synchronization` 和本阶段检查。先解决未完成的步骤。需要改代码时重新执行来源检查、准备新版并重新获授权。失败本身不会撤销已发生的本地合入 |

实现入口依次为 [Runtime](../../../../apps/service/src/engine/runtime.ts) 的 `runDelivery`、`freezeEvidence`、`deliveryDecision`、`advanceDelivery`、`finish`，以及 [Engineering](../../../../apps/service/src/engine/engineering.ts) 的 `prepareDelivery`、`applyPreparedDelivery`、`syncPreparedDelivery`。[交付契约](../../../../packages/contracts/src/engine/delivery.ts)定义证据和决策字段。应用目标是本地分支，远端推送及生产发布需另行验证。

## 如何回归

从仓库根目录运行。存储用例覆盖审批竞争、持久化与中断，验证器用例覆盖浏览器、命令产物和最新失败，运行时用例串起自动与人工审批、目标漂移和合入恢复。浏览器用例需要本机可用的测试浏览器。

```sh
pnpm --filter @agent-devdesk/service exec vitest run --maxWorkers=2 \
  tests/delivery-store.test.ts tests/delivery-verification.test.ts \
  tests/runtime-delivery.test.ts
```

改动流程后，再用独立临时 Git 工程和人工审批回放[退款例子](dispatch.md)。运行模型会产生用量，审批会修改测试工程的本地分支。

1. 给出「1234 分显示 12.34 元，0 分显示 0.00 元」两个可观察条件。查看来源测试和候选网页断言是否真正覆盖两个值。
2. 先要求修复遗漏的零值格式。核对旧版留下反馈、新版重新取证、原审批入口失效。若首次已经覆盖零值，用另一项在原范围内确实存在的缺口，或在专用测试样例中预置失败。
3. 记录目标分支 SHA、任务和交付版本、检查 ID 与实例 ID。批准新版后核对本地分支、任务工作树和正式浏览器结果，确认新阶段有独立检查。重开任务后复查历史版本和最终证据。
4. 单独模拟目标前进和审批前预览失效，分别核对重新生成候选和重跑浏览器检查。自动化用例使用受控角色，无法据此推算真实模型发现缺口的概率。
