# Pi 能力接入清单

[开发文档总目录](README.md) · [能力与正式规格](capability-map.md) · [产品与实施方案](implementation-plan.md)

## 本次接入进度 · 2026-12-23

Pi 已升级到 `1.11.0`。首批 6 项已接入工作台，另已支持 [QuickJS 和可选缓存预热](pi-capabilities.md#quickjs-与缓存预热)、[图片生成与编辑、多帧 GIF](pi-media.md)以及[交互终端与独立 Pi TUI](pi-terminal.md)。缓存预热默认关闭。付费模型、真实 OAuth 账号和预热收益仍需按供应商验证。

勾选表示产品已有调用入口，具体测试范围见[接入与验收](pi-capabilities.md)和[本轮任务](../../openspec/changes/integrate-pi-capabilities/tasks.md)。

- [x] [工具注册与角色授权](#工具注册与角色授权)　让每个角色只看见、只调用已授权的工具。
- [x] [扩展启动、取消与退出](#扩展启动取消与退出)　关闭会话、切换项目或重载时，释放旧连接与子进程。
- [x] [MCP 服务与资源](#mcp-服务与资源)　连接本机命令或远程服务，管理登录、重连、工具和资源。
- [x] [Tool Search 按需发现工具](#tool-search-按需发现工具)　已授权的低频工具按需加载，减少每次发给模型的工具描述。
- [x] [Web Search 与网页正文](#web-search-与网页正文)　按关键词搜公网，读取原文，保留可核对的链接和检索时间。
- [x] [来源、隐私和外部用量](#来源隐私和外部用量)　把搜索、MCP 和图片调用纳入现有记录与费用统计。

## 升级前的盘点 · 2026-12-22

以下表格、建议顺序和各项现状保留首次调研时的结果。当时工作区基于 `43c3db9` 和 Pi `1.0.2`，包含未提交的改动。

按产品能力归并，共 **36 项**，含 Pi SDK、CLI 内建扩展、第三方服务和 Devdesk 配套工作。未接入表示在当时检查的产品入口未发现完整调用路径。部分接入表示已有实现，具体缺口见各项。可复用项用于回归检查。

| 分类 | 未接入 | 部分接入 | 可复用 | 合计 |
| --- | ---: | ---: | ---: | ---: |
| [工具与联网](#工具与联网) | 3 | 3 | 0 | 6 |
| [会话与上下文](#会话与上下文) | 3 | 3 | 0 | 6 |
| [扩展与项目配置](#扩展与项目配置) | 0 | 5 | 0 | 5 |
| [模型与认证](#模型与认证) | 3 | 3 | 0 | 6 |
| [按需接入](#按需接入) | 6 | 1 | 0 | 7 |
| [可复用能力](#可复用能力) | 0 | 0 | 6 | 6 |
| **合计** | **15** | **15** | **6** | **36** |

### 建议顺序

1. 先在隔离环境验证 Pi 升级，统一两套会话的工具注册、角色授权、扩展启动和退出。
2. 接入 MCP、按需发现工具、公网检索、网页正文和来源记录。首批同时覆盖外发保护和用量统计。
3. 补会话分支、导入导出、会话级模型选择、动态命令和扩展交互。
4. 按实际需要接入图片生成、分类模型与自动路由。Code Mode 单独评估权限和资源限制。

## 盘点时的验证记录

[普通项目与未分组会话](../../apps/service/src/workflow/discussions.ts)走 `/api`，[Git 工程](../../apps/service/src/engine/agents.ts)走 `/api/v2`。使用临时数据目录、样例 Git 仓库和本机模拟模型，统计主回复请求携带的工具，排除自动命名等辅助请求。

| 入口 | 工具数 | 检索相关结果 |
| --- | ---: | --- |
| 未分组 | 1 | 只有 `browser` |
| 普通项目 Main | 16 | 包含 `browser`、`search_memory` |
| Git 工程 Main，默认设置 | 45 | 包含浏览器、记忆及工程工具 |
| Git 工程 Main，开启知识召回 | 47 | 增加 `search_knowledge`、`read_knowledge` |

四组请求均未见 `web_search`、`tool_search` 或 `codemode`。工具数量随角色、配置和版本变化，仅用于复现此次观察。产品路径可参考[工程接入测试](../../apps/service/test/project-engine.test.ts)和[未分组会话测试](../../apps/service/test/ungrouped-sessions.test.ts)。

独立的 Pi 1.0.2 SDK 测试使用本机 stdio MCP 服务和模拟模型，验证了以下行为。

- `direct` 能直接调用测试工具并返回结果。工具白名单限为 `read`、`ls` 时，模型只能看到这两项。
- `deferred` 启用 `tool_search`。查询同一工具时，英文 `lookup` 找到并调用成功，中文“查询本地对象”未命中。默认 MCP 暴露方式会启用 `codemode`。
- 单独执行 `session.dispose()` 后测试服务仍在运行。改用 `await runtime.dispose()`，四组测试均触发一次 `session_shutdown` 且子进程退出。

桌面安装版只核对了 Pi 依赖版本。以上结果未覆盖真实搜索供应商、付费模型、远程 OAuth、更新后的桌面安装包或新版 Pi 在项目内的兼容性。

## 盘点时的升级候选与回归

当时的[服务依赖](../../apps/service/package.json)和 [workspace 版本覆盖](../../pnpm-workspace.yaml)采用 Pi `1.0.2`。盘点时 npm 最新版本为 [1.11.0](https://www.npmjs.com/package/@earendil-works/pi-coding-agent/v/1.11.0)。上游发布记录显示，1.5.0 修复了非 ASCII 工具检索，1.8.0 增强 MCP 和扩展用量记录，1.11.0 支持在 `models.json` 中声明图片及分类模型。

升级时一并核对关联包版本和新增的 `pi-schema`。重点回归工具参数校验、角色限制、Azure 供应商名称、旧认证读取、会话目录、提示词模板内部导入，以及桌面打包、启动和退出。升级本身不会提供公网搜索来源。

下文 Pi 文件位置相对 [Pi 1.0.2 发布包](https://www.npmjs.com/package/@earendil-works/pi-coding-agent/v/1.0.2)。代码行号记录盘点时的位置，后续可按文件和接口名称重新定位。

## 工具与联网

### 工具注册与角色授权

部分接入 · Devdesk · `policy`

让每个角色只看见、只调用已授权的工具。

- **盘点现状**　两套会话都会筛选工具。角色配置枚举 7 个基础工具，业务工具另行加入。仅安装第三方包，工具仍可能被过滤。
- **接入范围**　统一记录来源、版本、角色、项目、工具名和拒绝原因。扩展安装信任与工具调用授权分开，保留未分组和临时调查员的限制。
- **验收**　检查模型请求与实际执行。停用、重名、跨项目、切换角色或恢复旧会话时，不得保留旧权限。
- **依据**　[domain/domain.ts 41–46](../../apps/service/src/domain/domain.ts#L41) · [engine/workspace-policy.ts 29–38](../../apps/service/src/engine/workspace-policy.ts#L29) · [agent/agent-workspace.ts 61–65](../../apps/service/src/agent/agent-workspace.ts#L61)

### 扩展启动、取消与退出

部分接入 · Pi SDK · `lifecycle`

关闭会话、切换项目或重载时，释放旧连接与子进程。

- **盘点现状**　Git 工程已调用 `bindExtensions`，普通项目路径不同。独立测试里，仅 `session.dispose()` 后本机 MCP 进程仍存活。
- **接入范围**　统一处理 `session_start` 和 `session_shutdown`。替换会话时重新绑定事件。可评估 `AgentSessionRuntime` 或等效的显式清理流程。
- **验收**　四组独立测试中，`await runtime.dispose()` 均触发一次关闭事件并结束测试进程。接入后再从产品入口复测取消、重载、卸载和退出。
- **依据**　[agent/project-runtime.ts 28–51](../../apps/service/src/agent/project-runtime.ts#L28) · [engine/agents.ts 541、1528–1543](../../apps/service/src/engine/agents.ts#L541) · `Pi agent-session-runtime.js 296`

### MCP 服务与资源

未接入 · Pi 内建扩展 · `mcp`

连接本机命令或远程服务，管理登录、重连、工具和资源。

- **盘点现状**　当前安装包带 `pi-mcp`。Devdesk 的 SDK 会话没有显式装载 MCP 扩展。Pi 支持 stdio、Streamable HTTP、OAuth、资源列表、模板和读取。
- **接入范围**　接入 `createMcpExtension`。逐服务列出配置来源、连接结果和授权范围。首批只给高频工具 `direct`，其他用 `deferred` 或 `hidden`，明确关闭自动启用 Code Mode。
- **验收**　本机与远端各验证一个工具。失联可重连，撤权后不可发现或调用，禁用服务后不启动。项目配置需独立信任。
- **依据**　`Pi docs/sdk.md 116` · `docs/mcp.md 195–228` · [engine/agents.ts 427–441](../../apps/service/src/engine/agents.ts#L427)

### Tool Search 按需发现工具

未接入 · Pi 内建扩展 · `discovery`

已授权的低频工具按需加载，减少每次发给模型的工具描述。

- **盘点现状**　Git 工程 Main 默认请求带 45 个工具。Pi 1.0.2 的 `tool_search` 分词只保留英文和数字。同一测试工具，用中文描述没有命中，用 `lookup` 成功。
- **接入范围**　先独立验证升级，再注册 `createToolSearchExtension`。把低频工具显式设为 `deferred`，给工具补中文描述。高频工具和审批入口保持直接可用。
- **验收**　中英文各检索同一项，下一次请求应出现目标工具且能执行。对比请求体大小和额外轮数。未授权工具不能被检索到。
- **依据**　`Pi extensions/tool-search/tool.js 49–56、146–157` · `CHANGELOG 1.5.0` · 本机对照测试

### Web Search 与网页正文

未接入 · 社区扩展或服务 · `web`

按关键词搜公网，读取原文，保留可核对的链接和检索时间。

- **盘点现状**　三个会话入口均见 `browser`，未见专用 `web_search` 或网页抓取工具。`tool_search` 只查工具名与描述。升级 Pi 也需要另接搜索来源。
- **接入范围**　选一条接入路径。可用受控搜索 MCP，或评估 `pi-web-access` 0.49.0 的 `web_search`、`fetch_content`、`get_search_content`、`source_check`。动态网页继续交给 `browser`。
- **验收**　用公开时效题验收搜索、正文、来源和失败提示。只发送批准的查询词，限制跳转和内网访问。指定供应商故障时不得静默换到其他服务。
- **依据**　[browser/sessions.ts 10–16](../../apps/service/src/browser/sessions.ts#L10) · [workflow/discussions.ts 333–340](../../apps/service/src/workflow/discussions.ts#L333) · [pi-web-access 0.49.0 README](https://www.npmjs.com/package/pi-web-access/v/0.49.0)

### 来源、隐私和外部用量

部分接入 · Devdesk + Pi · `usage`

把搜索、MCP 和图片调用纳入现有记录与费用统计。

- **盘点现状**　已有模型用量、隐私保护和活动记录。新增外部调用仍需要按工具记录授权、数据去向和来源。Pi 1.8.0 增加 `appendUsage`。
- **接入范围**　区分实际账单、估算和未知费用。只保留必要的查询摘要、链接、时间、状态与耗时。网页内容按不可信数据处理。
- **验收**　取消、超时、重试不重复记账。无价格显示未知。项目文件、令牌和完整私有上下文不随搜索外发。
- **依据**　[engine/model-usage.ts](../../apps/service/src/engine/model-usage.ts) · [agent/model-usage.ts](../../apps/service/src/agent/model-usage.ts) · [activity-trace.ts](../../apps/service/src/activity-trace.ts) · `Pi CHANGELOG 1.8.0`

## 会话与上下文

### 会话树与分支摘要

未接入 · Pi SDK · `tree`

回到任意消息继续探索，原路线仍可恢复。

- **盘点现状**　现有主会话能续聊，但缺少 `/tree` 对应的节点选择与分支对比。
- **接入范围**　先在 Main 使用 `navigateTree`，同步当前节点、消息投影和分支摘要，允许编辑历史提问后另走一条分支。
- **验收**　切换分支、重启、恢复后内容一致。明确说明切换对话不会回滚代码或已经执行的操作。
- **依据**　`Pi docs/sessions.md 20–34` · `agent-session.d.ts 821–835`

### 从历史分叉或克隆会话

未接入 · Pi SDK · `fork`

从某条提问分叉，或把当前分支复制成独立会话。

- **盘点现状**　缺少 `/fork`、`/clone` 对应的产品操作。Pi 的 fork 属于运行时替换会话，会改变当前会话对象。
- **接入范围**　新建独立 Devdesk 会话映射，只复制允许保留的对话内容。重新绑定订阅，并依据新会话重算工具与模型。
- **验收**　原会话不受影响。新会话不继承审批、写权限、执行中任务、工作树或交付证据。
- **依据**　`Pi agent-session-runtime.d.ts 87–103` · [engine/agents.ts 523–525](../../apps/service/src/engine/agents.ts#L523)

### 会话导入与本地导出

未接入 · Pi SDK · `transfer`

导入 Pi JSONL，导出可续聊的 JSONL 或可阅读的 HTML。

- **盘点现状**　产品现有任务 ZIP 用于交付资料。Pi JSONL 默认导出当前分支，不能直接当作完整项目备份。
- **接入范围**　导入先预览项目归属、工作目录和冲突。导出说明分支范围，预览敏感内容并脱敏。
- **验收**　同一会话导出后可重新打开继续聊天。拒绝越界路径与错误项目映射，导入不执行历史命令。
- **依据**　`Pi agent-session.d.ts 852–861` · `agent-session-runtime.d.ts 87–103` · [engine/task-export.ts 199–203](../../apps/service/src/engine/task-export.ts#L199)

### 本轮纠偏与下一轮发送

部分接入 · Pi SDK + Devdesk · `queue`

发送时明确选择立即补充要求，或等当前回复结束后再发。

- **盘点现状**　工程侧已有 `steer`、`followUp`，普通项目有持久队列。两个入口的发送时机和可操作范围尚未统一。
- **接入范围**　保留现有队列，补发送方式、等待状态、撤回和重启恢复规则。对有副作用的在途操作明确显示状态。
- **验收**　分别在生成中、工具调用中和空闲时发送，确认消息不丢失、不重复、不插入其他会话。
- **依据**　[engine/agents.ts 1341–1344、1460–1467](../../apps/service/src/engine/agents.ts#L1341) · [workflow/discussions.ts 282–296](../../apps/service/src/workflow/discussions.ts#L282)

### 带保留要求的上下文压缩

部分接入 · Pi SDK · `compact`

允许指定压缩时必须保留的决定、限制和待办。

- **盘点现状**　自动和手动压缩已具备。手动调用 `session.compact()` 未传用户要求。
- **接入范围**　把可选保留要求传给 `compact(customInstructions)`，延用忙碌状态、取消和费用保护。
- **验收**　相同历史分别做普通压缩、带要求压缩，核对摘要及恢复后的上下文。不要打断执行中的轮次。
- **依据**　[agent/session-context.ts 57–73](../../apps/service/src/agent/session-context.ts#L57) · `Pi agent-session.d.ts 678`

### 会话独立选择模型与思考强度

部分接入 · Pi SDK + Devdesk · `isolation`

切换当前聊天模型，不影响同项目的其他会话。

- **盘点现状**　普通会话已有连接偏好，但同连接换型号可能写回共享配置。Git 工程 Main 的思考设置按项目和角色共享。
- **接入范围**　提供仅本会话生效的型号和思考强度覆盖，保留明确的项目默认、角色默认与恢复默认操作。
- **验收**　同一项目两个会话使用不同型号与思考强度，切换、重启后仍保持独立，共享连接配置不被改写。
- **依据**　[session/session-model.tsx 79–115](../../apps/web/src/features/session/session-model.tsx#L79) · [runtime/chat/composer.tsx 49–58](../../apps/web/src/features/runtime/chat/composer.tsx#L49) · [engine/agents.ts 531–536](../../apps/service/src/engine/agents.ts#L531)

## 扩展与项目配置

### 角色扩展包管理与重载

部分接入 · Pi 包管理 · `packages`

集中管理主包和补充包，显示来源、版本、启用状态与错误。

- **盘点现状**　已有本地、npm、Git 来源及加载逻辑。Git 工程角色页主要提示如何编辑配置。技能管理已有独立界面。
- **接入范围**　补安装预览、版本锁定、更新、禁用、移除、失败诊断和安全重载。第三方扩展代码独立授权。
- **验收**　换包后核对实际工具、命令和模板列表。无效包可停用，旧会话不残留旧工具，项目间相互隔离。
- **依据**　[agent/harness.ts 112–245](../../apps/service/src/agent/harness.ts#L112) · [engine/agents.ts 313、434–441](../../apps/service/src/engine/agents.ts#L313) · [runtime/settings/roles.tsx 36–41](../../apps/web/src/features/runtime/settings/roles.tsx#L36)

### 动态命令与参数补全

部分接入 · Pi 扩展 · `commands`

输入斜杠即可发现当前角色实际可用的命令、技能和参数。

- **盘点现状**　Git 工程 Main 有 8 个固定命令，普通会话有 4 个上下文命令。部分手输命令可透传，引用前缀可能影响识别。
- **接入范围**　先解析用户原文，再加入引用和权限说明。列出内置命令、扩展命令和 `/skill:name` 的来源、参数与冲突。
- **验收**　同一命令带引用和不带引用都能正确路由。禁用扩展后命令及时消失，未知命令不会被误执行。
- **依据**　[runtime/chat/references.ts 5–12](../../apps/web/src/features/runtime/chat/references.ts#L5) · [runtime/chat/suggested-prompt.tsx 61–77](../../apps/web/src/features/runtime/chat/suggested-prompt.tsx#L61) · [engine/runtime.ts 1753–1768](../../apps/service/src/engine/runtime.ts#L1753)

### 提示词模板

部分接入 · Pi 资源 · `templates`

选择已授权模板，填入参数，发送前预览展开结果。

- **盘点现状**　普通项目会手动展开用户模板，工程路径依赖 Pi 处理原文，两侧缺统一入口。
- **接入范围**　统一模板列表、参数说明、来源和命名优先级。保持附件、用户原文与系统补充内容的边界。
- **验收**　测试带空格和引号的参数、同名模板、引用、撤权和重新加载。一次发送只展开一次。
- **依据**　[agent/harness.ts 257–264](../../apps/service/src/agent/harness.ts#L257) · [agent/agent.ts 682–685](../../apps/service/src/agent/agent.ts#L682) · [engine/agents.ts 1465](../../apps/service/src/engine/agents.ts#L1465)

### 扩展弹窗与交互

部分接入 · Pi 扩展 · `dialogs`

让扩展能在工作台发起选择、确认、输入、通知和取消。

- **盘点现状**　Devdesk 有自己的 `ask_user` 和审批机制。工程的 `bindExtensions({})` 未提供通用 Pi 扩展 UI。
- **接入范围**　将可支持的交互映射到工作台，说明发起者和请求用途。登录、输入和审批分开处理，不直接渲染终端组件。
- **验收**　关闭弹窗、取消任务或切换项目时，扩展收到取消结果。没有交互界面时明确失败，不自动同意。
- **依据**　[engine/agents.ts 541](../../apps/service/src/engine/agents.ts#L541) · `Pi docs/extensions.md` · `docs/rpc-extension-ui.md`

### 指令来源与项目信任

部分接入 · Pi 资源 · `instructions`

展示本轮实际生效的项目指令、角色指令与技能来源。

- **盘点现状**　普通项目手动读取项目根指令，Git 工程还可能包含 Pi 目录和祖先目录的指令。项目代码资源当前有信任限制。
- **接入范围**　列出作用域、加载顺序、覆盖与冲突。将读取文字和允许执行项目扩展分开，保留显式技能选择。
- **验收**　对嵌套目录、普通项目、Git 工程、未分组和临时调查员逐一核对。未经信任的本地扩展不自动启动。
- **依据**　[agent/agent.ts 88–96、499–516](../../apps/service/src/agent/agent.ts#L88) · [engine/agents.ts 442–461](../../apps/service/src/engine/agents.ts#L442) · `Pi docs/security.md 57`

## 模型与认证

### 账号登录与订阅连接

部分接入 · Pi 模型服务 · `oauth`

按供应商提供 OAuth、设备码登录、刷新、退出与过期提示。

- **盘点现状**　已有 API Key 和兼容地址。工程在特定配置下可回退读取应用专用 Pi 认证，缺完整的桌面账号管理流程。
- **接入范围**　复用 Pi 支持的认证方式和应用隔离目录，按登录状态列出可用模型。不要默认复用用户其他客户端的登录。
- **验收**　验证登录取消、令牌过期、退出和换账号。会话记录、调试日志、导出中不出现密钥。
- **依据**　[engine/legacy-models.ts 31–51](../../apps/service/src/engine/legacy-models.ts#L31) · [server.ts 92](../../apps/service/src/server.ts#L92) · `Pi docs/providers.md`

### 更多原生供应商与可用模型目录

部分接入 · Pi 模型服务 · `providers`

区分供应商原生协议、兼容地址和当前账号实际可用的模型。

- **盘点现状**　主设置支持 Anthropic、OpenAI Chat Completions 和 Responses。已有部分模型列表读取及 OpenCode 适配，尚未覆盖 Pi 所有原生协议。
- **接入范围**　按实际需求增加 Google Gemini、Vertex 或 Bedrock 等原生适配。保留自定义端点，列明上下文、视觉输入和推理限制。
- **验收**　验证连接成功、流式输出、工具回传、取消和计费。只显示当前账号可用且产品能正确调用的模型。
- **依据**　[contracts/engine/model-settings.ts 16–28](../../packages/contracts/src/engine/model-settings.ts#L16) · [engine/model-runtime.ts 32–50](../../apps/service/src/engine/model-runtime.ts#L32) · [http/api.ts 424–459](../../apps/service/src/http/api.ts#L424)

### 图片生成与编辑

未接入 · Pi SDK · `images`

列出可用图片模型，用户指定优先，否则允许 Agent 按能力选择。

- **盘点现状**　现有视觉附件和截图解决图片输入。1.0.2 已有 `getAvailableOfType`、`generateImages` 和参考图编辑接口，当前聊天连接没有形成出图流程。
- **接入范围**　通过受控工具提供图片模型、尺寸、编辑能力和费用限制。接入进度、取消、预览与保存，无需先开放 Code Mode。
- **验收**　分别验证指定模型、自动选模、参考图编辑和无可用模型。图片按项目授权保存，重启后仍可查看，费用可追溯。
- **依据**　`Pi core/model-registry.d.ts 41–49` · `docs/models.md 166–181` · [agent/model-runtime.ts 12–36](../../apps/service/src/agent/model-runtime.ts#L12)

### 分类与决策模型

未接入 · Pi SDK · `classifier`

对请求分类、候选排序或辅助路由，保留用户最终决定。

- **盘点现状**　Pi 已提供 `classify` 和独立的分类模型目录。产品尚未把这类模型作为可配置能力。
- **接入范围**　先用于低风险分类，给出固定候选和不确定时的回退。授权、合入、验收继续由现有业务规则控制。
- **验收**　用项目样本比较准确率、耗时和成本。模型不可用或输出无效时，不改变审批与任务状态。
- **依据**　`Pi core/model-registry.d.ts 41–49` · `docs/models.md 129–164`

### 虚拟模型与自动路由

未接入 · Pi SDK · `router`

按请求复杂度、成本或故障情况，在获准模型间切换。

- **盘点现状**　已有按角色分配连接和算力共享。尚未使用 `registerVirtualModel` 按每次请求选择实际模型。
- **接入范围**　设置候选范围、预算和故障回退，保留用户明确指定。展示选择的模型和实际响应模型，工具续接优先维持同一路由。
- **验收**　模拟限流、超时、窗口不足与固定模型。不得把仅允许本机处理的内容转发到云端。
- **依据**　`Pi docs/virtual-models.md` · [engine/model-runtime.ts 67–90](../../apps/service/src/engine/model-runtime.ts#L67)

### 模型级预算、采样与快捷切换

部分接入 · Pi SDK · `tuning`

按模型设置思考预算、常用模型范围及支持的采样参数。

- **盘点现状**　已有思考档位、上下文窗口和费用保护。缺少更细的模型级参数、常用模型组和部分兼容性开关。
- **接入范围**　按实际协议显示可用参数。区分账号、连接和会话覆盖，默认沿用现有超时、重试及费用策略。
- **验收**　不支持的参数不进入请求，切换模型后重新检查能力，模型级设置不污染其他会话。
- **依据**　`Pi docs/settings.md 11–20` · `docs/models.md 101–125` · [engine/model-runtime.ts](../../apps/service/src/engine/model-runtime.ts)

## 按需接入

### Code Mode 脚本组合工具

未接入 · Pi 内建扩展 · `code`

在 QuickJS 中批量调用、筛选和合并工具结果。

- **盘点现状**　当前 SDK 会话未接入 `codemode`。Pi 的 MCP 默认暴露方式可能自动激活它。脚本失败不会撤销已执行的工具调用。
- **接入范围**　单独授权，先限制为只读工具。嵌套调用和图片、分类模型都要执行权限及费用检查，设置并发、时间和输出上限。
- **验收**　禁止的写入、命令、外发与模型调用不能通过脚本获得。中途取消能停止后续调用，已发生的副作用保留记录。
- **依据**　`Pi docs/codemode.md 3–18、203–207` · `docs/mcp.md 195–228`

### llama.cpp 本地模型管理

未接入 · Pi CLI 扩展 · `llama`

查看路由器模型，按需加载或卸载。

- **盘点现状**　产品可以连接兼容服务，尚未提供 `/llama` 的路由管理体验。
- **接入范围**　本地推理使用频繁时再接。把查看列表、加载模型、下载文件分成不同权限。
- **验收**　路由不可用时兼容连接仍可正常使用。加载前显示资源需求，退出只回收本应用持有的资源。
- **依据**　`Pi dist/extensions/index.js 5–12` · `docs/llama-cpp.md`

### Windows PowerShell 工具

部分接入 · Pi 原生工具 · `shell`

需要支持 Windows 原生脚本时，再补角色授权和执行环境。

- **盘点现状**　Pi 有独立 `powershell` 工具。Devdesk 有部分脚本适配，但桌面角色配置的七项枚举未包含它。
- **接入范围**　复用现有命令审批、路径规范、停止和输出限制。当前 macOS 范围不依赖此项。
- **验收**　在 Windows 实机验证路径、编码、取消和子进程退出，未授权角色不能执行。
- **依据**　[domain/domain.ts 41–46](../../apps/service/src/domain/domain.ts#L41) · [engine/agents.ts 427–432](../../apps/service/src/engine/agents.ts#L427) · `Pi core/tools/index.js`

### 缓存预热与成本提示

未接入 · Pi 设置 · `warming`

只在有成本收益证据时提供可选的缓存预热。

- **盘点现状**　当前产品明确关闭预热。普通缓存命中和额外发送请求维持缓存是两件事。
- **接入范围**　保留默认关闭，在支持的供应商上单独试点，展示额外请求、费用和停止条件。
- **验收**　对相同任务比较首字延迟、缓存命中率和总费用。关闭后不再发出预热请求。
- **依据**　[agent/agent.ts 488–491](../../apps/service/src/agent/agent.ts#L488) · `Pi docs/settings.md 18–19`

### 外链分享与问题上报

未接入 · Pi CLI · `external`

涉及把会话或诊断信息发到外部服务，建议默认关闭。

- **盘点现状**　Pi 提供 `/share` 和 `/bug`。Devdesk 的任务交付与本地导出有不同的数据范围。
- **接入范围**　先完成本地导出。确有需求时再加入脱敏预览、目的地、可见范围和单次确认。
- **验收**　取消时没有上传请求，用户能核实最终发送内容和接收方。
- **依据**　`Pi docs/sessions.md 56–66` · `docs/slash-commands.md`

### 终端界面与独立运行模式

未接入 · Pi CLI / TUI · `terminal`

终端主题、快捷键、外部编辑器、打印、JSON 和 RPC 模式。

- **盘点现状**　桌面端已有 React 工作台与本地服务，终端组件和 Pi 的 CLI 控制协议没有直接映射。
- **接入范围**　仅在需要终端客户端、外部控制或无界面运行时单列。会话复制、文件引用和键盘操作优先复用桌面交互。
- **验收**　新客户端不得绕开现有鉴权、会话归属、工具授权和任务状态机。
- **依据**　`Pi docs/cli-integration.md` · `docs/rpc.md` · `docs/tui.md`

### GIF 动画生成

未接入 · 产品另建 · `gif`

需要分帧生成或渲染、时间控制与编码。

- **盘点现状**　Pi 的图片输入输出和 GIF 格式识别不能证明具备完整的动画生成流程。
- **接入范围**　按需要复用图片模型和产物管理，单列帧序列、时长、循环、预览和文件导出。
- **验收**　检查成品帧数、时长、循环与实际播放，不把单帧图片当作动画交付。
- **依据**　`Pi docs/codemode.md 165–201` · Devdesk 附件与媒体输出范围

## 可复用能力

### 文件与命令工具

可复用 · Pi + Devdesk · `native`

`read`、`find`、`grep`、`ls`、`write`、`edit`、`bash` 已按角色接入。

- **盘点现状**　不同角色可用集不同。默认 Git 工程 Main 没有 `bash`，Worker 的写入还受任务目录限制。
- **复用范围**　复用角色和路径校验。扩展或 MCP 不能因同名替换而获得更高权限。
- **回归**　回归 Main、TaskLead、Worker、临时调查员与未分组授权边界。
- **依据**　[domain/domain.ts 41–46](../../apps/service/src/domain/domain.ts#L41) · [engine/workspace-policy.ts 29–92](../../apps/service/src/engine/workspace-policy.ts#L29)

### 技能导入、分配与引用

可复用 · Pi + Devdesk · `skills`

已有技能选择、角色分配、内置技能、引用和读取记录。

- **盘点现状**　产品限制了 Pi 默认的自动发现，保障角色资源按授权生效。
- **复用范围**　保留现有选择规则，将实际加载结果并入扩展清单。开发技能和产品技能继续分开。
- **回归**　确认未选择的项目技能不能经命令、热重载或恢复历史绕过限制。
- **依据**　[agent/harness.ts 248–256](../../apps/service/src/agent/harness.ts#L248) · [engine/agents.ts 438–441](../../apps/service/src/engine/agents.ts#L438) · [runtime/settings/roles.tsx](../../apps/web/src/features/runtime/settings/roles.tsx)

### 会话保存、恢复与上下文

可复用 · Pi + Devdesk · `history`

新建、恢复、命名、归档、上下文查看、压缩和用量已有入口。

- **盘点现状**　两个入口的功能分布不同。部分能力由菜单提供，不依赖同名斜杠命令。
- **复用范围**　保留已有记录与映射。只补分支、导入导出、保留要求和排队控制。
- **回归**　升级后用旧会话验证消息、工具、模型、摘要与统计能恢复。
- **依据**　[agent/agent.ts 563–565](../../apps/service/src/agent/agent.ts#L563) · [engine/agents.ts 523–525](../../apps/service/src/engine/agents.ts#L523) · [agent/session-context.ts](../../apps/service/src/agent/session-context.ts)

### 会话浏览器与试运行验收

可复用 · Devdesk · `browse`

`browser` 可操作网页，`browser_check` 用于受管预览的交互断言。

- **盘点现状**　三个主会话入口都提供 `browser`。`browser_check` 属于任务验收，不能作为通用公网检索的证明。
- **复用范围**　保留浏览器处理动态网页、登录与手动接管。公网搜索优先使用独立检索能力。
- **回归**　验收证据继续绑定具体候选、实例和版本，普通网页结果不得替代验收。
- **依据**　[browser/sessions.ts 10–16](../../apps/service/src/browser/sessions.ts#L10) · [engine/runtime.ts 2848](../../apps/service/src/engine/runtime.ts#L2848) · [workflow/lead-turn.ts 161](../../apps/service/src/workflow/lead-turn.ts#L161)

### 记忆与工程知识检索

可复用 · Devdesk · `knowledge`

`search_memory` 搜角色记忆，`search_knowledge` 在允许召回时搜本地知识。

- **盘点现状**　临时工程关闭召回时 Main 有 45 个工具。开启后新增搜索与读取知识两个工具。
- **复用范围**　保留项目隔离和来源。用户能区分本地历史、网页检索结果与当前实测证据。
- **回归**　未开启召回时不注入知识工具。切换项目后不可见其他项目的受限知识。
- **依据**　[engine/runtime.ts 1147–1162](../../apps/service/src/engine/runtime.ts#L1147) · [resources/workspace-knowledge.ts 31](../../apps/service/src/resources/workspace-knowledge.ts#L31) · 本机模型请求

### 任务协作、审批与交付

可复用 · Devdesk · `flow`

已有 Main、TaskLead、Worker、任务工作树、审批和交付证据。

- **盘点现状**　这些流程由产品状态机管理，Pi 的会话和扩展只承担其中的运行能力。
- **复用范围**　新增扩展、分支和模型路由沿用当前任务状态机及版本约束，不复刻一套并行流程。
- **回归**　分支、恢复、重载和更换工具都不能复用失效的审批或提交验收结果。
- **依据**　[docs/agent-devdesk/capability-map.md 18–32](capability-map.md#L18) · [engine/runtime.ts](../../apps/service/src/engine/runtime.ts)
