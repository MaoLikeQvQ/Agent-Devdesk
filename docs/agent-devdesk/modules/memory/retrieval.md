# 记忆检索、知识问答与上下文注入

[开发文档](../../README.md) · [写入与自动提取](extraction.md) · [回归评估](regression.md) · [使用手册](../../knowledge.md)

**搜索命中、正文进入模型请求、模型采用、检查通过是四个独立观察点。** 例如搜索能看到“发布前改为只跑集成测试”，但 Worker 没有收到，先查角色和任务范围，再查预算。回答是否真正遵守规则还要核对最终输出。

普通会话与工程共用正文和标题预算。普通任务的 ID 不能授权访问工程私有案例。未分组仅在开启知识召回后使用本范围的知识工具。

## 三个入口

| 入口 | 调用链 | 可观测结果 |
| --- | --- | --- |
| 用户输入关键词 | [知识库页面](../../../../apps/web/src/features/runtime/knowledge/index.tsx) → [Web 请求](../../../../apps/web/src/engine/knowledge.ts) → `POST /knowledge/search` | 本地命中列表、是否还有下一页、修订号 |
| 用户按回车提问 | `POST /knowledge/ask` → `KnowledgeService.ask` | 直接答案、冲突、缺少依据、原文摘录或模型综合回答 |
| 研发 Agent 发起工作请求 | `MemoryContext.prepare` → `MemoryService.selectForRequest` → `KnowledgeService.contextForAgent` | 该角色自动接收的正文、标题目录和省略情况。还可按工具权限显式检索与读取 |

路径相对工程入口 `/api/v2/projects/:projectId` 或工作台入口 `/api/workspace-knowledge/:scope`。工作台 `scope` 为项目 UUID 或 `ungrouped`。见[知识路由](../../../../apps/service/src/engine/knowledge-routes.ts)与[数据契约](../../../../packages/contracts/src/engine/knowledge.ts)。用户搜索不需要启用自动学习、Agent 知识召回或知识模型。

## 本地搜索如何排序

[KnowledgeIndex](../../../../apps/service/src/engine/knowledge-index.ts)选候选，[KnowledgeService.search](../../../../apps/service/src/engine/knowledge.ts)校验来源、合并角色记忆并重新排序。**当前采用 SQLite FTS5 和规则评分，没有向量相似度或概率阈值。** 召回率需要在带标准答案的题集上统计，见[回归评估](regression.md)。

1. **切词。** 标题、主题、模块、适用版本、标签和来源标签合为标题字段，正文另存。文本做 NFKC 规范化并转小写。连续中文取相邻双字，例如“请求日志”拆为“请求、求日、日志”。英文、数字和下划线组成标识符。查询时去除部分问句词和停用词，最多保留 32 个原始词，按内置同义词组扩展，如“测试、检查、验证”。
2. **筛选。** 用户默认查工程级 `active`、`conflict` 条目。指定任务可查该任务，包含历史可扩大候选范围，单条旧版本从详情读取。Agent 只查授权给当前角色的 `active` 条目，带任务 ID 时可同时查工程级和本任务内容。模块、适用版本是可选查询字段，运行时不会自动比较代码版本。
3. **截取候选。** 原查询词以 OR 匹配，英文标识符支持前缀。[主题扩展](../../../../apps/service/src/engine/knowledge-topics.ts)提供的每个备选短语内部按 AND 匹配全部词，再与原查询取并集。优先保留与查询主体或备选短语完全同名的主题，再按 `bm25(knowledge_fts,5,1)`、更新时间和 ID 排序，最多取 `offset + 120` 条。单字符等无法进入全文匹配的非空查询走标题或正文子串，空查询按更新时间浏览。
4. **复核与合并。** 剔除来源失效或归纳依据过期的候选。没有标签、主题、任务、模块或版本等限制，且来源允许时，也查原角色记忆库。用户可查三个角色，Agent 仅合并当前角色。角色记忆使用原问题、最多前 4 个原始词和备选短语检索，按 ID 去重。
5. **重排与分页。** 按下表计算规则分，去掉负分，再按分数降序、更新时间降序、ID 升序排列，每页 20 条。普通搜索只给片段，完整条目按 ID 和版本从 `POST /knowledge/detail` 读取。

| `score` 条件 | 分数变化 |
| --- | --- |
| 标题完全匹配、标题包含、标题字段包含、正文包含完整查询 | 依次选首个满足项，分别为 1000、200、100、50 |
| 查询主体等于主题、备选短语等于主题、标题字段或正文包含完整备选短语 | 按顺序取首个满足项，加 120、110 或 35 分。另对完整英文数字标识符命中标题词加 300 分 |
| 每个原始词命中标题字段或仅命中正文 | 分别加 8、2 |
| 同义组命中且未按该组原词计分 | 标题字段加 5，否则正文加 2 |
| 前两行均未命中，且兼容性问题缺少目标词，或含指定问句标志的长查询有至少 5 个原始词但覆盖少于 2 项 | 返回 -1，剔除 |

候选窗口和问句过滤都可能造成漏召。具体变更优先对照 `terms`、`queryTerms`、`candidates`、`score` 四处和[相似条目压力用例](../../../../apps/service/tests/knowledge-reliability.test.ts)。分数只能用于排序，不能换算为答对概率。

### 离线改写的适用范围

首批扩展覆盖发布前测试、请求日志、包管理器。询问“上线之前需要执行哪类检查”可以找到“发布前测试”。“支付接口调用记录”只会生成带“支付”前缀的日志短语，原有关键词检索仍同时生效。涉及兼容性或支持范围的查询不扩展。只在查询时计算，无需重建索引，原始约定、来源、更新和冲突判断保持不变。新增规则时同时增加正例、近似干扰项和无关反例。

当前检索仅运行本地查询规则。后续的[混合检索接入与回退](roadmap.md#v2-加入可关闭的语义检索)和[Milvus 选型条件](roadmap.md#v21-什么时候考虑-milvus)单独维护。

### 文档为什么突然搜不到

[文档同步](../../../../apps/service/src/engine/knowledge-documents.ts)按 Markdown 标题和约 1,500 字符拆分，记录相对路径和起始行。读取时核对路径、文件类型、链接数与文件标记。标记由 inode、大小、修改时间和状态变更时间计算。文件改变后旧片段失效，需重新同步。查看 `documents` 中的 `indexed`、`skipped` 和 `error`。移除资料源只删除对应索引。

## 问答如何选择依据

`ask` 在第一页的可用记录中查找同主题、相同角色集合、任务、模块和适用版本下结果相反的案例，优先把一对反例放到前面，再截取最多 8 条片段。依次判断以下条件。

- **缺少依据** `empty`。没有有效命中。
- **资料有冲突** `conflict`。发现相反案例、冲突状态或同题不同答案时返回证据供核对。
- **已有答案** `direct`。问答标题与输入去首尾空格、忽略大小写后相同，直接返回原答案及引用 ID。
- **原文摘录** `extracts`。知识模型关闭、没有获准证据、模型失败或没有给出结论时展示原文。
- **综合回答** `model`。只允许模型引用本轮提供的编号，再映射到条目 ID。服务复核资料修订号和各条版本。引用有效仍需人工核对推断是否成立。

项目文档的 `allowAnswer` 与研发角色授权分别控制。用户主动发起模型问答时，选中证据可能包括仅用户可见的非文档条目。远程连接的影响见[自动提取](extraction.md)。

## Agent 实际获得哪些记忆

[Agent 初始化](../../../../apps/service/src/engine/agents.ts)为普通工作请求安装[记忆上下文](../../../../apps/service/src/engine/memory-context.ts)。查询优先用公开分工目标，缺省取最近一条用户角色消息的文本。TaskLead 收到结构化任务事件时使用当前任务标题与已确认目标。自动知识检索取前 500 字符。角色和工具由[运行时](../../../../apps/service/src/engine/runtime.ts)绑定。

| 接收者 | 自动知识范围 | 主动读取 |
| --- | --- | --- |
| Main | 授权给 Main 的工程知识 | 普通知识工具只查自身范围。通过原角色记忆工具可显式跨角色查询 |
| TaskLead | 授权给 TaskLead 的工程及本任务知识 | 可查阅知识。常规实施路径可用 `report_knowledge_use` 登记采用 |
| 实施 Worker | 授权给 Worker 的工程及本任务知识，优先按分工目标查询 | 可查阅知识。验收时另行派出的临时检查 Worker 没有挂载同一组主动记忆工具 |
| 临时调查员 | 独立上下文，不自动继承 Main 记忆 | 召回开启时可用 [search_project_knowledge](../../../../apps/service/src/engine/collaboration.ts) 查授权给 Main 的文档，最多 5 个片段 |

**正文预算由角色偏好和工程知识共用。** [selectForRequest](../../../../apps/service/src/engine/memory.ts)先读当前角色的项目记忆，再读全局记忆，同范围按最近更新优先。

1. 角色偏好正文按序装入约 3,000 Token。同一角色的事实、决策、流程及放不下的偏好尝试进入独立的约 1,000 Token 标题目录。
2. 仅在 `recall` 开启且有查询文本时追加相关知识。Main 按当前场景选择[个人偏好](profiles.md)，项目概览补充获准约定。其余偏好先保留与查询主体同名的项，未命中时再优先保留与扩展主题同名的项。两者都未命中时沿用原排序。匹配相反案例时带上重新调查提示。
3. 角色偏好占用正文预算后，知识正文逐条使用余量。放不下的跳过，继续尝试后项。已发送的 ID 去重并移出目录。知识候选不会自动降级成目录。知识检索异常时仍保留原角色记忆。
4. 在最后一条用户消息前临时插入 `<available_memory>` 参考块。主动调用 `search_knowledge` 仅返回 ID、标题、版本和类型，`read_knowledge` 再按 ID 和版本复核权限与依据。关闭知识召回不影响原有 `search_memory` 和 `read_memory`。

## 如何定位“记住了却没用上”

| 检查顺序 | 证据与判断 |
| --- | --- |
| 1. 当前条目是否有效 | 从详情核对 ID、版本、来源、状态、角色、任务。若无条目，先查[写入队列](extraction.md) |
| 2. 当前角色能否命中 | 对比相同查询的 `search`、`agentMatches`、`contextForAgent` 与 `selectForRequest`。依次定位来源校验、权限、偏好筛选和正文预算 |
| 3. 模型请求有没有正文 | 从[记忆记录接口](../../../../apps/service/src/engine/memory-routes.ts)查 `GET /sessions/:id/memory` 或 `GET /tasks/:id/memory?view=records`。记录来源 `automatic` 为自动正文，`index` 只有目录，`read` 为工具成功读取。集合状态 `empty`、`failed`、`unconfirmed` 分别表示无内容、准备失败、未确认完整提交 |
| 4. 是否实际采用 | 对照回复、代码和检查。TaskLead 的采用报告须对应同会话收到的可用正文版本。可选检查必须属于同任务、当前目标版本，且不早于接收时间。报告和检查的因果关系需另核，登记不改变验收状态 |

[MemoryHistory](../../../../apps/service/src/engine/memory-history.ts)会合并同一执行中连续相同的自动接收集合。统计时按测试问题和预期条目版本对照，避免用记录总数估算调用次数。改动后先检查[角色预算](../../../../apps/service/tests/memory.test.ts)、[跨会话注入](../../../../apps/service/tests/knowledge-runtime.test.ts)及[问答、文档与采用记录](../../../../apps/service/tests/knowledge.test.ts)，再按[回归评估](regression.md)比较效果。
