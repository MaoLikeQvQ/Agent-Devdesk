# 浏览器、原型与验收预览

[开发文档](../../README.md) · [使用说明](../../previews.md) · [交付验证](review.md)

先确认页面是从哪里打开的。即使显示的界面一致，正在查看的代码、登录状态和证据效力也可能不同。

| 入口 | 实例归属与代码来源 | 能证明什么 |
| --- | --- | --- |
| [会话浏览器](../../../../apps/service/src/browser/sessions.ts) | 按会话管理独立浏览器和标签页。[网页动作](../../../../apps/service/src/browser/page-actions.ts)读取和操作当时页面 | 当前会话观察到的内容。不会自动签发验收证据 |
| [主会话运行项目](../../../../apps/service/src/previews/runtime.ts) | 使用原项目登记和授权命令，在项目根目录启动，可能包含未提交文件 | 本地目录当时的运行效果。撤销命令授权与停止已有进程是两个操作 |
| [Git 工程原型](../../../../apps/service/src/engine/prototype-preview.ts) | 从[原型工件](../../../../apps/service/src/engine/prototype-files.ts)生成临时预览，使用限定文件范围的访问凭据 | 用户讨论与选定的设计版本。核对提案采用的版本，避免将后续编辑当作已确认要求 |
| [Git 任务受管预览](../../../../apps/service/src/engine/preview.ts) | 与任务、交付阶段、版本和实例绑定。按当前阶段准备验证目录 | 通过正式浏览器检查、断言和截图后可作为该阶段的网页证据。重启或换实例后需重新检查 |

## 为什么看见页面仍不能通过验收

1. 在[交付页](../../../../apps/web/src/features/runtime/task/delivery.tsx)核对目标和交付版本，确认验收类型为 `web`。明确的非应用成果按命令或文件取证。
2. 查看预览命令、依赖、监听地址、实例状态与实际版本。能从个人浏览器访问某个开发端口，不代表受管实例就绪。
3. 对照[检查校验](../../../../apps/service/src/engine/delivery-verification.ts)核对同一实例的操作、断言、截图和本阶段最新测试。候选与合入后正式复验分别留证。重启服务后需要确认预览实例仍可访问。
4. 对用户反馈的缺陷保留具体输入、操作及预期画面。以退款为例，检查返回 1234 分时页面显示 12.34 元，再测 0 和边界值。截图要能对应断言发生的步骤。

会话登录由用户在独立窗口完成。页面资料可能进入模型请求或本地会话，避免提交凭据。原工作台的结构化交互原型和成果临时副本另见[原工作台预览](../../previews.md#查看已验收成果)。

## 回归

```sh
pnpm --filter @agent-devdesk/service exec vitest run --maxWorkers=2 \
  tests/preview.test.ts tests/prototype-preview.test.ts \
  tests/browser-page-actions.test.ts tests/browser-sessions.test.ts
```

需要本机可用的浏览器运行时。测试覆盖会话隔离、取消、原型跨版本访问、实例替换和浏览器断言。另在目标应用中从用户入口执行一次完整业务操作，记录实际代码版本、输入、期望、观察结果和未测范围。
