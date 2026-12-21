# Git 工程模型调用、上下文与费用

[开发文档](../../README.md) · [会话与回复轨迹](sessions.md) · [模型配置规格](../../../../openspec/specs/model-configuration/spec.md) · [用量规格](../../../../openspec/specs/project-model-usage/spec.md)

本文跟踪 `/api/v2`。工程引擎使用共享的模型连接和角色分配，各工程分别记录调用。原工作台的单会话偏好和工作区累计账目另行维护，工作区连接可通过 `POST /api/v2/models/from-workspace` 显式导入。

## 连接如何生效

[客户端连接设置](../../../../apps/web/src/engine/resources.ts) 在服务级和工程级复用，下面的连接路径以 `/api/v2` 或 `/api/v2/projects/:projectId` 为前缀。会话接口只使用工程级前缀。

| 阶段 | 实现和排查要点 |
| --- | --- |
| 测试 | [模型路由](../../../../apps/service/src/engine/model-routes.ts) 的 `POST /models/test` 使用草稿发起连接测试，不保存。更换地址或协议时需要重新提供密钥 |
| 保存 | [设置存储](../../../../apps/service/src/engine/model-settings.ts) 用 `POST /models` 保存连接，`POST /model-settings` 修改默认连接、角色和上下文策略。写入携带 `expectedRevision`，版本冲突后先重新读取。返回值只标记 `hasApiKey` |
| 选择 | [AgentFactory.resolveModel](../../../../apps/service/src/engine/agents.ts) 优先使用对应角色的连接，其次使用默认连接。未配置全局默认连接时才尝试工程角色配置与 Pi 默认值。检查 `GET /model-settings` 中的 `source` 和 `effective` |
| 切换 | Main 正在处理输入时沿用已取得的模型和资源。空闲后重新解析配置，连接、窗口或压缩策略变化可触发执行实例重建。排查时对照当次执行记录，设置页的当前值可能已变化 |

[模型适配器](../../../../apps/service/src/engine/model-runtime.ts) 支持 `anthropic`、`openai`、`openai-responses` 三种配置协议。有效上下文窗口依次取连接指定值、匹配的内置模型目录值、全局兜底值。查看 `effectiveWindow` 和 `windowSource` 可判断实际来源。

## 模型如何调用工具

[运行时](../../../../apps/service/src/engine/runtime.ts) 按角色组装业务工具。Agent 适配器加载角色指令和已分配资源，准备请求时按需加入[记忆](../memory/retrieval.md)和共享发现提示。调查员只获得显式分派的工具和独立上下文。

模型提出工具调用后，[工作区策略](../../../../apps/service/src/engine/workspace-policy.ts) 校验工具名和参数，业务工具再校验当前任务、版本或授权。执行结果可进入下一次模型请求。公开活动只展示过滤后的摘要，判断写入或交付是否成功还需核对业务回执。模型输出被截断时不能执行残缺的工具调用。

## 如何判断压缩是否生效

通过 `GET /sessions/:id/context` 查看当前窗口占用 `currentTokens`、触发点 `threshold` 和累计用量 `tokens.total`。若 `estimated` 为真，[上下文统计](../../../../apps/service/src/agent/session-context.ts) 按用户、助手、工具、摘要等消息分类估算当前占用。累计用量可以持续增长，包括摘要请求本身。判断压缩效果要看前后窗口占用和下一次请求携带的历史。

1. [配置契约](../../../../packages/contracts/src/engine/model-settings.ts) 默认开启自动压缩，兜底窗口为 256,000，阈值为有效窗口的 80%，向上取整。采用兜底窗口时达到 204,800 即满足阈值条件。
2. 命中项目内置长上下文规则且未关闭费用保护时，触发点取上述值与 `长上下文界限 − 32,000` 的较小值。例如窗口为 400,000、界限为 272,000 时，保护会把触发点从 320,000 提前到 240,000。关闭自动压缩后 `threshold` 为 `null`。
3. [预算检查](../../../../apps/service/src/engine/context-budget.ts) 在 SDK 压缩判断之外，对准备发送的当前轮请求再估算一次。达到软阈值且存在可裁剪的旧历史时尝试摘要，近期内容保留。硬窗口不足时先在本地拦截，自动恢复会保护尚未发送的用户输入。无法容纳时返回错误，应缩小输入或调整窗口。
4. 手动压缩走 `POST /sessions/:id/compact`。[Runtime.compact](../../../../apps/service/src/engine/runtime.ts) 检查会话是否空闲、模型配置是否仍匹配。成功返回压缩前用量、压缩后估值和耗时，公开聊天历史保持原样。摘要用于会话续接，长期知识的写入另走[自动提取](../memory/extraction.md)。

手动压缩不可用时，按[会话上下文契约](../../../../packages/contracts/src/engine/session-context.ts) 检查原因。常见的 `busy` 包括有待答问题、暂存输入或运行中的任务，`short` 表示历史不足，`unloaded` 表示执行实例尚未载入，`archived` 对应归档或已删除，`changed` 表示压缩前复核发现模型配置变化。

## 为什么费用与窗口显示不同

[工程用量采集](../../../../apps/service/src/engine/model-usage.ts) 按 SDK 会话 ID 和条目 ID 去重，将可归属的回复、用量记录和原生摘要写入 `project_model_usage`。每条先估价再汇总。TaskLead 会话统计排除正式 Worker，核算整个任务应查任务汇总。

- **缓存命中率**为缓存读取量除以输入、缓存读取和缓存写入之和。分母为零时结果未知。
- **长上下文估价**按[仓库内置模型表](../../../../packages/contracts/src/engine/long-context.ts)和[单次报价函数](../../../../apps/service/src/agent/model-usage.ts)判断。目前仅对匹配的 OpenAI 接口来源和型号，单次输入含缓存读写严格超过 272,000 时，整次请求的输入和缓存按 2 倍、输出按 1.5 倍估算。输出不参与阈值判断，项目累计量也不触发加价。
- **未知价格**保留 Token。实际使用的计费项缺价，或合并了两次摘要的用量且无法判断单次是否越界时，金额可能为 `null`。查看汇总时还需查未计价部分。这些是当前代码的估算口径，实际费用以供应商账单为准。

## 失败策略与回归

- **503 等待**。普通直连使用 [modelRetryFetch](../../../../apps/service/src/engine/model-retry.ts) 重放已缓冲的请求体，仅对明确的 HTTP 503 执行此策略。从 1 秒起指数退避，退避上限 30 秒，有效的 `Retry-After` 可以更长。等待可取消。[局域网算力](../../compute-sharing.md) 走自己的传输路径。
- **流中断或停滞**。[流观察器](../../../../apps/service/src/engine/model-stream.ts) 对启用干预的后台执行和分工调用监控 90 秒无进展及重复输出。等待 503 时不计入该停滞时钟。不要将此值套到所有前台会话。
- **回归方法**。在仓库根目录运行以下用例。用受控端点核对请求体、重试取消、压缩前后历史和工具执行次数。计费边界要覆盖等于界限、刚超过界限、仅累计超限、缓存输入和缺价。

```sh
pnpm --filter @agent-devdesk/service exec vitest run --maxWorkers=2 \
  tests/model-api.test.ts tests/model-settings.test.ts tests/model-retry.test.ts \
  tests/model-retry-sdk.test.ts tests/session-context.test.ts \
  tests/long-context.test.ts tests/model-usage.test.ts
```
