# 交互式终端与 Pi TUI

在普通项目或 Git 工程的主会话输入区点击「终端」，选择起始目录和终端类型，再点击「启动终端」或「启动 Pi TUI」。仅打开选择窗口不会创建进程。未分组会话没有可绑定的目录。

## 使用

- **本机 Shell** 在 macOS 使用交互式 zsh，跳过个人初始化脚本。可输入命令，使用方向键、Tab 补全和 Ctrl+C。起始目录可选项目根目录和有有效记录的任务工作树。
- **Pi TUI** 运行应用内 Pi CLI，使用独立于工作台的项目登录目录。按需用 `/login` 登录，关闭标签后不保存 Pi 会话。启动时关闭项目配置加载、模型工具、扩展、MCP、上下文文件和自动联网。手动登录、发送模型请求或运行命令仍可访问网络，相关费用由对应服务收取。
- **标签页与收起** 用「新建终端」创建并行标签，点击标题切换。在窗口中收起终端可以继续当前会话，离开该会话会关闭其标签。点击「结束终端」并确认可以终止该标签的 Shell 和仍在其下运行的命令。已退出的进程可查看退出码和最后输出。
- **引用输出** 选中需要的终端文字，点击「选区加入草稿」。工作台将内容包在代码块中追加到当前主会话，保留原有草稿、文件引用和附件。检查敏感内容后再主动发送。

## 权限与生命周期

用户终端继承本机用户的命令权限。起始目录仅决定启动位置，后续命令可以切换目录、修改文件和访问网络。请留意任务中的并行操作。工作台的 Agent 无法通过工具列表打开、读取或控制终端。终端执行独立于托管的 Agent 命令轨迹、验收记录和项目联网设置。

所有请求复用工作台认证。服务复核回环连接、受信来源、有效主会话、已登记项目和当前 Git 运行实例。客户端仅传目标 ID 与目标版本，工作目录由服务端解析。任务工作树另核对真实路径、工作树注册、Git 公共目录和当前分支。运行期间重新检查会话、项目、目标版本和目录身份，过期后拒绝继续操作。普通项目有活动终端时阻止移除登记或交接到工程运行时，工程实例确认停止时回收其终端。

每个本地服务允许最多 8 个终端。活动终端使用可取消的长轮询，后台标签短轮询。未被界面确认的输出达到 256 Ki 个 UTF-16 代码单元时暂停读取，消费后继续。终端缓冲区仅保存在内存。服务端在窗口失联超过 90 秒后由定期检查回收连接。主动脱离进程树的守护进程应由用户单独管理。终端输出的超链接与剪贴板控制序列默认禁用。

## 验证

2026-12-22 在 Apple Silicon macOS 的独立开发工作树上，服务和 Web 终端专项测试合计 11 项通过，服务与 Web 类型检查通过。测试使用临时目录、独立 Git 工作树和真实操作系统 PTY，不调用付费模型。可以从仓库根目录复验。

```sh
pnpm --filter @agent-devdesk/service exec tsx --test test/terminal.test.ts ../web/test/terminal.test.ts
```

| 层次 | 已核对的操作 | 边界 |
| --- | --- | --- |
| 本地 API 与真实 PTY | 本机来源和认证、两套项目的工作树归属和分支校验、跨会话拒绝、ANSI、缩放、Ctrl+C、关闭、Git 运行时停止、前台子进程回收、Pi TUI 显式启动、清理未发出首个请求的连接并完成已接受的请求 | 终端的初始目录使用临时样例，未操作实际用户仓库 |
| 浏览器工作台 | Chrome 和 WebKit 在开发工作台普通目录和 Git 工程中选择并启动终端。实测双标签切换、收起恢复、Ctrl+C、关闭标签、选区回填后草稿与焦点保留、浅深色和 500 像素窄窗口，独立 Pi TUI 接收 Escape | 使用临时数据与空白登录目录。未逐项操作 Tauri 原生 WebView，也未使用真实账号或付费推理 |
| 应用内服务 | 从桌面包启动 Node、真实 Shell 和 Pi CLI。使用本机模拟模型核对 TUI 输入、独立凭据、回复与中断读取后的关闭，复核服务锁已清理 | 仅在临时项目配置模拟模型。未测试真实供应商的 `/login` |
| 输出与草稿单元测试 | 反压、Unicode 分段、代码围栏、原有文件引用 | 独立于真实模型和外部服务 |

[安装包验证脚本](../../apps/service/test/pi-packaged.ts)从包内加载 `pty.node`、可执行的 `spawn-helper` 和 Pi CLI。离线 Pi 在系统缺少 `fd`、`ripgrep` 等可选命令时会显示跳过下载的提示。

## 实现与第三方依赖

[路由](../../apps/service/src/terminal/routes.ts) · [目录校验](../../apps/service/src/terminal/workspaces.ts) · [进程](../../apps/service/src/terminal/backend.ts) · [流控](../../apps/service/src/terminal/session.ts) · [共享契约](../../packages/contracts/src/terminal.ts) · [界面](../../apps/web/src/features/terminal/index.tsx) · [渲染与输入](../../apps/web/src/features/terminal/client.ts)

| 组件 | 版本与许可 | 本项目接入方式 |
| --- | --- | --- |
| [node-pty](https://github.com/microsoft/node-pty) | 1.1.0，MIT | 原版 PTY 绑定。在 macOS 开发环境，若预编译辅助程序缺失执行权限，仅给独立临时副本设置执行位，退出清理，不修改共享依赖 |
| [@xterm/xterm](https://github.com/xtermjs/xterm.js) | 6.0.0，MIT | 按需加载原版渲染器，应用主题、快捷键和输出选区在宿主层接入 |
| [@xterm/addon-fit](https://github.com/xtermjs/xterm.js/tree/master/addons/addon-fit) | 0.11.0，MIT | 原版插件，根据可见区域计算字符行列并同步到 PTY |
| [@earendil-works/pi-coding-agent](https://github.com/earendil-works/pi/tree/main/packages/coding-agent) | 1.11.0，MIT | 读取已安装包声明的命令入口，以显式参数启动独立客户端 |

[终端前端许可全文](../../apps/web/src/features/terminal/NOTICE-Terminal.md)
