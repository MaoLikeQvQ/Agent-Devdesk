# 01 从打开窗口到进入项目

[总览](README.md) · [下一章 · 会话与调查](02-sessions.md)

把启动拆成三次就绪判断。**窗口出现**说明前端可以加载，**首页出现**需要工作台快照，**工程可操作**还需要目标工程的运行实例。三者可以分别失败。

## 1.1 桌面版和浏览器版在哪里会合

```mermaid
flowchart TD
    Launch{"启动方式"} -->|桌面| Tauri["Tauri 单实例检查"]
    Tauri -->|已有实例| Focus["唤起原窗口"]
    Tauri -->|首次启动| Shell["创建窗口和服务管理器"]
    Shell --> View["WebView 加载工作台"]
    Shell --> Child["启动受管 Node 子进程"]
    Child --> Port["本机动态端口与临时访问令牌"]
    Port --> Ready["服务就绪后返回实际端口"]
    Ready --> Link["桌面桥接取得连接"]
    View --> Link
    Launch -->|浏览器开发| Dev["pnpm dev"]
    Dev --> Vite["Vite 加载工作台并代理 API"]
    Dev --> Node["本机独立开发服务"]
    Vite --> Node
    Link --> Snapshot["请求工作台首份快照"]
    Node -->|响应代理请求| Response["返回快照"]
    Snapshot --> Response
```

桌面开发读取本地服务构建产物，发行包携带 Node 和服务资源。浏览器开发默认由 `127.0.0.1:1420` 将 `/api` 转给 `127.0.0.1:4311`，桌面端不能据此假设端口固定。选目录、接收原生拖放和读取获准的拖放文件也经桌面桥接。

入口见 [Tauri 主程序](../../../apps/desktop/src-tauri/src/main.rs)、[服务管理器](../../../apps/desktop/src-tauri/src/service.rs)、[打包脚本](../../../scripts/pack-sidecar.mjs)、[Vite 配置](../../../apps/web/vite.config.ts)和 [Web 入口](../../../apps/web/src/main.tsx)。

## 1.2 服务怎样准备数据

```mermaid
flowchart TD
    Boot["server.ts 解析数据目录"] --> Lock{"能取得 service.pid 独占锁吗"}
    Lock -->|否| Fail["启动失败，向宿主报告原因"]
    Lock -->|是| DB[("打开工作台 data.sqlite")]
    DB --> Recover["恢复中断状态，核对已有交付"]
    Recover --> Workflow["创建 Workflow 与 Fastify"]
    Workflow --> Routes["注册工作台、工程和共享能力路由"]
    Routes --> Listen["监听本机地址"]
    Listen --> Ready["输出就绪消息"]
    Listen -.后台导入.-> Usage["历史模型用量"]
    Workflow -.预热.-> Skills["外部技能目录"]
```

服务先核对残留进程再尝试取得锁。Git 检查按需触发，普通文件夹的讨论不依赖 Git 启动成功。工作台路由检查 Host、来源和受管服务令牌，业务处理再检查输入、项目身份和操作权限。

代码见 [服务入口](../../../apps/service/src/server.ts)、[HTTP 入口](../../../apps/service/src/http/api.ts)和[工程接线](../../../apps/service/src/http/engine.ts)。

## 1.3 首页如何选择下一屏

```mermaid
flowchart TD
    Start["React Workbench"] --> Host{"桌面环境吗"}
    Host -->|是| IPC{"取得连接吗"}
    IPC -->|失败或超时| Reopen["提示重新打开窗口"]
    IPC -->|是| Get["GET /api/snapshot"]
    Host -->|否| Get
    Get --> Valid{"项目、会话和任务列表有效吗"}
    Valid -->|否或超时| Retry["显示错误，用户刷新后重建连接"]
    Retry --> Start
    Valid -->|是| Home["首页汇总项目、最近会话和任务"]
    Home --> Events["订阅工作台事件并定期刷新"]
    Home --> Pick{"用户进入哪里"}
    Pick -->|首页新建会话| Free["未分组会话"]
    Pick -->|项目菜单打开项目或项目行新建会话| Running{"该目录有运行中的工程吗"}
    Running -->|否| Session["工作台项目会话"]
    Running -->|是| Runtime["复用现有工程实例"]
    Pick -->|选择最近会话| Source{"会话来源"}
    Source -->|工作台| Existing["按原会话 ID 打开"]
    Source -->|工程| Bridge["启动或复用对应工程实例"]
    Bridge --> Target["有指定会话时核对原会话 ID"]
    Pick -->|项目控制面板打开工程| Bridge
    Pick -->|全局管理| Settings["设置、技能、记忆与请求日志"]
```

首屏连接和读取快照分别有 25 秒和 15 秒的前端等待上限。已有快照后切换到常规刷新策略。首页会合并两边的最近会话摘要，已停止的工程也能提供历史摘要。进入具体会话还要核对来源 ID 和当前状态。

代码见 [启动等待逻辑](../../../apps/web/src/shared/api/startup-connection.ts)、[请求客户端](../../../apps/web/src/shared/api/client.ts)和[页面分流](../../../apps/web/src/features/workbench/workbench.tsx)。

## 1.4 如何打开目录并避免两套调度器争写

```mermaid
flowchart TD
    Work["从项目控制面板启动或打开工程"] --> Bridge["POST /api/projects/:id/engine"]
    History["定位指定的工程历史会话"] --> Bridge
    Bridge --> Lookup{"真实目录已有工程登记吗"}
    Lookup -->|是| Start["请求启动或复用实例"]
    Lookup -->|否| Git{"目录绑定有效且有 Git 标记吗"}
    Git -->|普通目录| Folder["普通打开转入原会话"]
    Git -->|路径异常| Error["报告绑定问题"]
    Git -->|有| Register["核对仓库根目录和公共 Git 目录"]
    Direct["工程 API 直接登记"] --> Register
    Register --> Registry[("保存工程登记 ID")]
    Registry -->|启动| Start
    Start --> Live{"已有运行实例吗"}
    Live -->|有| Reuse["复查绑定并复用实例"]
    Live -->|无| Idle{"原工作台已空闲吗"}
    Idle -->|否| Busy["返回占用原因，保留原活动"]
    Idle -->|是| Open["打开项目库，标记中断并分配新 runtimeId"]
    Reuse --> Page["读取工程快照并进入目标视图"]
    Open --> Page
```

- 在项目控制面板点「打开」时，普通目录返回 `PROJECT_FOLDER_ONLY`，工作台转入该目录的会话。指定的工程历史会话无法打开时要保留原身份，不能改投其他会话。
- 原会话、排队消息、任务、咨询、预览、终端或媒体作业可能占用目录。工程接管后，原入口受保护的写请求会被拦截。只读浏览项目文件可以单独执行。
- 项目菜单的「打开项目」和项目行的「新建会话」只查运行状态，不调用启动接口。请求新会话时会检查空会话是否已有草稿、未决问题或其他活动。

定位 [工程登记](../../../apps/service/src/engine/project-registry.ts)、[实例管理](../../../apps/service/src/engine/project-runtime.ts)、[工程客户端](../../../apps/web/src/engine/index.ts)和[运行时手册](../modules/runtime/projects.md)。

## 1.5 工作台怎样组织页面

首页、会话和工程内容共用同一套工作台和项目侧栏。切换项目时，客户端根据来源选择会话接口。重新打开上次的分栏布局时，客户端仍要确认原 Main 会话有效。

```mermaid
flowchart TD
    Workbench["工作台根组件"] --> Sidebar["共用项目侧栏与最近会话"]
    Sidebar --> Destination{"内容来源"}
    Destination -->|工作台快照| Home["首页、工作台会话与任务"]
    Destination -->|工程实例| Project["按运行实例读取工程快照"]
    Project --> Page{"导航目标"}
    Page -->|会话或工作页| Layout["恢复该工程的布局偏好"]
    Layout --> Dual{"启用分栏且有足够宽度和会话吗"}
    Dual -->|是| Pair["会话与看板、演进图或文件并排"]
    Dual -->|否| One["显示当前选择的页面"]
    Page -->|任务或通知| Detail["定位原消息、任务或交付版本"]
    Page -->|工程操作| Settings["会话列表、消息中心、运行设置和项目控制面板"]
    Sidebar --> Global["工作区设置、技能、知识库与请求日志"]
```

工程标签和布局写入浏览器会话存储。明确打开的任务详情只作为当次导航目标。刷新时优先核对有效 Main 和工作页，避免把一次查看任务当作默认会话。页面查询缓存按实例区分，事件到达后按需更新，具体见[会话与事件流](02-sessions.md)。

定位[工作台状态](../../../apps/web/src/features/workbench/workbench-state.ts)、[项目侧栏](../../../apps/web/src/features/workbench/project-sidebar.tsx)、[共用标题栏](../../../apps/web/src/features/workbench/workspace-header.tsx)、[工程内容区](../../../apps/web/src/features/workbench/project-content.tsx)、[导航与恢复](../../../apps/web/src/features/runtime/views/navigation.ts)和[布局测试](../../../apps/web/test/runtime-navigation.test.ts)。

## 1.6 离开、停止、退出分别做什么

```mermaid
flowchart TD
    Action{"用户操作"} -->|切回首页或其他项目| Leave["取消当前视图订阅，工程继续运行"]
    Action -->|项目控制面板停止工程| Confirm{"有活动且未确认吗"}
    Confirm -->|有| Wait["提示确认，保留实例"]
    Confirm -->|无或已确认| Stop["进入 stopping，取消请求并等待释放"]
    Stop --> Close["标记中断、关闭工程库"]
    Close --> Stopped["实例已停止"]
    Stopped -->|重开| New["保留工程 ID，生成新实例 ID"]
    Stopped -->|移除登记| Remove["保留工程历史"]
    Action -->|退出桌面应用| Exit["宿主停止受管服务"]
    Exit --> Shutdown["正常关闭时结束工作流、服务与数据库，释放锁"]
```

停止出错时先核对实例状态和诊断，仍持有运行实例时不能直接再建一个。重开后先核对已有工作树和中断记录，再决定是否继续执行。

复查入口包括[首屏超时](../../../apps/web/test/startup-connection.test.ts)、[工程桥接](../../../apps/service/test/project-engine.test.ts)、[多工程生命周期](../../../apps/service/tests/multi-project-runtime.test.ts)和[启动验收说明](../startup-acceptance.md)。

[总览](README.md) · [下一章 · 会话与调查 →](02-sessions.md)
