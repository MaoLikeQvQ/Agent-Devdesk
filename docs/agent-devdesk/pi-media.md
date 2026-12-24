# 图片生成、参考图编辑与 GIF

在未分组、普通目录和 Git 工程的主会话直接描述目标，例如「把刚才两张截图按顺序做成 GIF，每张停留一秒」。Agent 根据需求选择工具。输入区的「图片与 GIF」用于确认请求、查看结果、管理素材和设置模型。图片模型独立于聊天模型。只用现有素材合成 GIF 时无需配置图片模型。

## 选择图片模型

在「工作区设置 → 联网与图片模型」或会话面板的「图片模型」中添加型号。从随 Pi 发布的图片目录选择预设，或手动填写受信的接口协议、模型 ID 和 API 基础地址。目录表示 SDK 支持的候选，账号实际可用范围由供应商决定。保存设置不会向供应商发起请求。

- **Agent 选择**　主会话的 `media_catalog` 只列出已启用的型号、编辑能力、尺寸选项和当前会话的静态素材。用户没有指定时，Agent 可以据此选择 `modelRef`。多个候选时，服务拒绝含糊的选择。
- **用户指定**　在「图片与 GIF → 图片模型」的「本会话图片模型」中选择型号。服务在 Agent 发起请求时强制执行该选择。恢复「让 Agent 选择」后，其他会话的偏好保持原样。
- **选择协议**　请使用带版本的接口基础路径，例如 `https://images.example/v1`。协议与实际请求路径见下表。只在明确选择兼容接口时启用旧网关适配。所有路径均拒绝重定向，禁用自动重试，也不会在失败时切换供应商。

| 配置 | 实际请求 | 参考图 |
| --- | --- | --- |
| Pi · OpenRouter Images | `POST /images` | 内嵌 `input_references` |
| Pi · OpenRouter Chat | `POST /chat/completions` | 唯一用户消息中的 `image_url` 数据 |
| Pi · Image | `POST /image` | `context.input` 中的图片块 |
| OpenAI Images 兼容接口 | `POST /images/generations` 或 `POST /images/edits` | 编辑时使用 multipart 图片文件 |

前三项由 [Pi ModelRuntime](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md) 的 `generateImages` 调用，支持向模型传递比例与分辨率。兼容接口按 [OpenAI Images](https://platform.openai.com/docs/api-reference/images) 处理，要求返回单张内嵌的 `b64_json`，不跟随结果中的远程图片链接。启用「支持参考图」前，请确认供应商允许该型号编辑。编辑采用自然语言描述加一张参考图，服务会保留原图。

## 确认、收费和保存

1. 在主会话说明生成图片、编辑图片或制作 GIF 的目标。Agent 对应的工具是 `generate_image`、`edit_image` 和 `generate_gif`。项目设置中的「允许主会话调用图片与 GIF 工具」控制 Agent 权限。关闭权限后仍可查看已有记录。
2. 有外部调用时，检查请求中的目标地址、模型、描述、参考图和生成次数。一次确认只允许本次列明的请求，待确认状态在 5 分钟后取消。图片服务与网页检索独立，关闭网页检索不影响用户明确确认的模型调用。
3. 单次外部请求最长等待 120 秒。运行中的作业最长 10 分钟，支持停止。取消不会撤回已经送达供应商的请求，实际扣费以供应商为准。费用只展示可确认的回报值，不将未知金额折算为免费。外部用量按实际请求记录，纯本机 GIF 单独记为本机处理。
4. 在「本会话记录」预览、下载或删除成品。如需继续编辑，在会话中说明要修改的图片和要求。记录保留在应用数据目录，重启后按项目与会话恢复。未完成的请求不会在重启后继续扣费。不会自动写入项目仓库，也不把本机文件路径交给 Agent。

## GIF 与素材

- 可以选用当前聊天已发送的图片、以前的生成结果或通过面板添加的静态 PNG、JPEG、WebP。上传与标准化后的图片各自最多 12 MiB，最多 16,777,216 像素。作为参考图发送前重新编码成 PNG，去掉元数据。图片本身可能包含个人信息，请人工检查。
- 在聊天中说明素材顺序、每帧时长和播放次数。0 表示无限循环。允许 2–30 帧，每帧 20–60,000 毫秒，步长 10 毫秒。最多 8 帧可用模型生成，也可以和本机帧混合。仅生成帧的描述会发往图片服务。模型逐帧处理，跨帧形象一致性取决于素材和模型。
- 本机用 [sharp](https://sharp.pixelplumbing.com/api-output/#gif) 统一到首帧画布，最长边不超过 1,024 像素，合计不超过 2,400 万像素。输出重新解码核对帧数、时长、循环和像素变化。静止的单一画面不会被标记为成功的动画。

## 数据与边界

媒体设置、授权密钥、描述、报告和二进制素材存储在应用数据根目录下的 `engine/media/media.sqlite`。数据库权限为 `0600`，没有额外加密，请勿随项目共享。公开设置只返回是否已有密钥。更换接口或协议需要重新填写密钥。禁用、删除或修改使用中的图片连接会取消关联请求。

服务校验本机窗口来源、主会话身份、工程实例及附件归属。聊天附件仅接受本会话已发送的原始记录，编辑前重新校验素材。外发描述检查常见凭证和已知密钥，不发送聊天历史或其他图片。图片不做自动隐私识别。服务退出、工程停止、会话归档和 Agent 中止都可取消相关活动请求。移除或交接普通项目之前，请先结束其待处理的媒体作业。

## 代码与依赖

[共享契约](../../packages/contracts/src/media.ts) · [会话验证](../../apps/service/src/media/access.ts) · [服务](../../apps/service/src/media/index.ts) · [工具](../../apps/service/src/media/tools.ts) · [图片协议](../../apps/service/src/media/images.ts) · [GIF 编码](../../apps/service/src/media/raster.ts) · [工作台](../../apps/web/src/features/media/index.tsx)

| 组件 | 本次版本和许可 | 接入方式 |
| --- | --- | --- |
| [Pi AI 与 Coding Agent](https://github.com/earendil-works/pi) | 1.11.0，MIT | 使用发布包的图片目录、运行时和图片协议，未改第三方源码 |
| [sharp 与 Apple Silicon 原生绑定](https://github.com/lovell/sharp/tree/v0.34.5) | 0.34.5，Apache-2.0 | 服务直接依赖 sharp，侧车保留平台原生模块，未改第三方源码 |
| [sharp-libvips](https://github.com/lovell/sharp-libvips) | macOS arm64 包 1.2.4，libvips 8.17.3，LGPL-3.0-or-later | 由 sharp 引入的动态库，其他依赖声明见随包 README 和版本清单，未改第三方源码 |

## 复验

从仓库根目录执行专项测试。浏览器脚本另需端口 1420 空闲，优先使用本机 Chrome，也可使用项目 Playwright 已安装的 Chromium。脚本启动真实工作台和本机服务，通过回环地址模拟聊天与图片供应商。输出目录包含截图、实际下载的 GIF 和检查结果。

```sh
pnpm --filter @agent-devdesk/service exec tsx --test test/pi-media.test.ts
pnpm --filter @agent-devdesk/service exec tsx test/pi-media-browser.ts
```

[服务专项测试](../../apps/service/test/pi-media.test.ts)覆盖选择模型、授权变化、取消、三类 Pi 图片协议、显式兼容协议、GIF 解码和三类主会话路由。[浏览器回归](../../apps/service/test/pi-media-browser.ts)从未分组会话走通模型设置、Agent 选型、确认前零外发、参考图编辑、本机 GIF、下载、取消、深色窄窗口和焦点恢复。在 Chrome 中验证了下载的 GIF 含两个不同画面，显示时长分别为 180 和 230 毫秒。模拟聊天模型按预设顺序调用工具，未测真实模型的意图识别率。回环服务的费用值是测试数据。该检查不验证真实供应商的权限、价格、出图质量或桌面原生下载行为。

此前的本机编码测试使用 30 张 640 × 360 的夜景 PNG，每帧 90 毫秒。实际解码得到 30 个不同画面，时长合计 2.7 秒，无限循环。界面下载与直接从服务导出的内容一致。服务重启后仍能读取同一文件，不同会话不能读取。提交 31 帧时服务返回了参数错误。
