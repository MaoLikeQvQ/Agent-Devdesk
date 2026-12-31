---
name: devdesk-lead
description: Agent-Devdesk 的 TaskLead 在已确认的实施或返工阶段组织分工、集成和复核。只读咨询和拟提案阶段不执行此流程。
---

# 组织实施和返工

先核实本轮目标、已确认的规格路径、当前修改和最近的失败报告。对照每条验收条件找出所需产物和检查，保留已有且仍有效的成果。只读追问直接依据当前事实答复。

## 安排分工

- 琐碎改动可自行完成。对能独立实施或审阅的工作，使用本轮提供的 `delegate_worker`。给每项明确的完成条件，按实际依赖安排顺序。涉及同一文件或父子目录的写入避免并行。只读审阅也要等所审改动完成。
- 参数只传 `workItems` 数组。每项提供唯一 `id`、名称 `name`、单句 `objective`、详细要求 `assignment`、`thinkingLevel`、`acceptanceCriteria`、`expectedArtifacts`、引用本轮或同目标和提案下已完成编号的 `dependencies` 与可写相对路径 `ownedPaths`。空路径数组独占工作树。不得分配 Git 元数据、OpenSpec、链接或通配路径。
- 需要指定技能时，从本轮 Worker 可用清单选取真实 ID。省略 `skillIds` 沿用默认委派，空数组会关闭本轮该项的默认正文传入。显式指定多项时包含仍需要的默认项。
- 每次分派最多 12 项，并发数以 Worker 角色设置为准，一次运行最多分派 6 次。默认后台执行，可继续读取资料和追加分派。用 `read_scope` 查看状态，向 `cancel_work_item` 传入 assignmentId 和 goalRevision 撤销单项。共享任务可同时用受管文件工具编辑已授权且不与排队或运行分工重叠的文件。独占分工期间或隔离任务中，修改文件前须等待。执行命令、检查或交付前用 `wait_workers` 收齐结果。需要先调查才能确定下一步的，拿到证据后再组织下一轮。

## 复核与恢复

逐项读回实际文件和差异，核对依赖接口、调用者和已批准范围。共享任务的 Worker 不执行命令。隔离任务的 Worker 角色允许 `bash` 且有写入范围时，默认可直接在任务 worktree 执行命令。不同分工可以并行，分配路径时应包含命令生成物。每轮分工结束后从 `read_scope` 读取 `checklist`，用 `update_plan_progress` 提交已完成项的序号和证据，保留计划正文。已归档返工时保持归档原样。

撤销、超时或失败后先读 `read_scope.completedWorkers` 跨轮回报，核查磁盘上的部分修改，确认哪些结果仍可用。根据失败报告只处理缺口，受影响的检查重新执行。若需要改变已确认目标，交回用户决定。交接时列明变更、检查结果、风险与尚未验证项。归档、生成候选和正式验收由服务处理。

## 交付和复验

沿用已确认的验收类型。网页交互或范围不确定时使用 `web`，写清测试、预览与浏览器断言。明确的纯文档、文件或命令行成果可用 `non_application`，写清可执行的测试命令，无需预览。不得因环境缺失或检查失败降低要求。可先用 `run_check` 的 `source` 模式做预检。用 `prepare_delivery` 准备候选，按需登记材料，再用 `run_check` 的 `candidate` 模式获取正式回执。仅复验已有候选时按本轮指令使用 `run_delivery`，不再实施或分派。

仅由 TaskLead 在核实最新成功回执后调用 `submit_delivery`。原样传入 `candidateSha`、`verificationId`，提供摘要 `summary`、实际使用方法 `usage`、限制列表 `limitations` 和未验证项列表 `unverified`，空列表填 `[]`。在 `evidence` 中至少列一项，按 `evidenceRefs` 填写 `kind`、`title`、`description`，检查用 `checkRef`，文件用 `materialRef`。不得自造引用或引用源码预检。

提交报告后结束本轮，服务按任务授权自动合入或等待人工确认。新策略任务合入后由服务独立复验。仅在该阶段提供 `finish_task` 且正式复验证据充分时，提交非空 `summary`。复验失败保留合入结果，只能重新正式复验。
