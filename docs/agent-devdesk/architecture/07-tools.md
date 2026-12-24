# 07 工具在哪里运行，结果交给谁

[总览](README.md) · [上一章](06-resources.md) · [下一章](08-data.md)

判断一次工具调用的影响，先找发起者、工作目录和接收结果的人。例如同样是“启动项目”，用户在终端运行、Main 启动项目、TaskLead 开启候选预览，三者能操作的代码和留下的证据都不同。

## 7.1 谁发起操作

```mermaid
flowchart TD
    Entry{"发起者"} -->|用户| UI["工作台直接操作"]
    Entry -->|Agent| Role["按会话角色和工具授权组装"]
    UI --> Terminal["交互终端"]
    UI --> Manual["项目运行面板"]
    Role --> Builtin["业务工具"]
    Role --> Pi["Pi 会话能力"]
    Builtin --> Project["受管编辑、项目启动和任务验收"]
    Pi --> Web["网页、会话浏览器、MCP 与脚本"]
    Pi --> Media["图片与 GIF 作业"]
    Manual -->|项目启动| Project
```

[项目能力服务](../../../apps/service/src/pi/service.ts)维护设置、授权和连接。[会话能力](../../../apps/service/src/pi/session.ts)按角色和版本装配工具。更改相关授权会中断受管调用，后续轮次重新绑定。受管文件写入见[共享开发](03-development.md)，正式验收见[任务交付](04-delivery.md)。

## 7.2 用户终端与 Agent 命令

```mermaid
flowchart TD
    Open["点击会话输入区的终端"] --> Existing{"已有终端标签吗"}
    Existing -->|有| Toggle["收起或恢复底部面板，保留进程"]
    Existing -->|无| Root["向服务查询项目根目录和版本，默认本机 Shell"]
    Root --> Auth{"会话、实例、目录和目标版本有效吗"}
    New["点击面板中的加号"] --> Root
    Auth -->|否| Deny["拒绝启动或继续控制"]
    Auth -->|是| Shell["在项目根目录启动独立的本机 Shell"]
    Shell --> PTY["伪终端收发输入与输出"]
    PTY --> Buffer["界面读取并确认输出，服务保留内存缓冲"]
    Buffer -->|选区加入草稿| Draft["用户核对后决定是否发送"]
    Buffer -->|悬停并删除标签| Close["结束对应终端及其命令"]
    Buffer -->|离开会话| Release["回收本会话的全部终端"]
```

用户终端按本机用户权限运行，起始目录可以改变。Agent 没有读取、操作这台终端的工具。收起面板保留当前终端。手动测试输出要由用户选择后才进入草稿，任务验收另有受管检查。

Agent 调用 `session_check` 时，[命令策略](../../../apps/service/src/workspace/session-policy.ts)先匹配允许的检查。在请求批准和智能模式下，`git status --short`、`git status --short --branch`、`git diff --check` 都通过固定参数执行。请求批准模式还需用户逐次同意。焦点在终端内时，按 Ctrl+C 只会中断当前标签的前台命令。

入口见[底部面板](../../../apps/web/src/features/terminal/index.tsx)、[终端路由](../../../apps/service/src/terminal/routes.ts)、[目录解析](../../../apps/service/src/terminal/workspaces.ts)、[会话缓冲](../../../apps/service/src/terminal/session.ts)和[操作说明](../pi-terminal.md)。

## 7.3 项目启动、交互原型与交付预览

```mermaid
flowchart TD
    View{"想看哪个版本"}
    View -->|当前目录| Project["运行项目"]
    Project --> Caller{"谁启动"}
    Caller -->|用户| Panel["运行面板指定命令"]
    Caller -->|Main| Auth{"有匹配授权或当轮完全访问吗"}
    Auth -->|否| Request["提示用户核对并授权命令"]
    Auth -->|是| Run["在登记的项目根目录启动或复用进程"]
    Panel --> Run
    Run --> URL["显示运行状态和访问地址"]
    View -->|讨论中的设计| Prototype["生成原型版本并试用"]
    Prototype --> Choice["将选定版本作为讨论或提案依据"]
    View -->|任务交付| Stage["按任务、阶段与提交准备验证目录"]
    Stage --> Instance["启动受管预览并记录实例"]
    Instance --> Web["执行浏览器动作、断言和截图"]
    Web --> Evidence["按交付版本和实例核对证据"]
```

- **项目运行**可能读到未提交内容。撤销授权、关闭面板和停止进程有不同效果。当轮的完全访问不会把命令永久授权给其他会话。
- **交互原型**在原工作台由[结构化原型](../../../apps/service/src/previews/prototypes.ts)保存版本。Git 工程按[原型文件](../../../apps/service/src/engine/prototype-files.ts)提供[受限预览](../../../apps/service/src/engine/prototype-preview.ts)。改动原型时要核对提案引用的版本。
- **任务预览**在 Git 工程中更换预览实例后要重新取证。原工作台另有[已验收成果预览](../../../apps/service/src/previews/routes.ts)，启动前核对候选提交、修订和验收批次。

定位 [Main 启动授权](../../../apps/service/src/previews/tools.ts)、[项目进程](../../../apps/service/src/previews/runtime.ts)、[工程任务预览](../../../apps/service/src/engine/preview.ts)和[网页验收手册](../modules/tasks/previews.md)。

## 7.4 搜索、网页正文与交互浏览器

```mermaid
flowchart TD
    Need["Agent 需要外部资料"] --> Permit{"允许联网且角色有权限吗"}
    Permit -->|否| Block["对应工具不可用"]
    Permit -->|是| Method{"需要什么资料"}
    Method -->|搜索线索| Provider{"已配置搜索服务吗"}
    Provider -->|否| Missing["搜索不可用，可另给公开地址"]
    Provider -->|是| Query["web_search 发送本次公开查询"]
    Method -->|已有链接| Fetch["web_fetch 校验目标与跳转，提取静态正文"]
    Query --> Source["返回来源、时间与可用的用量信息"]
    Fetch --> Source
    Method -->|动态页面| Tab["会话浏览器打开独立标签"]
    Tab --> Human{"要由用户接管吗"}
    Human -->|需要| Hand["暂停操作，等待用户完成"]
    Hand --> Resume["核对接管 ID 并重新观察页面"]
    Human -->|无需| Observe["读取页面或执行动作"]
    Resume --> Observe
```

会话浏览器的观察结果用于当前讨论。正式网页证据还要经过上一节的交付验证。关闭联网会影响网页工具、受管会话浏览器和 MCP。模型请求、用户终端、已授权命令与单独确认的图片调用需要分别判断。

代码见[网页工具](../../../apps/service/src/web-access/index.ts)、[网络目标检查](../../../apps/service/src/web-access/network.ts)、[浏览器会话](../../../apps/service/src/browser/sessions.ts)、[网页动作](../../../apps/service/src/browser/page-actions.ts)和[联网说明](../pi-web-access.md)。

## 7.5 扩展工具与 QuickJS 脚本

```mermaid
flowchart TD
    Scope["项目与角色配置"] --> Server["选择 MCP 服务并读取工具清单"]
    Server --> Allowed{"联网、角色与工具选择允许吗"}
    Allowed -->|否| Block["不装配该工具"]
    Allowed -->|是| Exposure{"如何开放"}
    Exposure -->|按需| Search["先通过 tool_search 发现"]
    Exposure -->|直接| Invoke["调用选中的 MCP 工具"]
    Search --> Invoke
    Invoke --> Result["向模型返回受限结果或错误"]
    Scope -->|脚本权限已开启| VM["创建独立 QuickJS 沙箱"]
    VM --> Tools["只挂载本次允许的读取和获准工具"]
    Tools --> Execute["脚本计算或经 SDK 校验后调用工具"]
    Execute --> Result
```

QuickJS 没有直接的 Node、文件系统、网络或 Shell 接口。已授权的网页工具或只读 MCP 工具仍可能向外发请求。脚本有独立的时间、内存和调用次数限制，取消信号会传给子调用。

代码见 [MCP 连接](../../../apps/service/src/pi/mcp.ts)、[工具映射](../../../apps/service/src/pi/mcp-tools.ts)、[沙箱](../../../apps/service/src/pi/code-mode.ts)和 [Pi 能力说明](../pi-capabilities.md)。

## 7.6 图片、参考图编辑与 GIF

```mermaid
flowchart TD
    User["用户在主会话描述需求"] --> Intent{"需要做什么"}
    Intent -->|看图或分析截图| Vision["由支持视觉的对话模型处理附件"]
    Intent -->|生图、改图或制作 GIF| Grant{"主会话已授权图片工具吗"}
    Grant -->|否| Disabled["无法发起新请求，已有记录仍可查看"]
    Grant -->|是| Catalog["Main 调用 media_catalog 查询本会话素材和可用型号"]
    Catalog --> Tool["选择 generate_image、edit_image 或 generate_gif"]
    Tool --> Job["核对会话归属、素材与请求"]
    Job --> Need{"需要外部生成图片吗"}
    Need -->|只用已有帧| Encode["本机编码 GIF"]
    Need -->|需要| Model["按指定偏好或明确型号检查图片能力"]
    Model -->|缺少合适的型号| Config["提示配置或启用图片模型"]
    Model -->|可用| Pending["列出目标、描述、参考图和请求次数"]
    Pending --> Allow{"用户确认且授权仍有效吗"}
    Allow -->|否| Cancel["取消或过期，不启动生成"]
    Allow -->|是| Request["逐次请求并记录实际发送次数"]
    Request -->|生成帧| Encode
    Request -->|单张图片| Save[("按会话保存成品")]
    Encode --> Save
    Save --> View["在本会话记录中预览、下载或删除"]
    View -->|继续编辑| User
```

聊天模型和图片模型分别配置。Agent 选择时要遵守用户为本会话指定的型号。生成记录留在应用数据目录，用户项目目录不会自动增加成品文件。停止作业无法撤回已发出的外部请求。

入口见[Agent 图片工具](../../../apps/service/src/media/tools.ts)、[媒体路由](../../../apps/service/src/media/routes.ts)、[作业生命周期](../../../apps/service/src/media/index.ts)、[素材存储](../../../apps/service/src/media/storage.ts)和[媒体操作说明](../pi-media.md)。

复查入口包括[终端](../../../apps/service/test/terminal.test.ts)、[工程预览](../../../apps/service/tests/preview.test.ts)、[浏览器会话](../../../apps/service/tests/browser-sessions.test.ts)、[网页工具](../../../apps/service/test/web-access.test.ts)、[Pi 权限](../../../apps/service/test/pi-capabilities.test.ts)和[媒体](../../../apps/service/test/pi-media.test.ts)。

[← 上一章](06-resources.md) · [总览](README.md) · [下一章 · 数据、监控与恢复 →](08-data.md)
