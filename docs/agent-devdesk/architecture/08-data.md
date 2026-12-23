# 08 从界面追到数据、证据与恢复点

[总览](README.md) · [上一章](07-tools.md) · [开发文档](../README.md)

先选对项目和 API，再看数据的生命周期。一次任务可能同时有界面缓存、数据库记录、磁盘上的工作树和外部模型请求。要复查什么，就沿对应的记录往回找。

## 8.1 哪些数据会跨重启保留

```mermaid
flowchart TD
    Data["本机服务数据目录"] --> Base[("data.sqlite 原工作台")]
    Data --> Legacy["原会话文件与任务工作树等"]
    Data --> Engine["engine 目录"]
    Engine --> Registry[("projects.sqlite 工程登记与知识范围")]
    Engine --> Common["共享模型设置、全局角色记忆与资源"]
    Engine --> Project["projects 下按工程 ID 分目录"]
    Project --> Runtime[("pidone.sqlite 会话、事件与任务")]
    Project --> Memory[("memory.sqlite 项目角色记忆")]
    Project --> KB[("knowledge.sqlite 知识、学习队列与索引")]
    Project --> Files["配置、SDK 会话文件、附件与运行产物"]
```

表中的路径按[服务配置](../../../apps/service/src/engine/config.ts)与[启动入口](../../../apps/service/src/server.ts)解释。数据根目录由启动环境决定，不能仅凭应用名称判断读的是哪套数据。

| 要复查的对象 | 先定位 | 还需要核对 |
| --- | --- | --- |
| 原会话与任务 | [工作台存储](../../../apps/service/src/storage/store.ts)里的项目、会话、任务记录 | 任务事件、附件、SDK 文件与工作树分别保存 |
| Git 工程历史 | [工程存储](../../../apps/service/src/engine/store.ts)中的工程内 ID 与事件序号 | 运行实例 ID 重启后会改变，SDK 文件缺失会影响后续上下文 |
| 同一目录的知识 | [目录到知识范围的映射](../../../apps/service/src/http/workspace-memories.ts) | 普通项目与工程可复用知识范围，未分组单独隔离 |
| 实际代码 | 已登记项目目录、具体任务工作树或候选所在目录 | 确认分支、提交和未提交内容。仅恢复数据库不会恢复磁盘文件 |
| 临时状态 | 正在运行的服务与当前页面 | 调查组、终端缓冲、脱敏映射和请求日志正文不能靠重开会话恢复 |

## 8.2 如何从通知追到一次执行

```mermaid
flowchart TD
    Notice["Git 工程消息中心"] --> Kind{"消息关联什么"}
    Kind -->|普通消息| Chat["按会话 ID 和消息 ID 回到原文"]
    Kind -->|待审提醒| Revision["按任务 ID 和交付版本打开记录"]
    Board["任务看板"] --> Task["当前任务与目标版本"]
    Task --> Team["团队视图查看依赖、分工和状态"]
    Team --> Run["按执行 ID 查成员尝试"]
    Run --> Details["对齐工具活动、用量、技能和记忆记录"]
    Task --> Current["定位当前交付版本"]
    Current --> Proof["核对候选、阶段、代码提交和检查批次"]
    Revision --> Proof
    Proof --> Valid{"仍是可操作版本吗"}
    Valid -->|否| History["只读历史，重新定位最新版本"]
    Valid -->|是| Decide["由交付服务再次校验决策"]
```

例如，Worker 在第一次执行中失败，重试后成功，旧提醒又指向已被替换的候选。先用分工 ID 找出两次执行，再按执行 ID 分开读。最后核对最新候选的正式检查。费用还要看已记录成员数与总数，缺报会影响合计。

定位[消息目标](../../../apps/web/src/engine/inbox.ts)、[团队增量合并](../../../apps/web/src/engine/team.ts)、[监控汇总](../../../apps/service/src/engine/monitor.ts)和[记录查询手册](../modules/tasks/monitoring.md)。

## 8.3 文件、差异与演进图各读哪份代码

```mermaid
flowchart TD
    Open{"打开的视图"} -->|项目文件| Browse["核对项目根目录和受保护路径"]
    Browse --> Read["列目录、搜索或只读查看当前文件"]
    Open -->|任务相关| Stage{"查看哪个阶段"}
    Stage -->|提案或任务变更| Change["按提案或任务定位变更文件"]
    Change --> Detail["查看清单、规格和变更内容"]
    Stage -->|交付差异| Delivery["按交付版本读差异及证据"]
    Open -->|任务演进| Evolution["读取任务基线、工作树与合入信息"]
    Evolution --> Git["查询真实 Git 提交和父子关系"]
    Git --> Graph["展示演进关系，标出不可用的历史"]
    Stage -->|原任务编辑| Edit{"任务和文件版本允许保存吗"}
    Edit -->|否| Reject["只读或要求重新加载"]
    Edit -->|是| Save["保存到任务工作树，记录文件事件"]
    Save -->|原处于待合入| Recheck["清除旧验收批次，要求重新验收"]
```

工程文件面板读当前目录。交付页能定位特定历史版本。任务演进图由任务记录和 Git 历史计算，读取它不会推进任务状态。共享会话的差异另按受管编辑快照计算，见[第 03 章](03-development.md)。

源码包括[文件面板](../../../apps/web/src/features/runtime/views/files.tsx)、[项目读取](../../../apps/service/src/engine/project-files.ts)、[变更内容读取](../../../apps/service/src/engine/change-reader.ts)、[演进关系](../../../apps/service/src/engine/evolution.ts)和[原任务文件接口](../../../apps/service/src/http/api.ts)。

## 8.4 为什么活动摘要、请求日志与服务日志不同

```mermaid
flowchart TD
    Execution["一次模型与工具执行"] --> Tool["工具调用开始与结束"]
    Tool --> Pair["按调用 ID 配对，筛选可显示字段"]
    Pair --> Trace["回复活动按顺序保存，界面分组展示"]
    Execution --> Model{"请求经过日志采集且已开启吗"}
    Model -->|否| Skip["不保留本次请求副本"]
    Model -->|是| Capture["过滤请求副本，随响应流收集可见内容"]
    Capture --> Cache[("服务内存中的请求记录")]
    Cache --> Compare{"同项目、会话和模型的历史前缀可复用吗"}
    Compare -->|是| Delta["显示新增输入与变动参数"]
    Compare -->|否| Full["查看本次完整可展示副本"]
    HTTP["工程 API 请求"] --> Log["记录时间、方法、路由模板与状态码"]
```

- [活动轨迹](../../../apps/service/src/activity-trace.ts)保留公开操作信息。连续工具调用在[会话面板](../../../apps/web/src/features/session/session-trace.tsx)中可折叠，部分本机命令详情由[独立接口](../../../apps/service/src/http/local-commands.ts)提供。
- [请求日志](../../../apps/service/src/privacy/request-logs.ts)最多保存最近 1,000 条，开关持久化，记录留在服务内存。关闭开关会清空当前列表。流式响应由[采集适配器](../../../apps/service/src/privacy/request-log-fetch.ts)观察。历史压缩、改写或前次记录被清除时可能没有增量可比。
- [工程 HTTP 日志](../../../apps/service/src/http/engine.ts)使用路由模板。服务启动与异常还可查数据目录的 `service.ndjson`。请求日志的过滤只作用于展示副本，判断外发内容要核对实际发送路径。

## 8.5 本地脱敏在什么时候调用模型

**点“本地检查”时，原文只交给本机服务和本机 spaCy 识别进程。点“确认发送并分析”后，服务才把核对过的副本交给所选对话模型。** 这条路径由主会话的盾牌按钮打开，普通聊天、附件和已有草稿不会自动经过双语识别。

### 从原文到确认发送

```mermaid
flowchart TD
    Input["输入原文或导入纯文本"] --> Check["本机检查规则和中英文实体"]
    Check --> Result{"检查结果"}
    Result -->|禁止外发或检查失败| Block["阻止发送，不签发预览凭据"]
    Result -->|检查完成| Preview["查看脱敏副本"]
    Preview -->|选中遗漏内容并手动隐藏| Check
    Preview -->|只复制| Copy["在本机复制副本"]
    Preview -->|有接收方且用户确认发送| Valid{"会话、连接和凭据仍有效吗"}
    Valid -->|否| Retry["重新预览并核对接收方"]
    Valid -->|是| Send["向对话模型发送副本和固定提示"]
    Send --> Reply["检查回复中的引用并展示草稿"]
    Reply -->|用户选择还原| Restore["在本机还原匹配字段并清除映射"]
```

未配置对话模型时仍可在本机检查和复制。配置了可用接收方时，服务把副本和引用映射保存在内存中，签发绑定会话与连接的 `decisionId`，30 分钟后失效。确认发送时，页面只提交会话范围和凭据，服务从内存取回已核对的副本。仅姓名、机构和金额的匹配字段可还原。取消等待无法撤回已发出的请求。

### 一次本地检查怎样执行

```mermaid
flowchart TD
    Web["脱敏窗口"] --> API["POST /api/privacy/preview"]
    API --> Rules{"检查会话、禁止外发词、凭据和输入格式"}
    Rules -->|不允许继续| Stop["拒绝本次预览"]
    Rules -->|允许| Scan["记录账号、金额、邮箱及手动隐藏区间"]
    Scan --> Queue["排队使用本机识别进程"]
    Queue --> Warm{"已有可复用进程吗"}
    Warm -->|否| Load["启动进程并加载两个模型"]
    Load -->|加载失败| Stop
    Load -->|就绪| Pipe["通过标准输入传入原文"]
    Warm -->|是| Pipe
    Pipe --> Split["按行和文字类型提取片段"]
    Split -->|含汉字| ZH["zh_core_web_sm"]
    Split -->|含英文字母| EN["en_core_web_sm"]
    ZH --> Hits["返回原文区间、类型和语言"]
    EN --> Hits
    Split -->|没有适用片段| Hits
    Hits --> Validate{"UTF-16 位置和类型有效吗"}
    Validate -->|否| Stop
    Validate -->|是| Merge["补全门牌和公司名称，合并重叠区间"]
    Scan -.规则区间.-> Merge
    Merge --> Preview["替换敏感内容，复核会话与连接后返回副本"]
```

两个模型在同一个进程内加载，混排文本按语言分别处理。进程把实体位置换算为 JavaScript 使用的 UTF-16 下标，确保表情符号之后的姓名仍能对齐原文。命中同一姓名时，单次预览沿用同一个替换标记。模型可能漏掉中文姓名和机构，发送前仍需核对。

| 运行条件 | 服务行为 |
| --- | --- |
| 多个窗口同时检查 | 每个服务共用一个进程，串行处理。执行中和排队合计最多 8 个请求，超出时本次检查失败 |
| 模型缺失、进程异常或结果无效 | 阻止生成副本，不回退到仅靠规则放行 |
| 识别请求取消或超过 75 秒 | 等待中的请求不再进入推理。若已占用管道，终止该进程，防止迟到的结果被下一次预览使用 |
| 成功检查后空闲 60 秒或服务关闭 | 释放识别进程。服务仍在运行时，下次检查按需重新加载。已有预览凭据单独计时 |

沿调用顺序查看[脱敏窗口](../../../apps/web/src/features/session/privacy-dialog.tsx)、[路由和凭据](../../../apps/service/src/privacy/routes.ts)、[规则与替换](../../../apps/service/src/privacy/session.ts)、[进程管理](../../../apps/service/src/privacy/ner-worker.ts)、[双语推理](../../../apps/service/src/privacy/spacy_ner.py)、[区间校验](../../../apps/service/src/privacy/entities.ts)和[确认外发](../../../apps/service/src/privacy/outbound.ts)。

### 模型怎样进入桌面应用

```mermaid
flowchart TD
    Setup["开发机运行 pnpm setup:privacy"] --> Wheels["读取本地模型包，缺少时从官方发布页获取"]
    Wheels --> Verify["校验两个模型包的 SHA-256"]
    Verify --> Env["安装到 apps/service/.privacy-venv"]
    Env -->|源码开发| Dev["独立环境中的 Python 运行 spacy_ner.py"]
    Env -->|桌面构建| Pack["PyInstaller 封装解释器、依赖和双语模型"]
    Pack --> Test{"打包程序能识别中英文样例吗"}
    Test -->|否| Fail["停止打包"]
    Test -->|是| Bundle["随桌面服务分发 dist/privacy-ner"]
    Bundle --> App["服务按需启动 privacy-ner 可执行文件"]
    Dev --> Local["通过本机管道离线识别"]
    App --> Local
```

当前使用 spaCy 3.8.2 和两个 3.8.0 模型。桌面版使用随包提供的运行环境，检查时无需下载模型。模型只用于实体识别，原有自研分类器已移除。

参阅[环境准备](../../../scripts/setup-privacy.mjs)、[打包与自检](../../../scripts/pack-privacy.mjs)、[桌面服务组装](../../../scripts/pack-sidecar.mjs)、[第三方许可](../../../apps/service/NOTICE-Privacy.md)、[评测结果](../../../apps/service/benchmarks/privacy/README.md)和[本地脱敏操作说明](../local-privacy.md)。

## 8.6 归档、回收、导出和恢复

```mermaid
flowchart TD
    Action{"用户想处理什么"}
    Action -->|隐藏会话| Archive["切换归档标记，保留历史"]
    Action -->|导出工程任务| Export["按任务选择关联消息、记录和可导出文件"]
    Export --> Zip["过滤内部字段并输出 ZIP"]
    Action -->|移除任务| API{"任务属于哪套入口"}
    API -->|原工作台| Legacy["核对版本、同方案任务与当前活动"]
    Legacy -->|忙或选择不完整| Reject["拒绝本批操作"]
    Legacy -->|允许| Move["成组移入任务与关联会话记录"]
    API -->|Git 工程| Stop["停止任务活动，必要时置为暂停"]
    Stop --> Mark["关闭关联浏览器，标记删除时间"]
    Move --> Trash{"回收站操作"}
    Mark --> Trash
    Trash -->|恢复| Restore["恢复可见记录，执行需另行继续"]
    Trash -->|确认永久删除| Purge["按所属服务清理任务记录，无法从回收站恢复"]
```

工程导出包用于查阅所选任务，不能替代完整数据备份。原工作台永久删除任务记录后，Main 消息、附件、用量和磁盘文件仍各有保留规则。删除任务也不会把已合入的目标分支退回旧提交。

入口见[原工作台回收站](../../../apps/service/src/workflow/task-trash.ts)、[工程删除与恢复](../../../apps/service/src/engine/runtime.ts)、[任务导出](../../../apps/service/src/engine/task-export.ts)和[任务路由](../../../apps/service/src/engine/routes.ts)。

复查入口包括[监控 API](../../../apps/service/tests/monitor-api.test.ts)、[演进记录](../../../apps/service/tests/evolution.test.ts)、[请求日志](../../../apps/service/tests/request-logs.test.ts)、[脱敏外发](../../../apps/service/tests/privacy-outbound.test.ts)、[原工作台回收站](../../../apps/service/test/task-trash.test.ts)和[工程回收站](../../../apps/service/tests/trash-api.test.ts)。

[← 上一章](07-tools.md) · [回到架构总览](README.md) · [按业务问题查开发手册](../README.md)
