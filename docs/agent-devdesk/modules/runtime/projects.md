# 桌面服务、工程实例与数据隔离

[开发文档](../../README.md) · [工作台接入](../../business-engine.md) · [工程规格](../../../../openspec/specs/project-management/spec.md)

定位“打开同一目录却没有上一段历史”时，先确认正在使用哪套 API，其次核对工程 ID、实例 ID 和会话 ID。工作台共用一个项目侧栏，工作台会话与工程会话仍分别存储。路径相同只能说明两边可能操作同一份代码。

## 从启动工程到收到事件

在[项目侧栏](../../../../apps/web/src/features/workbench/project-sidebar.tsx)打开项目或新建会话时，工作台只会复用已运行的工程。需要启动 Git 工程时，在「项目控制面板」选择「启动」或「打开」。选择工程历史会话时，工作台可按需启动该会话所属的工程。

| 层 | 入口和职责 | 故障定位 |
| --- | --- | --- |
| 桌面 | [Tauri 服务管理](../../../../apps/desktop/src-tauri/src/service.rs) 启动 Node 子进程，传入数据目录、临时连接凭据和端口 0。等待就绪消息中的实际端口 | 窗口已显示但无数据时，先查服务是否就绪。开发浏览器还要查 Vite 代理。诊断记录不要附连接凭据 |
| 客户端 | [Web API](../../../../apps/web/src/engine/index.ts) 通过原工作台 `POST /api/projects/:id/engine` 桥接，或直接使用 `/api/v2/projects` 登记、启动 | 原工作台 ID 与新版登记 ID 分开。使用响应中的 ID 构造工程客户端 |
| 工程登记 | [目录核对](../../../../apps/service/src/engine/project-directories.ts) 检查 Git 根目录和公共元数据目录，[登记库](../../../../apps/service/src/engine/project-registry.ts) 检查占用并记录绑定 | 同一 Git 元数据目录不能重复登记。目录被替换或指向任务工作树时，检查真实路径和 Git 身份 |
| 运行时 | [桥接与写入检查](../../../../apps/service/src/http/engine.ts) 确认原工作台已空闲。[实例管理](../../../../apps/service/src/engine/project-runtime.ts) 打开项目库，构造 Runtime 并分配本次 `runtimeId` | `PROJECT_BUSY` 时查原会话、排队消息、任务、咨询和预览。不要通过删除登记解除写入冲突 |
| 快照与订阅 | [工程客户端](../../../../apps/web/src/engine/project.ts) 先取快照，再用 `lastSeq` 订阅增量。[事件读取](../../../../apps/web/src/engine/events.ts) 对持久事件按序号去重 | 工程切换时结束旧订阅。实例重启后重新读取摘要和快照，临时文字流的恢复见[会话模块](sessions.md) |

关闭项目标签页会保留实例。停止有活动执行的工程需要确认。服务切换到 `stopping`，中止请求并等待释放，标记中断、关闭项目库后进入 `stopped`。停止失败时查看诊断，避免重复启动。移除登记要求实例已停，保留项目历史。重开时核对未完成分工和工作树，再决定如何继续。

## 哪些数据可以共享

路径以 [serviceConfig 和 projectConfig](../../../../apps/service/src/engine/config.ts) 定义的工程服务根目录为准。常规数据目录下为 `engine/`，独立测试配置可不同。

| 位置 | 数据及访问边界 |
| --- | --- |
| `projects.sqlite` | 工程标识、根目录、公共 Git 目录及移除状态。`memory_scopes` 预留知识库编号，不会把普通文件夹登记成 Git 工程 |
| `model-settings.sqlite`、`memory.sqlite`、`agent-resources/` | 工程引擎共享的连接设置、全局角色记忆与全局资源。具体角色仍按分配和权限读取 |
| `projects/<工程 ID>/pidone.sqlite` | 本工程会话、事件、任务和检查等运行记录。数据库名沿用上游 |
| 同级 `memory.sqlite`、`knowledge.sqlite` | 项目角色记忆与工程知识分别保存。后者包含原始业务记录、学习队列和索引。删除整个库会丢失知识 |
| 同级 `config.json`、`sessions/`、`attachments/` | 运行配置、SDK 会话和附件。仅恢复公开消息无法保证模型上下文和文件也已恢复 |

原工作台通过 [原项目存储](../../../../apps/service/src/storage/store.ts) 维护自己的会话和任务。[工作台记忆服务](../../../../apps/service/src/http/workspace-memories.ts)按真实项目目录复用工程知识库。工程启动前释放独立连接，运行期间直接使用工程实例。未分组会话有独立编号，不继承项目知识或全局角色记忆。排查越界时，先排除显式配置的全局角色记忆，再查两边是否误用了同一个工程客户端。

## 回归

```sh
pnpm --filter @agent-devdesk/service exec vitest run --maxWorkers=2 \
  tests/project-registry.test.ts tests/multi-project-runtime.test.ts
```

用两个临时 Git 工程各开一个会话，停止 A 后检查 B 的执行、预览和事件仍可用。重启 A 检查工程 ID 保留、实例 ID 改变，旧事件订阅无法写回。桌面启动和退出另外按[仓库开发指引](../../../../AGENTS.md)在独立数据目录验证，服务测试不覆盖发行包。
