# 06 模型、角色与工具怎样组成一次执行

[总览](README.md) · [上一章](05-memory.md) · [下一章](07-tools.md)

同一个项目里，Main 可以讨论需求，TaskLead 可以组织实施，Worker 可以修改分配给自己的文件。要解释它们的行为，先分别看**用哪个模型、收到哪些材料、允许做哪些操作**。以下以 Git 工程 `/api/v2` 为主，标出原工作台 `/api` 的差异。

## 6.1 一次请求经过哪些模块

Pi 是服务端运行 Agent 的 SDK。它把一轮对话拆成一次或多次模型调用。例如先向模型询问要看哪个文件，再把读取结果交给模型生成答案。

```mermaid
flowchart TD
    Start["会话或任务发起执行"] --> Role["确定角色、项目和本次分工"]
    Role --> Model["模型连接与上下文窗口"]
    Role --> Resource["角色指令、扩展和技能"]
    Role --> Policy["角色授权与业务工具"]
    Model --> Pi["建立或复用 Pi 会话"]
    Resource --> Pi
    Policy --> Pi
    Pi --> Request["准备上下文并检查预算"]
    Request --> Infer["直连模型或调用共享算力"]
    Infer --> Result{"模型返回什么"}
    Result -->|工具请求| Tool["本机校验并返回工具结果或拒绝原因"]
    Tool --> Request
    Result -->|最终答复| Done["交回会话或任务流程"]
    Infer -.-> Usage["记录活动与可归属的用量"]
```

从 [Runtime](../../../apps/service/src/engine/runtime.ts) 的 `startMain`、`leadTools` 和 Worker 创建处看业务工具，从 [AgentFactory.createActor](../../../apps/service/src/engine/agents.ts) 看模型、资源、会话及请求怎样组装。

## 6.2 连接设置怎样生效

Git 工程的[模型页](../../../apps/web/src/features/runtime/settings/models.tsx)和服务级设置共用一套连接、角色分配和压缩策略。工程间的用量分别记录。原工作台的[连接设置](../../../apps/web/src/features/settings/model-connections.tsx)单独保存。

```mermaid
flowchart TD
    Form["工程引擎连接"]
    Form -->|测试| Probe["用草稿请求模型并返回结果"]
    Form -->|保存或重新分配| Version{"版本一致吗"}
    Old["原工作台已保存连接"] -->|用户显式导入连接及密钥| Version
    Version -->|否| Reload["拒绝旧版本写入，重新读取"]
    Version -->|是| Store[("共享模型设置库")]
    Store --> Main{"Main 忙吗"}
    Main -->|是| Keep["本轮沿用原模型和资源"]
    Main -->|否| Resolve["下次取得实例时重读设置"]
    Keep -->|空闲后再次调用| Resolve
    Resolve --> Compare{"实例可复用吗"}
    Compare -->|否| New["重新创建执行实例"]
    Compare -->|是| Reuse["复用实例"]
```

模型、资源或项目能力版本变化时，Main 会在空闲后的下次调用中重建实例。测试不会保存草稿。首次保存的连接会成为默认值。显式导入调用 `POST /api/v2/models/from-workspace`，后续更新各自维护。可从[导入路由](../../../apps/service/src/http/engine.ts)、[连接路由](../../../apps/service/src/engine/model-routes.ts)、[版本检查与保存](../../../apps/service/src/engine/model-settings.ts)和 `Runtime.acquireMain` 核对。

## 6.3 同一角色为什么用了不同模型

先定位发起本轮调用的入口。两个入口的“默认模型”指向不同的配置。

```mermaid
flowchart TD
    Entry{"从哪里发起"} -->|Git 工程| Global{"有默认连接吗"}
    Global -->|是| Pick["角色连接优先，默认连接兜底"]
    Global -->|否| Legacy["角色配置、启动覆盖、Pi 默认值依次查找"]
    Entry -->|原工作台| Pref{"已选会话连接吗"}
    Pref -->|是| Selected["采用该连接和对应模型"]
    Pref -->|否| Profile["角色连接优先，工作区兜底"]
    Profile --> Override["若指定角色型号则覆盖"]
    Pick --> Ready{"模型可用吗"}
    Legacy --> Ready
    Selected --> Ready
    Override --> Ready
    Ready -->|否| Error["返回配置错误"]
    Ready -->|是| Run["按协议和模型创建调用"]
```

原工作台 [Main 会话](../../../apps/service/src/workflow/discussions.ts)会传入会话偏好，[角色交接](../../../apps/service/src/workflow/role-run.ts)按本次配置生成运行记录。Git 工程查 [resolveModel](../../../apps/service/src/engine/agents.ts)。托管连接的[协议适配](../../../apps/service/src/engine/model-runtime.ts)支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages。

## 6.4 角色指令和技能怎样进入会话

Harness 是角色启动时加载的指令与扩展包。技能则提供可按需读取的做事方法。下图描述 Git 工程中常规角色与两类临时成员的区别。

```mermaid
flowchart TD
    Role{"本次执行者"} -->|常规角色| Package["解析角色主包与补充包"]
    Package --> Check{"主包扩展可用吗"}
    Check -->|否| Fail["报告 Harness 加载失败"]
    Check -->|是| Snapshot["合并指令与技能清单"]
    Snapshot --> Session["按需恢复历史或新建 Pi 会话"]
    Role -->|只读调查员| Investigate["沿用 Main 模型"]
    Role -->|共享开发成员| Edit["选用 Worker 模型"]
    Investigate --> Isolated["仅传分工指令与指定工具"]
    Edit --> Isolated
    Isolated --> Temporary["独立内存会话，结束时释放"]
```

两类临时成员都跳过常规主包和角色技能，也不会整段继承 Main 的聊天记录。可对照[只读调查](../../../apps/service/src/engine/collaboration.ts)、[共享开发成员](../../../apps/service/src/engine/workspace-workers.ts)与 [Runtime.runWorkspaceWorker](../../../apps/service/src/engine/runtime.ts)。原工作台另走[角色包解析](../../../apps/service/src/agent/harness.ts)和 [Agent 适配器](../../../apps/service/src/agent/agent.ts)，默认 Main 还会按探索、拟提案阶段提供对应指引。

```mermaid
flowchart TD
    Managed["全局技能库中的自管副本"] --> Assign["在工程中分配给角色"]
    Global["发现全局外部技能"] --> Load["选择加载的外部来源"]
    Load --> Assign
    Project["发现项目外部技能"] --> Assign
    Assign --> Verify{"来源和文件有效吗"}
    Verify -->|否| Skip["保留选择，跳过不可用技能"]
    Verify -->|是| Index["将所选技能加入可用清单"]
    Index --> Use{"正文使用证据"}
    Use -->|仅列出名称| None["只能确认可发现"]
    Use -->|提示被接收或成功读取主文件| Record["按执行记录技能来源"]
```

例如，Worker 可以在清单里看到某项技能，最终并没有读取它。排查时依次检查[角色分配](../../../apps/web/src/features/runtime/settings/roles.tsx)、[资源快照和外部路径复核](../../../apps/service/src/engine/agent-resources.ts)、[技能使用记录](../../../apps/service/tests/skill-usage.test.ts)，最后核对产出是否符合要求。技能内容本身不授予工具权限。

## 6.5 工具权限在哪里检查

工程启动时，[服务接线](../../../apps/service/src/http/engine.ts)读取角色的基础工具权限和 Worker 并发数。运行时再按本次任务、会话和项目能力组装工具。下图追踪模型发起的一次工具调用。

```mermaid
flowchart TD
    Call["Pi 收到工具调用"] --> Allowed{"工具已授权吗"}
    Allowed -->|否| Deny["拒绝并返回原因"]
    Allowed -->|是| Type{"属于哪类工具"}
    Type -->|原生文件工具| Path["核对路径和写入范围"]
    Type -->|会话编辑或任务工具| Business["核对授权、状态和版本"]
    Type -->|联网、媒体或 MCP| Capability["复核角色开关和授权"]
    Path --> Valid{"对应检查通过吗"}
    Business --> Valid
    Capability --> Valid
    Valid -->|否| Deny
    Valid -->|是| Execute["在本机执行工具并返回结果"]
```

- Git 工程 Main 的原生写入限于获准的草稿和原型目录。直接修改项目文件走[会话编辑工具](../../../apps/service/src/workspace/session-edits.ts)，详见[会话开发](03-development.md)。
- 正式 Worker 的原生写入受[工作树、任务状态与分工范围](../../../apps/service/src/engine/workspace-policy.ts)约束。文件路径检查只覆盖对应的文件工具，获准执行的命令和扩展仍可能使用本机用户权限。
- 接入[项目能力](../../../apps/service/src/pi/session.ts)时会检查工具重名和授权版本。按需开放的 MCP 工具通过 `tool_search` 发现。授权更新可使旧会话的工具失效，下一轮再绑定。具体执行见[工具篇](07-tools.md)。

## 6.6 上下文快满时怎样处理

Git 工程托管连接优先用指定窗口，其次用内置目录中匹配的窗口，再用全局兜底值。服务会把刚加入的用户输入、工具结果等纳入本轮预算。

```mermaid
flowchart TD
    Estimate["估算本次请求并预留输出空间"] --> Need{"达到压缩条件吗"}
    Need -->|仍有余量且未触发| Send["发往模型"]
    Need -->|达到软阈值且有旧历史可压缩| Enabled{"可以自动压缩吗"}
    Need -->|硬窗口不足| Enabled
    Enabled -->|是| Summary["保留待发输入和近期内容，尝试摘要旧历史"]
    Summary --> Fits{"窗口够用吗"}
    Enabled -->|否| Fits
    Fits -->|能| Send
    Fits -->|不能| Block["本地拦截，提示缩小输入或调整窗口"]
```

例如，采用默认兜底窗口 256,000 且没有更低的费用保护阈值时，80% 对应 204,800 Token。当前请求还有空间、旧历史又不足以压缩时，仍可继续发送。手动 `/compact` 还要检查实例已加载、会话空闲和模型配置一致。摘要会产生模型用量，原始聊天仍可查看。详见[阈值契约](../../../packages/contracts/src/engine/model-settings.ts)、[请求预算](../../../apps/service/src/engine/context-budget.ts)和[压缩回归](../../../apps/service/tests/session-context.test.ts)。

## 6.7 直连与共享算力怎样重试

Git 工程发起模型调用时，只有托管连接且项目获准使用共享算力，才交给共享调度。两条路径分别处理故障。

```mermaid
flowchart TD
    Request["准备发送推理请求"] --> Route{"本次启用共享调度吗"}
    Route -->|否| Direct["直连当前模型服务"]
    Direct --> Status{"收到 HTTP 503 吗"}
    Status -->|是| Wait["保留请求体，退避等待"]
    Wait -->|未取消| Direct
    Wait -->|取消| Stop["结束等待"]
    Status -->|否| SDK["将响应交给 SDK"]
    Route -->|是| Nodes["按项目授权和策略选择连接"]
    Nodes --> Try["尝试本机或配对设备"]
    Try --> Switch{"输出前要切换吗"}
    Switch -->|符合切换条件且有可用候选| Next["改用下一连接"]
    Next --> Try
    Switch -->|成功或无法继续| SDK
```

[直连重试](../../../apps/service/src/engine/model-retry.ts)只对明确的 503 采用这套等待逻辑，退避从 1 秒增加到 30 秒，有效的 `Retry-After` 可要求更长等待。启用干预的后台执行和分工另有[流停滞与重复输出检查](../../../apps/service/src/engine/model-stream.ts)。共享调度按策略处理 402、429 等限额响应及连接故障，已开始传输的输出中断时不会跨设备自动重播。

## 6.8 另一台设备承担什么工作

两套设置页都使用 [`/api/compute`](../../../apps/service/src/http/engine.ts)。以开发机 A 和提供模型连接的设备 B 为例，双方配对后还需要项目授权。

```mermaid
flowchart TD
    B["B 开启提供并选择可共享连接"] --> Pair["双方确认配对"]
    A["A 开启使用其他设备算力"] --> Pair
    Pair --> Scope["A 授权项目使用指定设备或全部已配对设备"]
    Scope --> Filter["按可用状态、协议和允许的模型筛选"]
    Filter --> Policy{"选用哪台设备"}
    Policy -->|本机| Local["A 调用本机配置的模型服务"]
    Policy -->|远端| Gate["B 复核配对、资源、请求格式、并发和额度"]
    Gate -->|拒绝| Error["向 A 返回错误，按策略处理"]
    Gate -->|通过| Remote["B 使用自己的连接请求模型服务"]
    Local --> Stream["A 接收模型输出"]
    Remote --> Stream
    Stream --> Pi["A 继续执行工具、保存会话与管理 Git"]
```

调度支持本机优先、空闲优先、成本优先和手动指定。手动模式只使用指定资源，资源不可用会失败。允许换模型也需要同协议和明确选择的替代型号。**B 及其模型服务能看到推理正文**，其中可能包含代码、附件、历史消息和工具结果。详见[算力设置](../../../apps/web/src/features/compute/compute-settings.tsx)、[候选排序与提供端检查](../../../apps/service/src/compute/service.ts)和[双机操作手册](../compute-sharing.md)。

## 6.9 用量怎样归到会话和任务

窗口占用反映下一次请求要带多少内容，累计用量统计已经发生的调用。因此压缩后即使窗口占用下降，累计用量也可能增长。

```mermaid
flowchart TD
    Entries["Pi 新增回复、用量或原生摘要条目"] --> Match{"用量有效且可归属吗"}
    Match -->|否| Skip["跳过无法归属的条目"]
    Match -->|是| Quote["按单次输入、输出和缓存估价"]
    Quote --> Priced{"计价信息足够吗"}
    Priced -->|是| Cost["记录 Token 和估算金额"]
    Priced -->|否| Tokens["记录 Token，金额标为未知"]
    Cost --> Save[("工程用量表")]
    Tokens --> Save
    Save --> Session["按执行记录查询会话用量"]
    Save --> Task["按连接及任务汇总项目用量"]
```

[工程用量采集](../../../apps/service/src/engine/model-usage.ts)按 SDK 会话 ID 和条目 ID 去重，在 TaskLead 会话统计中排除正式 Worker，核算整项研发任务应看任务汇总。原工作台另走[工作区用量存储](../../../apps/service/src/storage/usage.ts)。[单次估价](../../../apps/service/src/agent/model-usage.ts)依据本地配置和已知价格，算力共享替换模型后应另核对提供方记录。

## 6.10 继续核对

| 要核对的行为 | 手册 | 回归入口 |
| --- | --- | --- |
| 连接切换、版本冲突、等待取消 | [模型与上下文](../modules/runtime/models.md) | [连接配置](../../../apps/service/tests/model-settings.test.ts) · [重试](../../../apps/service/tests/model-retry.test.ts) · [计量](../../../apps/service/tests/model-usage.test.ts) |
| 角色实际读取的技能与工具 | [角色与技能](../modules/runtime/roles.md) · [Pi 能力](../pi-capabilities.md) | [资源变更与释放](../../../apps/service/tests/agent-resources-runtime.test.ts) · [工具授权](../../../apps/service/test/pi-capabilities.test.ts) |
| 配对、额度与路由 | [算力共享](../compute-sharing.md) | [回环集成](../../../apps/service/test/compute-integration.test.ts) · [工程调度](../../../apps/service/tests/compute-routing.test.ts) |

[总览](README.md) · [上一章](05-memory.md) · [下一章](07-tools.md)
