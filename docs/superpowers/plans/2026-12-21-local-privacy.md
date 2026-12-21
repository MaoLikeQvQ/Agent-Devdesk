# Agent-Devdesk 中英文离线脱敏实施方案

> **For agentic workers:** Use the available executing-plans or subagent-driven-development skill for authorized implementation. Track each step with the checkboxes below.

**目标**　用户把配置、财务文本或中英文消息交给 Agent 时，本地程序先按项目权限处理内容。用户能预览即将外发的副本，高风险资料不能经后台任务或换模型流出。本文是待实施方案。

**架构**　服务端统一处理来源、授权和最终请求，识别器只返回原文区间。程序负责替换、阻断和本地还原。先用虚构样本与回环接收端验证，再决定随桌面包分发的模型。

**技术栈**　沿用 Tauri、Node 24、TypeScript、Pi 和共享契约。模型评测进程与服务分开，首版面向 macOS Apple Silicon，保留 Windows CPU 对照。客户端离线启动，不要求用户安装 Python、Ollama 或联网下载权重。

**依据**　工作区基线 `3143abf` 加当前未提交实现。参阅[能力对照](../../agent-devdesk/capability-map.md)、[模型配置](../../../openspec/specs/model-configuration/spec.md)、[角色记忆](../../../openspec/specs/agent-memory/spec.md)、[任务运行时](../../../openspec/specs/task-runtime/spec.md)、[共享推理变更](../../../openspec/changes/share-inference/specs/inference-sharing/spec.md)。以下隐私要求是拟议新增能力，实施前与当前变更核对。

## 首次交付和限制

第一条演示用同一会话的两条消息完成。用户粘贴含 API_TOKEN 的测试配置，接着上传中英混合的供应商付款文本。模型能看见变量名、配置状态、币种和用途，同一人的多次引用保持一致。接收端看不到凭据、姓名、公司和实际金额。模型返回付款草稿，本地仅在指定字段还原收款方和金额，凭据始终不可还原。禁用网络后仍可检查、预览和取消。

先做**受保护的文本分析**。两套工作台的普通对话、补充消息、工具、附件、记忆、标题和共享推理都是目标范围。每条路径必须有测试或明确阻断。首轮联调关闭共享推理、任意 Shell、外部插件、浏览器联网和自由文件访问，只开放受控文本输入与只读工具。随各自验收通过逐一开放。单靠文本扫描无法约束能直接联网的代码，无法隔离的能力在受保护会话持续禁用。不要按普通模式静默重试。

**建议预算，尚未实测**　两个语言的模型与词表合计 ≤100 MB，签名安装包增量 ≤150 MB，温态新增进程树峰值物理内存 ≤300 MB。纯 CPU、并发 1、预热后 256 字符 P95 ≤100 ms，1,000 字符 P95 ≤250 ms。另报冷启动、长文档吞吐和并发 3 的峰值。按同一安装版本有无模块做差。模型下载大小不能代替运行时和安装包测量。

## 复用决策

| 能力 | 首轮选用 | 需要自己实现 |
|---|---|---|
| 凭据 | 扩展现有 `engine/knowledge-events.ts` 的敏感检查，以 [Gitleaks](https://github.com/gitleaks/gitleaks) 固定版本的离线扫描作对照。先在开发机用本机进程和虚构数据测规则收益 | 结构化解析、字段白名单、完整值遮盖、项目已知凭据比对。规则或二进制分发前固定版本、核对许可与通知，关闭联网校验，不把原文放进命令行或报告 |
| 中英文实体 | 先跑 [spaCy 中文 3.8.0](https://github.com/explosion/spacy-models/blob/master/meta/zh_core_web_sm-3.8.0.json) 与 [英文 3.8.0](https://github.com/explosion/spacy-models/blob/master/meta/en_core_web_sm-3.8.0.json) 组合。两包标注 46 MB 与 12 MB，作为离线对照 | 先用开发环境离线跑两套预训练权重，只启用分词和实体识别所需的组件。再将裁剪后的解释器、原生依赖和权重一起封装为本机辅助进程，不调用用户环境。实测打包后是否满足预算，不能假设可直接转 ONNX |
| 中文替代 | 中文召回不够时单独对比 [UIE-Nano / Mini](https://github.com/PaddlePaddle/PaddleNLP/tree/develop/slm/applications/information_extraction)，英语仍保留同一基线 | 仅在确有可用导出及等价性证据时评估 ONNX CPU。双运行库的总成本也算入预算 |
| 未选用 | 不默认分发 GB 级模型，不引入整套 Presidio，不预先收集姓名大全或训练模型 | 如所有候选超预算，交付凭据扫描和本地预览，依赖双语识别的外发继续关闭。不得把纯规则模式标成已支持双语隐私保护 |

## 项目通用约束

- 在独立任务 worktree 按当前基线实施，不覆盖已有工作。任务通过后只复核本项差异，Git 提交、正式规格同步与发行按仓库授权执行。
- 中文、英文、混合文本分别计分。匹配区间统一为原文 UTF-16 半开区间 `[start, end)`。Python 字符索引、UTF-8 字节或归一化视图都必须映射回原文。前端只接收安全副本和分类计数。
- 项目策略、来源权限、角色权限和目标连接取交集。拒绝优先，权限不足时不要先读再删。回环地址可能是转发服务，不能据此默认信任。新旧工作台沿用原权限，不扩大知识库、工具或资料的可见范围。
- 跨进程传输限本机受控管道。模型资源从只读目录加载，校验版本和摘要，禁用下载、遥测和样本日志。缺资源、超时、未知正文、取消或策略版本变化均终止本次发送。
- 所有状态文案进入简体中文资源。日志只存请求 ID、来源类型、分类计数、策略与模型版本、目标连接 ID、结果和耗时。不得记录命中内容、映射、带查询的 URL 或原始异常。

## 审查重点

| 最易遗漏的场景 | 预期行为 | 对应任务 |
|---|---|---|
| emoji 后的中英姓名、跨窗口实体 | 不错位，不留下半个值 | 2、3 |
| 流式输出拆开的凭据、多行私钥 | 首段不会提前展示或进入下一轮 | 1、4 |
| 同名跨项目、模型伪造令牌 | 无法查回其他人的信息 | 3 |
| 标题、压缩、重试和设备切换 | 每次检查真正的接收方和正文 | 5 |
| 原图、隐藏表格、扩展自行读原件 | 无法安全处理就拒绝 | 4、6 |

## 合并顺序与可用结果

1. **先验最贵的假设。** 任务 1 和 2 各自跑通。若模型无法在预算内离线运行，停止桌面端模型集成，保留可用的凭据检查，不投入大规模语料标注。
2. **再做本地闭环。** 任务 3 把两类检测结果合并，先在本机用模拟付款草稿证明安全副本和本地还原可用。单独运行测试时不允许发网络请求。
3. **最后开放发送。** 任务 4、5 先在服务端测试配置下启用；任务 6 完成真实界面验收后才对用户开放。入口覆盖表按“已验证、已阻断、未验证”逐项记录，未验证的入口不得标成可用。

## 执行约定

下文 `src/`、`test/`、`tests/`、`scripts/` 均相对 `apps/service/`。各任务先新增对应测试，运行所列命令确认在未实现时失败，完成后原命令重跑并复核改动。测试不得读开发者自己的凭据、配置或聊天历史。

### 任务 1　把配置和凭据保护做成独立能力

- [ ] 新建 `tests/privacy-rules.test.ts`，读取[15 条虚构验收样本](2026-12-21-local-privacy.cases.json)。先核对 `dev-`、`policy-local` 和正常金额样本的规则命中区间与决策，精确副本断言在任务 3 执行。额外覆盖多行私钥、无前缀密码、引号、嵌套 JSON、YAML、URL 编码、带空格 Authorization 以及注释中的已知测试值。
- [ ] 新建 `src/privacy/rules.ts` 和 `src/privacy/types.ts`，实现 `scanRules(input: TextInput): Finding[]`。`TextInput` 含 `source, text, localOnlyTerms`，来源由服务产生。`Finding` 含 `start, end, kind, action, detector`，不复制原文。动作优先级为 `block > drop > mask > allow`。`drop` 丢弃整个字段值，只保留状态，样本的 `mask` 代表整条消息允许处理后发送。
- [ ] 对 `.env` 默认仅留合法键名和是否配置；仅明确允许的端口、日志级别等非敏感字段保留值。只读配置解析禁止执行插值和脚本。连接串含凭据时移除完整连接串；私钥、认证文件、禁发词或无法安全确定边界的配置整体拦截。已知真实密钥由后端现有凭据过滤器比对，不额外汇总成字典。保留 `engine/knowledge-events.ts` 原先整条拒绝的语义。
- [ ] 运行 `pnpm --dir apps/service exec vitest run tests/privacy-rules.test.ts`。`process.env.API_KEY` 引用和 `tokenCount` 保持原样，未知变量的值不会出现在输出，私钥命中不返回可发送副本。

### 任务 2　用同一批数据选中英文识别器，可与任务 1 并行

- [ ] 新建 `tests/privacy-entities.test.ts`、`src/privacy/entities.ts`、`scripts/privacy-benchmark.ts` 和 `benchmarks/privacy/`。定义 `detectEntities(text: string, signal: AbortSignal): Promise<Finding[]>`，只允许返回类型和位置。先用确定结果的测试替身核对区间，再运行真实候选。测试替身不能计入模型成绩。
- [ ] 先运行双 spaCy 小模型基线。任务 2 单独报告实体区间与资源开销，下述联合准入条件在任务 3 和任务 6 复验。长文本按段落切分，首轮以 512 字符窗口、64 字符重叠做实测，切分前对整段做规则检查。中英混合段同时跑两个识别器。跨窗口边界扩大上下文重查，仍不完整则拒绝该段外发。按语义保留程序标识符、业务阈值、币种和用途。对明确的收款人、供应商、工资、付款金额等字段直接按字段保护，不依赖实体模型猜测。
- [ ] 种子样本中 `hide` 的每次出现均须全覆盖，`keep` 应保留，`allow` 逐字一致，`block` 无正文。另加独立留出集，中文、英文、混合各至少 100 条，每组含 30 条正常反例，分开报告自然语言和明确字段。用虚构数据自动组合再人工复核边界，不把测试集打入应用或用于调参。同一模板换名字不要跨训练集和留出集。
- [ ] 运行 `pnpm --dir apps/service exec vitest run tests/privacy-entities.test.ts` 和 `pnpm --dir apps/service exec tsx scripts/privacy-benchmark.ts`。基准脚本默认离线，禁用硬件加速，预热 10 次，每个长度测 100 次。输出候选版本、CPU、内存、召回、精确率、完整覆盖率、误拦率、P50/P95 及冷启动。缺依赖或无真实模型时退出非零，严禁自动下载。
- [ ] 建议准入条件为 15 条种子全过，留出集中每个语言组完整敏感片段覆盖率 ≥95%，正常反例误拦或误改率 ≤5%，指定凭据原文残留 0 次。整条拒绝不算成功遮盖。残留按真实发出的副本核对，不能只按模型标签评分。财务、人事等高敏感来源即使达标仍需明确字段白名单或本地处理。达标后选全包增量最小的候选，保存可复核的结果和许可证清单。

### 任务 3　受控替换与本地还原

- [ ] 新建 `tests/privacy-session.test.ts`，构造两个项目、两个会话和一个含重复姓名与 emoji 的片段。重跑全部种子样本的动作和副本断言，验证同一会话同类型同原文得到同一引用，另一项目无法用它还原。覆盖伪造引用、过期引用、错字段、重复提交和策略撤销。
- [ ] 新建 `src/privacy/session.ts`。实现 `prepare(scope, input, signal)`，调用任务 1、2 后合并交叠区间，取最严动作和覆盖范围，从右向左替换。返回 `{ action, safeText?, counts, decisionId }`。阻断时不带正文。`scope` 绑定项目、会话、授权范围、策略修订和目标。无项目会话使用单独随机作用域。
- [ ] 凭据只留“已配置／未配置”，不存还原映射。对允许还原的姓名、公司、金额生成随机不透明引用。只在本地进程内存保留，闲置 30 分钟、项目关闭、服务退出或撤权即释放。不得写入模型历史、日志、SQLite 或前端缓存中的反向映射。重启后提示重新载入来源，旧引用不能误指向新实体。
- [ ] 实现 `restoreDraft(scope, decisionId, draft)`，只允许用户在本地草稿预览确认后还原已声明字段，核对本轮允许的引用集合、类型和来源。禁止全文替换，禁止把还原结果自动回填模型、命令、工具参数或 URL。金额用来源中的十进制值本地校验，不能接受模型生成的新金额冒充原件。
- [ ] 运行 `pnpm --dir apps/service exec vitest run tests/privacy-session.test.ts`。取消及并发请求不能串用映射，过期及伪造令牌均不得解析。

### 任务 4　控制模型输入和持久化

- [ ] 新建 `tests/privacy-input.test.ts` 和 `test/privacy-legacy.test.ts`。通过各自的正常消息入口发送、追加和恢复带虚构标记的会话，模拟工具分段输出、长文截断、旧记录重发、知识召回及角色交接。断言新增 Pi JSONL、任务轨迹、诊断、知识索引、摘要与导出只含许可副本。
- [ ] 调整 `src/domain/attachments.ts`、`src/engine/attachments.ts`、`src/workflow/discussions.ts`、`src/engine/runtime.ts`。受保护模式先处理原文再做长度截断、拼接、写历史和生成预览。文件名和路径同样受检。用户的原件留在原处，首版不另存未处理上传内容，不回写旧数据。旧会话重新使用时先生成受控副本或阻止恢复，历史文件未因此自动清除。
- [ ] 在 `src/agent/agent.ts`、`src/engine/agents.ts` 的工具结果进入 SDK 之前处理文本、错误和结构化字段；`src/activity-trace.ts`、`src/engine/activity.ts` 同步消费安全副本。危险输出缓冲到字段或工具结束后再处理，未完成和超限输出不展示正文。保护模式只开放绑定过的工具；未覆盖的工具、第三方扩展和绕过服务的命令禁用。
- [ ] 检查 `src/resources/memory-context.ts`、`src/engine/memory-context.ts`、`src/engine/knowledge-learning.ts`、`src/engine/knowledge-model.ts` 和 `src/engine/collaboration.ts`。保持原授权和引用核对，禁止把暂时令牌作为长期事实。无法安全核对来源的自动学习跳过并显示原因。密钥原文与还原表不进入索引。
- [ ] 运行 `pnpm --dir apps/service exec vitest run tests/privacy-input.test.ts tests/attachments.test.ts tests/knowledge-runtime.test.ts tests/activity-trace.test.ts`，再运行 `pnpm --dir apps/service exec tsx --test test/privacy-legacy.test.ts`。确认两套入口的能力差异未被误改。

### 任务 5　对真正发出的请求做最后校验

- [ ] 新建 `tests/privacy-outbound.test.ts` 和 `test/privacy-compute.test.ts`。参照 `tests/compute-routing.test.ts`、`test/compute-integration.test.ts` 启动回环模拟上游，分别验证 Chat Completions、Responses、Anthropic Messages。记录虚构标记是否出现及请求次数，不记录真实正文。
- [ ] 新建 `src/privacy/outbound.ts`，实现 `guardFetch(scope, next): typeof fetch`。从最终请求恢复结构化字段，核对来源、目标 origin、协议、策略修订和副本。检查系统提示、历史、工具定义和返回值、嵌套 JSON、附件、文件名及查询参数。未识别的内容、未处理片段、无法安全修改的签名块一律拒绝，禁止直接正则改写序列化协议。区分用户数据里的认证头与真正发给已配置供应商的认证头；后者由传输层注入，只送到授权目标，不记录或转发到其他设备。拒绝重定向。
- [ ] 核对以下分支。每条实际网络发送前都重新授权，不能只包装 `engine/model-transport.ts`，它在部分连接上会返回 `undefined`。

| 入口 | 必须验证的分支 |
|---|---|
| `src/agent/agent.ts` | 老工作台三种协议、普通直连、无项目、补充消息。原有包装只在部分条件启用 |
| `src/engine/agents.ts`、`src/engine/model-retry.ts` | 普通对话、各角色、调查、压缩、重试和取消。保留原有重试与流式语义 |
| `src/engine/session-name-generation.ts`、`src/engine/runtime.ts` | 由用户首条消息自动生成标题的独立请求 |
| `src/engine/knowledge-model.ts` | 自动学习、归纳、问答、直连池与普通 fetch，不放宽回环限制；拒绝发送不计为已发模型用量 |
| `src/compute/service.ts`、`src/compute/proxy.ts` | 先检查再发往配对设备，提供端按自身政策再次验证。不能明确限制最终模型服务时，受保护会话关闭共享及自动替代 |
| `src/agent/model-runtime.ts`、`src/engine/model-test.ts` | 连接探测只用固定无敏感样本，不附带工作区历史 |

- [ ] 不允许“上一次已经检查”代替换目标后的检查。包装无法覆盖的原生传输在受保护模式拒绝启用。模型返回流先按完整字段隔离再展示和持久化，阻断后清空缓冲。普通对话可显示等待状态，禁止为保留逐字动画而提前显示未检查的片段。验证请求体中的业务引用保持有效、连接认证正确、阻断及取消时目标端新增请求数为零。
- [ ] 运行 `pnpm --dir apps/service exec vitest run tests/privacy-outbound.test.ts tests/compute-routing.test.ts tests/model-transport.test.ts` 与 `pnpm --dir apps/service exec tsx --test test/privacy-compute.test.ts test/compute-integration.test.ts`。补测真实不同设备前，只能声明回环 TLS 与模拟上游通过。

### 任务 6　让用户预览、取消并离线使用

- [ ] 新建 `packages/contracts/src/privacy.ts` 并从 `packages/contracts/src/index.ts` 导出。新增 `apps/web/test/privacy-preview.test.ts` 和 `apps/service/tests/privacy-preview.test.ts`，先验证两个会话入口。结果只含 `decisionId, action, counts, safeText?, reasonCode?, expiresAt`。预览显示目标服务、替换类型和安全副本，不能将原文藏进提示或 DOM 属性。
- [ ] 在 `apps/service/src/http/api.ts` 与 `apps/service/src/http/engine.ts` 各自路由下提供 `POST /privacy/preview`，复用已有授权。原发送接口接收短期单次 `decisionId`。服务端从待发记录取副本，校验同一项目、会话、输入版本、授权和目标。用户修改输入或切换连接后预览作废。后台标题、压缩与工具无需每次弹窗，只在原授权内自动执行，超出时停止。
- [ ] 在 `apps/web/src/features/session/prompt-input.tsx` 与 `apps/web/src/features/runtime/chat/composer.tsx` 接入相同状态，区分“未发送”“已脱敏”“已阻止”“检测不可用”。新项目默认保护，已有项目首次启用前说明对工具、历史和原图的限制。无项目会话也遵守设备基础策略。前端不能单方面关闭强制凭据保护。
- [ ] 扩展附件前，旧版 `domain/attachments.ts` 提取的 Office、PDF 只允许经过核实的字段副本。新版 `engine/attachments.ts` 维持当前支持格式。图片、扫描 PDF、受密码保护文件、解析不完整的表格、截图和不可检查的二进制均阻断外发。后续独立验收本地 OCR、隐藏表格、批注、条码、印章和元数据，优先只发用户核准的结构化数据，永不把原图作为失败回退。
- [ ] 运行 `pnpm test:web`、`pnpm --dir apps/service exec vitest run tests/privacy-preview.test.ts`、`pnpm typecheck` 和 `pnpm test`。桌面集成时在 `apps/desktop/src-tauri/` 运行 `cargo check --locked`，发行阶段在根目录运行 `pnpm build:desktop --ci`。若更新正式规格，执行 `apps/service/node_modules/.bin/openspec validate --specs --strict`。
- [ ] 在临时数据目录启动安装包。断网、无 Python 和无 Ollama 时实测中英文预览。再接到本机测试接收端，验证预览、修改、发送、撤权、取消、启动退出、模型损坏、重启与日志。单独测物理设备共享及 Windows，未测平台不标为支持。回退时关闭未达标能力并继续阻断受限外发，保留用户资料和配置。

## 最终交付证据

每个版本保留模型及规则来源、固定修订、许可证及改动、分语言评测表、安装包差值、内存与耗时、各入口接收端断言、禁发清单、未验证平台及复现命令。文档、模拟测试、真实离线模型、安装包实测、物理双机分别登记。任何一项不能推出“不会泄漏”，也不能撤回历史上已经发出的数据。
