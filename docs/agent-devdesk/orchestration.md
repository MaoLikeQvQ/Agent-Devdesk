# 任务分工、对话和验收

[开发文档](README.md) · [Git 工程提案与派发](modules/tasks/dispatch.md) · [审查、回归与交付](modules/tasks/review.md) · [运行记录](modules/tasks/monitoring.md)

## Git 工程中谁来分派

| 阶段 | 谁决定如何分工 | 可执行的操作 | 结束时保留什么 |
| --- | --- | --- | --- |
| 在 Main 里排查问题 | Main 根据问题和用户要求选择直接调查或调用 `spawn_agent` | 临时调查员在授权范围内搜索、读文件、分享发现。每轮最多发起 3 项，全工程最多同时运行 3 项 | Main 汇总依据和未核实项。本轮结束后清理调查组，主会话历史按原规则保留 |
| 在已确认的任务里实施 | 小任务由 TaskLead 独立执行。团队任务可用 `delegate_worker` 分派正式 Worker | 依赖、写入范围和执行权限由任务服务校验。正式 Worker 使用任务自己的并发名额 | 保留分工记录、当前目标的共享发现、检查和交付证据 |

正式 Worker 可以在交回结果前用 `publish_finding` 告知其他成员风险。收到增量提示后，用 `read_shared_context` 查看依据。TaskLead 可以用 `resolve_finding` 核定技术结论，正式分工仍需回报，验收仍需检查当前候选。调整 Worker 并发数不会改变 Main 调查上限。

从调查转入实施时，Main 复核仍适用的结论，写入待审范围或提案。任务不继承整组调查记录。详见[调查工具、预算和证据版本](collaboration.md)。

## 执行路径

**从本节开始记录原工作台 `/api` 的流程。** Git 工程使用独立的[分工参数](modules/tasks/dispatch.md)和[交付版本](modules/tasks/review.md)，排查时先核对请求前缀。

采用 Main、TaskLead、Worker 三角色分工。三个角色各有自己的模型、连接、思考强度、指令、记忆和技能。工作台按授权提供工具，核对文件范围、正式检查和合入授权。

1. Main 读取项目并与用户讨论，根据需求调用 `review_task_scope` 整理范围，通过 `inspect_project`、`start_project` 和 `stop_project` 操作用户已授权的本地服务。没有授权时可用 `request_project_preview` 提出待确认的操作。用户确认范围后，Main 在指定变更目录拟提案。网页交互或范围不确定时使用 `web`，需要测试命令、预览命令和至少一项文字或可见性断言。明确的纯文档、文件或命令行成果可使用 `non_application`，需要测试命令，无需预览或浏览器。
2. 主会话确认提案时，只有会话权限设为完全访问才默认勾选自动合入（`auto`）。勾选「合并前需要人工验收」时提交人工策略（`human`），检查通过并提交证据后还需用户确认。旧客户端确认提案时省略策略，服务按人工处理。TaskLead 在任务 worktree 用 `read_scope` 核对范围，决定自行实施、提问或通过 `delegate_worker` 分工。Worker 在独立会话内执行，能用 `read_scope` 查看本项分工和当前目标。
3. TaskLead 读取回报并检查实际修改，可先用 `run_check` 的 `source` 模式运行已配置的测试，查看输出后继续修改。需要在归档前操作页面时，用 `browser_check` 启动任务的预览命令并执行同源断言。预检不签发正式回执。核对 `read_scope` 的 `checklist` 后，向 `update_plan_progress` 提供已完成事项的数字序号和证据，只更新勾选状态。完成后可调用 `prepare_delivery` 生成候选，使用 `start_preview` 和 `inspect_preview` 查看候选页面，通过 `register_delivery_material` 登记该提交中已跟踪的普通文件，再用 `run_check` 的 `candidate` 模式取得正式回执。也可以直接调用 `run_delivery` 完成候选准备和验证。服务校验提案与清单，归档 OpenSpec，生成候选提交并在独立检出目录按验收类型运行项目测试和适用的浏览器断言。
4. TaskLead 调用 `submit_delivery` 时原样传回最新成功回执的 `candidateSha`、`verificationId`，填写摘要 `summary`、实际使用方法 `usage`、限制列表 `limitations` 和未验证项列表 `unverified`。无对应内容的列表传 `[]`。从正式回执或 `read_scope` 的 `evidenceRefs` 选择 1 到 50 项填入 `evidence`。每项包含 `kind`、`title`、`description`，测试、命令、浏览器或截图使用对应的 `checkRef`，登记的文件使用 `materialRef`。服务在提交时和本轮结束时核对版本、工作区、归档和检查。自动策略通过后直接尝试本地快进合入。人工策略停在待合入，确认时核对候选、提案修订和验收批次。
5. 新策略任务合入后立即在独立检出目录以新批次复验合入提交。必需检查通过且 TaskLead 调用 `finish_task` 提交复验摘要，经服务再次核对目标分支和证据后才进入 `delivered`。失败或取消保留合入结果，只能重试正式复验。目标分支已移动时，服务会拒绝针对原提交的复验。

没有 `deliveryPolicy` 的历史任务保留旧流程，仍需单独手动合入，核对合入提交后即可标记已交付。已交付任务可以再次发起正式复验。再次复验失败时仍保留之前的交付状态和成功批次。

## 项目运行时

原工作台的 Main 根据可独立验收的目标拆分任务。单一目标沿用一份提案、一个 TaskLead。存在多个独立成果时，`review_task_scope.tasks` 提供 2 至 8 项，每项拥有独立的 `key`、`title`、`goal`、`criteria`、`verification`、`dependsOn`。依赖引用同一方案的其他 key。整体范围用于最后的集成任务，服务校验依赖、生成各自的 OpenSpec 提案，供用户一次确认。

确认后，每项都有自己的工作树、任务会话和验收记录。无依赖项可并行。子任务通过后停在待集成，服务仅在下游任务分支纳入前置候选，冲突时保留原候选和目标分支。集成任务在所有前置项通过后执行整体检查，只有集成候选能按已确认策略合入。正式复验成功后才收结子任务，`plan.deliveredIn` 记录实际集成提交。已确认的多任务方案若需调整范围，回主会话重新规划。

前置任务失败、中断或等待答复时，看板显示「前置任务受阻」。打开详情可以查看具体任务并跳到它的执行记录。多条路径依赖同一任务时只列一次。询问进度也会列出需要处理的前置任务。前置恢复运行后，尚未启动的下游继续等待验收。

纳入前置成果时，服务先记录预期提交 `plan.inputIntent`，启动实施时将已核对的提交记为 `plan.inputSha`。服务中断后由用户选择继续。工作树仍在原基线时可重新组合候选，已快进到预期提交时核对此提交包含所有当前前置候选。未知提交、提案改动、额外文件或不匹配的验收记录都会阻止接续。继续未归档的实施时，服务根据已批准的 OpenSpec 清单更新进度，候选和交付仍需通过各自的检查。

macOS 服务在任务执行期间抑制系统自动空闲休眠，允许显示器休眠。只等待用户答复且没有后台分工时释放保护。直接连接 OpenAI Responses 接口时，若供应端在结束事件前断流，使用 Pi 的请求级重试预算。已开始生成工具调用时停止，保留工具回执和当前工作区。重试撤回失败的文字草稿，取消立即停止等待。

每个项目有独立的 `ProjectRuntime`。Main 按会话、TaskLead 按任务、目标版本和提案修订复用 Pi 实例。每轮重新绑定工具、授权检查、事件监听、用量和取消信号。相同会话同一时间只接受一次执行。模型、工具、技能或角色指令等配置变化后，下一次执行重建实例并重新打开匹配的 Pi JSONL 记录。服务退出或项目卸载时释放实例。任务事件 `agent.session_started` 的 `actorId` 标识内存实例，`sessionId` 标识持久会话，`reused` 表示本次是否复用了内存实例。

新目标、拟提案、只读咨询和各 Worker 使用独立上下文。服务重启不会自动恢复执行中的写操作。

同一项目可以同时执行多个任务。每个任务同一时间只能有一个主流程，同项目同时只接受一个合入操作。合入前重新核对目标分支、基线和工作区、候选提交、提案修订号、验收批次和成功证据。其他任务合入导致目标提交移动时，已有候选会被拦下，需核对目标并更新候选后重新验收。

### 分工与写入限制

每次分派可包含 1 到 12 个 Worker，每个任务的 WorkerPool 默认同时执行 3 项，可在 Worker 角色设置中改为 8 项。一次 TaskLead 运行最多调用分工工具 6 次。编号在本轮内唯一，依赖可指向本轮工作，也可引用同一任务、目标版本和提案修订下已完成的工作。同一编号已完成且目标和分工说明相同时，服务阻止重复派发。确需返工时用新编号引用原分工。循环或缺失的依赖会在派发前拒绝整轮。

在原工作台，`delegate_worker` 的顶层只接受 `workItems`。分派一项也传数组，工具立即返回分工记录。每项填写 `id`、`name`、单行 `objective`、`assignment`、`thinkingLevel`、`dependencies`、`acceptanceCriteria`、`expectedArtifacts` 和 `ownedPaths`，并可填写来自 `read_scope.workerSkills` 的 `skillIds`。空 `ownedPaths` 会独占整个任务工作树，期间其他分工等待。非空路径只分配指定相对路径。任何分工都禁止写入 Git 元数据或 OpenSpec。

批量后台示例：

```json
{
  "workItems": [
    { "id": "page", "name": "页面", "objective": "展示首页标题。", "assignment": "按已确认的设计更新首页标题并自检。", "thinkingLevel": "medium", "dependencies": [], "acceptanceCriteria": ["首页展示标题"], "expectedArtifacts": ["首页组件"], "ownedPaths": ["src/home"] }
  ]
}
```

后台分工期间，TaskLead 可读取文件或追加分派。追加项共享当前轮次和并发名额，可依赖尚未完成的分工。用 `read_scope` 查看状态，传 `assignmentId` 和 `goalRevision` 给 `cancel_work_item` 撤销单项，用 `wait_workers` 等待全部结束。执行期间阻止 TaskLead 修改文件、运行命令和交付。主会话停止任务或 TaskLead 提前退出时，先停止并等待剩余 Worker 退出。

下面的旧格式示例中，页面和文档可并行，审阅等待两者交回结果。

```json
{
  "workers": [
    { "id": "page", "title": "页面", "goal": "实现首页", "acceptanceCriteria": ["展示首页标题"], "expectedArtifacts": ["首页组件"], "thinkingLevel": "medium", "dependsOn": [], "writePaths": ["src/home"] },
    { "id": "docs", "title": "说明", "goal": "更新使用说明", "thinkingLevel": "low", "dependsOn": [], "writePaths": ["README.md"] },
    { "id": "review", "title": "审阅", "goal": "核对页面和说明一致性", "dependsOn": ["page", "docs"], "writePaths": [] }
  ]
}
```

- 旧格式每项可填 `thinkingLevel`，支持 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。省略时继承启动时的 Worker 设置，角色未配置时使用 `low`。超出范围会拒绝整轮。覆盖仅影响本次分工，不切换模型。分工详情和运行配置保留传给 Pi 的档位，`agent.session_started` 事件记录 Pi 会话报告的档位。服务商实际推理量取决于模型和接口。
- `writePaths` 使用工作区相对文件或目录，空数组表示只读。禁止通配符、越界路径、链接别名、Git 元数据和 OpenSpec 路径。相同路径及父子路径互斥，比较时统一 Unicode 规范和大小写。读取并发修改中的文件可能得到中间状态，有先后要求的工作需声明 `dependsOn`。
- Worker 默认思考强度为 `low`。角色允许 `bash` 且分工有写入范围时，默认直接在任务工作树执行命令。旧格式可用 `shell: false` 禁用单项命令。不同路径的命令可以并行，生成物也应计入写入范围。命令环境只继承部分变量，仍有当前用户的文件和网络权限。详见[角色和资源授权](resources.md)。Worker 不能递归分派或直接向用户发问。读取和写入会再次检查规范路径、硬链接和已打开文件的标识。TaskLead 等待本轮结束后集成并更新清单。TaskLead 自身的 shell 仍依赖原有角色授权，工具范围检查不能代替操作系统沙箱。
- 可选 `skillIds` 只能引用 Worker 可用清单。任务的 team 保留最近一轮，任务详情和看板按同目标、同修订、同分工编号的最新回报统计。read_scope.completedWorkers 提供跨轮证据摘要。分工完成、OpenSpec 清单勾选及当前验收批次分别展示，历史运行和事件按任务留存。每项回报最多保留 4000 字符，供后续依赖和 TaskLead 参考。Worker 返回文字仅说明该会话结束，正式验收仍需匹配候选版本和验收类型，且须提交 TaskLead 交付报告。

### Worker 交回结果

Worker 最后单独调用一次 `submit_work_item_result`，只提交 `status` 和非空 `summary`。已完成用 `completed`，缺少依赖、权限或用户决定用 `blocked`，执行失败用 `failed`。摘要列出实际文件、检查结果、限制和待处理项。旧版角色包仍可交回纯文字摘要或符合该结构的 JSON。分工完成只说明本项工作已交回，TaskLead 仍须核对实际产物和验收依据。

## 对话和停止

任务消息使用 `POST /api/tasks/:id/messages`。任务操作和消息需携带当前 `goalVersion`，缺省按第 1 版处理。问答和执行共用会话展示，服务区分以下用途。

| 用户操作 | 服务行为 |
| --- | --- |
| 单独询问“现在进度怎么样了？”等短句 | 直接从当前任务、分工、运行和验收记录生成进度，无需等待 Worker 或调用模型。含附件或混合指令不会匹配 |
| 发送 `questionOnly: true` | 独立运行只读 TaskLead 咨询，最多 3 分钟。每个任务同时只允许一个咨询。咨询内容不会作为后续实施指令 |
| 在实施中补充要求 | 通过 Pi steer 排队，在当前模型轮次及其工具调用结束后处理。正在执行的 Worker 会继续运行，必要时可单独撤销 |
| 回答待答问题 | 携带当前 `questionId` 时优先交给正在等待的角色，失效的问题编号会被拒绝 |
| 在中断、失败、待合入或已交付状态追问 | 省略 `questionOnly` 时默认只读，不恢复执行、不改变候选或合入状态。草稿和待确认提案保留原有消息记录行为 |

只读咨询使用任务工作区的读取工具，禁用命令、写入、扩展和分工工具。工作区缺失时仅按任务记录和对话答复。咨询模型使用配置的服务商，仍会产生模型用量。通过 `POST /api/tasks/:id/questions/cancel` 独立停止咨询。

撤销单项使用 `POST /api/tasks/:id/workers/cancel`，提交当前的 `workerId` 和 `round`。撤销、受阻或失败会阻止依赖该项的工作，无关工作继续。撤销保留已写入的文件，需要 TaskLead 核对。停止主任务会传播至该轮 Worker；服务中断后运行状态可恢复为中断，需显式继续。更改目标前需结束运行中的咨询。目标变更会保留旧工作区和分工快照，新目标使用新工作区并重新确认。

## 失败与验收

失败回执交回同一次调用中的 TaskLead，由它决定修复、再分派、复验或报告阻塞。每次运行至多发起六次正式检查。重新分派和下一次检查会使旧回执失效。仅有文字总结、使用旧回执或检查后修改工作区都不能进入待合入，最后的文字回复仍会保留。手动复验禁用 TaskLead 写入、命令、扩展与委派。合入前需要改代码时使用修复入口。合入后不能重开原任务实施。

检查记录保留 `test`、`browser` 和 `review` 三种类型。候选和合入后复验分别记录 TaskLead 的交付报告和复验报告，非应用任务无需 `browser`。旧记录保留原角色和历史语义。真实模型记录见[验收报告](live-acceptance.md)。

## 验证范围

在 `apps/service` 下执行 `pnpm exec tsx --test test/orchestration.test.ts` 可复查以下场景。

- 调度测试覆盖无效依赖、路径别名、并行与互斥、过期撤销、失败阻断及证据回传。
- 真实 Pi SDK 连接本机受控 SSE 端点，执行 TaskLead 分派、Worker 读写、编辑和越界拦截、结果回传与用户消息排队。端点返回预设工具调用，不能据此判断远程模型的自主分工质量。
- 临时 Git 仓库运行真实 OpenSpec 和失败的测试命令，注入受控 Agent 验证同项目双任务并行、同一 TaskLead 收到失败回执后跨批次分派修复、不同提交的验收证据和合入互斥。该场景未运行浏览器或实际合入。
- 只读咨询测试使用注入的 Agent，核对即时进度、指令识别、独立停止、工具权限、服务重启、旧目标回复和验收记录隔离，以及历史任务状态保持。
