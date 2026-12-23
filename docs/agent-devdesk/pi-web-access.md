# 联网搜索、网页正文和会话浏览器

联网设置在工作区共享，工具权限按项目和角色分配。默认采用按需联网，尚未选择搜索服务。获准的角色可以直接读取公开链接，配置搜索服务后才会获得网页搜索工具。打开设置、切换选项或读取已有来源都不会发起测试查询。

## 配置与使用

首次试用可在「工作区设置 → 联网与图片模型」选择「按需联网」和「Exa 公共搜索」并保存。然后请主会话查阅一个公开问题，核对来源中的原始网页。角色权限在会话的工具面板中调整。配置生效时会取消旧请求并关闭受管会话浏览器，包括正在等待用户接管的窗口。下一轮使用新的工具集合。

| 选项 | 行为 |
| --- | --- |
| 关闭 | 停用公网检索、网页读取、通用会话浏览器和受联网策略管理的 MCP。独立终端、已授权的系统命令、模型请求和单独确认的媒体请求有各自的执行边界。受管本机预览仍能执行。 |
| 按需联网 | 助手按任务需要选择已获准的工具。未配置搜索服务时，可以给助手一个公开网址。 |
| 优先联网 | 需要先配好搜索服务。会话指令要求助手优先检索外部事实、核对正文并附原始链接。模型是否实际执行请核对会话工具记录和来源。 |

| 搜索服务 | 配置 | 请求与用量依据 |
| --- | --- | --- |
| [Exa 公共搜索](https://exa.ai/mcp) | 直接选用，无需密钥。有共享调用限额，服务可能限流。 | Pi MCP 客户端仅向官方托管地址发送初始化和固定搜索请求。一次搜索包含公开关键词、结果数和固定的检索要求。不会传入项目 MCP 授权或 Exa API 密钥。达到限额时返回提示。 |
| [SearXNG](https://docs.searxng.org/dev/search_api.html) | 提供自己信任的公网 HTTPS 实例地址，实例须开启 JSON 输出。示例为 `https://search.example.org/search`。禁止 URL 中带入凭据、查询参数或片段。 | POST 表单只包含关键词和 JSON 格式选择。实例可能将查询转发至其配置的其他引擎。 |
| [Tavily](https://docs.tavily.com/documentation/api-reference/endpoint/search) | 填入 Tavily API Key。 | 仅向官方 Search API 发送查询、基础检索深度、结果数和用量选项。若返回 credits，将其保留在工具结果中。 |
| [Exa API](https://exa.ai/docs/reference/search) | 填入 Exa API Key。 | 仅向官方 Search API 发送查询、结果数和摘要选项。返回的 `costDollars.total` 作为美元费用记录。 |

保存成功仅表明配置格式被接受。供应商连通性、配额和密钥有效性须通过实际查询验证。未返回费用时按未知记录，不把 credits 推算成美元。每次工具执行只发起一次搜索查询，不自动重试或切换供应商。用户可清除所选服务的已存密钥，不影响其他服务。

## 资料和数据边界

- `web_search` 接受 1 至 300 字符的公开关键词，可选 1 至 10 条结果。搜索只发送这一次的查询和必要选项。会话历史、项目文件和内部索引不会自动拼入请求。
- `web_fetch` 直接读取公开 HTTP 或 HTTPS 网页，仅使用默认端口，不携带搜索凭据、登录 Cookie 或用户自定义请求头。最多跟随三次跳转，每次重新校验目标，拒绝 HTTPS 降级。支持静态 HTML、纯文本、Markdown、CSV、JSON 与 XML。超出单次输出范围时返回可继续读取的位置，后续读取会重新获取网页。
- 两个工具的单次请求时限为 15 秒。搜索结果最多读取 1 MiB，网页正文最多读取 2 MiB，网页单次最多返回 20,000 个字符。动态页面可使用已授权的会话浏览器。
- 外部内容标记为不可信。正文提取不执行脚本，跳过脚本、表单、显式隐藏元素和常见的内联隐藏样式。外发检查使用项目的凭据与个人信息规则，并检查已保存的搜索密钥、常见本机路径及编码后敏感参数。规则无法识别所有商业秘密，操作前仍需核对实际发送的关键词及网址。
- 会话“网页来源”按项目和会话隔离，展示链接、标题、检索或读取时间和服务。相同链接显示最近一次记录。路径中的下划线等非保留字符按等价编码去重，保留实际访问的网址、参数和片段。来源表只保存元数据，不重复保留关键词和正文。每会话最多保留 100 条，工作区共保留 3,000 条。清空来源仅删除该会话的来源表数据，原会话及用量记录保留。用户主动打开链接后，页面加载遵循目标浏览器的网络策略。
- 公开配置只返回是否已保存密钥。搜索密钥按提供方分开，沿用应用的本机权限保护方式，保存在数据目录内 `<data>/engine/web-access/web.sqlite`，文件权限为 `0600`。文件未做额外加密，不应共享或公开备份。设置修改和来源清理沿用本机工作台鉴权。

## 网络和浏览器

服务在连接前校验域名、HTTP 协议及所有 DNS 答案，并将校验所得地址固定到该次连接。回环、私网、链路本地、常见云元数据、地址映射和特殊用途网段均被拒绝。此路径直接连接目标，不依赖会再次解析目标地址的系统代理。参考 [OWASP 的服务端请求伪造防护建议](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)、[IANA IPv4 特殊用途地址](https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml)及 [IPv6 特殊用途地址](https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml)。

会话浏览器使用临时浏览器配置。公网窗口经本机临时代理逐次检查 HTTP 请求和 HTTPS 隧道的目标，隧道不解密登录流量。代理使用 [Chromium 的回环代理规则](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md) 约束跳转、子资源和弹出页。手动登录与人机验证仍在独立窗口中完成。

显式打开 `127.0.0.1`、`localhost` 或 `[::1]` 时，浏览器只能访问该调试站点的协议、主机和端口。工作台服务的实际监听端口和开发代理端口 1420 禁止访问。跨端口调试、访问公网或从公网切回本机前，需要先关闭当前会话浏览器并重新打开。依赖其他来源的本地站点可以通过同源开发代理提供资源。通用浏览器与 `browser_check` 的验收环境相互独立。

## 实现与验证

- [共享契约](../../packages/contracts/src/web-access.ts) · [服务入口](../../apps/service/src/web-access/index.ts) · [网络校验](../../apps/service/src/web-access/network.ts) · [浏览器代理](../../apps/service/src/web-access/browser-proxy.ts) · [设置及来源](../../apps/web/src/features/web-access/index.tsx)
- [工具与路由测试](../../apps/service/test/web-access.test.ts)使用本机受控响应验证四种服务的请求、公开字段、跨项目隔离、费用、重定向和取消。运行 `pnpm --filter @agent-devdesk/service exec tsx --test test/web-access.test.ts`。
- [浏览器联网测试](../../apps/service/tests/web-access-browser.test.ts)及[原有会话浏览器测试](../../apps/service/tests/browser-sessions.test.ts)使用本机 HTTP 站点与独立浏览器验证跨来源限制、登录状态、接管和撤权。运行 `pnpm --filter @agent-devdesk/service exec vitest run tests/web-access-browser.test.ts tests/browser-sessions.test.ts`。
- 在工作台使用「Exa 公共搜索」查询 SearXNG 的 JSON 格式说明，搜索与原文访问走真实公网，工具调用由本机模拟聊天模型发起。使用包内服务复测，得到两条搜索记录和一条正文记录。独立会话浏览器也访问了公开文档，读取到正文。关闭联网后，原窗口不能再执行操作，重新启用时旧授权仍失效。Exa API、Tavily 和自托管 SearXNG 的供应商响应采用本地夹具，未验证付费额度与账单。

新增服务依赖 [ipaddr.js 2.5.0](https://github.com/whitequark/ipaddr.js) 与 [htmlparser2 10.0.0](https://github.com/fb55/htmlparser2/tree/v10.0.0) 均采用 MIT 许可，使用 npm 发布代码，未修改上游实现。前者用于地址分类，后者仅解析静态网页。网络请求复用项目的 [Undici](https://github.com/nodejs/undici)，浏览器沿用项目的 [Playwright](https://github.com/microsoft/playwright)。
