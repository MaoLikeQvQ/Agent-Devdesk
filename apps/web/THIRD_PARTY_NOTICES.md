# Third-party notices

本文件记录本项目改造的组件和设计参考。通过包管理器安装的依赖继续遵循各包随附的许可。

## xterm.js

- 项目终端使用 [@xterm/xterm](https://github.com/xtermjs/xterm.js) 6.0.0 和 [@xterm/addon-fit](https://github.com/xtermjs/xterm.js/tree/master/addons/addon-fit) 0.11.0。两者均直接使用 MIT 许可发行包，未修改上游代码。
- [原始许可](src/features/terminal/NOTICE-Terminal.md) 随桌面服务分发。宿主集成和校验方法见[终端文档](../../docs/agent-devdesk/pi-terminal.md)。

## Prompt Kit — Prompt Input

- [Prompt Input](https://github.com/ibelick/prompt-kit/blob/5a9496635cc0e1bf7679fe2a9e35d9b36b99c08a/components/prompt-kit/prompt-input.tsx) 和 [ChatGPT 示例](https://github.com/ibelick/prompt-kit/blob/5a9496635cc0e1bf7679fe2a9e35d9b36b99c08a/app/examples/chatgpt.tsx) 来自 ibelick/prompt-kit 提交 `5a94966`。
- `src/features/session/prompt-input.tsx` 延续本工作区 agent-learning 中调整过的输入组件，早期版本的 SHA-256 为 `c20d5ac3932e5b144088ce811e9c5f691625cd92d52dd17abbeaa10399f04f88`。
- 主会话和任务会话共享受控输入框。操作区使用 Radix Themes，适配分栏宽度和输入法，保留回车发送、组合键换行和主会话停止操作。
- 官方许可 API：https://api.github.com/repos/ibelick/prompt-kit/license
- API 返回的实际文件：`LICENCE.md`
- 官方文件：https://github.com/ibelick/prompt-kit/blob/main/LICENCE.md
- 下载地址：https://raw.githubusercontent.com/ibelick/prompt-kit/main/LICENCE.md
- Git blob SHA-1：`ad07c97d26abdb91e2944fb7046f669113d8f6b0`
- 核对日期：2026-12-11

以下完整保留官方许可文本，包括上游文件结尾的 `app/page.tsx` 字样；未自行补写作者、年份或删改原文。

```text
MIT License

Copyright (c) 2025 Julien Thibeaut

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE. app/page.tsx
```


## Animate UI

- `@animate-ui/react` 2.5.1 的 Button 原语用于主题和任务面板开关。Collapsible 原语用于会话中的思考、工具和文件列表，按应用设置调整展开和收拢时长。
- Panel Right 和 Sun Moon 源于 Animate UI 注册表，源码位于 `src/shared/ui/animate-ui`，已调整动画时长和弹簧参数。
- 许可为 MIT + Commons Clause，允许在应用中使用，限制单独或以组件包形式销售、再分发原样组件。随组件保留上游许可文本。
- 来源 [Animate UI](https://animate-ui.com/) · [Panel Right](https://animate-ui.com/r/icons-lucide-panel-right.json) · [Sun Moon](https://animate-ui.com/r/icons-lucide-sun-moon.json) · [许可证](src/shared/ui/animate-ui/LICENSE.md)。

## Radix Themes

- `@radix-ui/themes` 3.3.0 提供界面控件，使用项目主题变量适配配色。
- [MIT 许可与源码](https://github.com/radix-ui/themes)。

## Beautiful UI

参考 [Beautiful UI](https://www.beautifului.dev/) 的注册表快照。2026-12-15 核对的组件版本以 JSON 文件 SHA-256 标识。

| 组件 | SHA-256 |
| --- | --- |
| [Thinking State](https://www.beautifului.dev/r/thinking-state.json) | ac29d8e0227c581b74d164dc20cccc5c41902cb9cce80f3df5737d844d9c0f82 |
| [Tool Chips](https://www.beautifului.dev/r/tool-chips.json) | 5b6fb76f82d0dad8c9a0c65f683a31fae12535fd0b389eeaca17ead7ce322cc9 |
| [Sidebar Nav](https://www.beautifului.dev/r/sidebar-nav.json) | 781db083928201d1327fecf0b41620140ec8a0874ba53b0904ea20b68095fd31 |

会话活动使用服务端计时、工具事件和 Git 统计替换示例中的定时演示数据。侧栏沿用项目的 Radix Themes、Lucide 图标和项目会话状态。相关实现位于 [activity.tsx](src/features/session/activity.tsx) 和 [project-sidebar.tsx](src/features/workbench/project-sidebar.tsx)。

[上游许可](https://www.beautifului.dev/license)

~~~text
MIT License

Copyright (c) 2026 Shane Levine

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~

## Markdown 流式显示与文件预览

下列依赖均以 npm 发布包接入，沿用各包附带的 MIT 许可，未修改上游源码。工作台的分块缓存、文字显示节奏、主题适配、图表工具和预览切换位于 `src/shared/ui/markdown*` 和 `src/features/runtime/views/files.tsx`。

| 来源 | 版本 | 用途 |
| --- | --- | --- |
| [react-markdown](https://github.com/remarkjs/react-markdown) | 10.1.0 | 保留原有 React 渲染入口 |
| [unified](https://github.com/unifiedjs/unified) 和 [remark-parse](https://github.com/remarkjs/remark/tree/main/packages/remark-parse) | 11.0.5、11.0.0 | 识别流式正文的块边界 |
| [remark-math](https://github.com/remarkjs/remark-math/tree/main/packages/remark-math) 和 [KaTeX](https://github.com/KaTeX/KaTeX) | 6.0.0、0.16.47 | 解析和排版行内、独立公式 |
| [Mermaid](https://github.com/mermaid-js/mermaid) | 11.17.2 | 按需生成本地图表 |
| [Shiki](https://github.com/shikijs/shiki) | 4.7.0 | 使用 JavaScript 正则引擎按语言加载语法高亮 |
| [@types/hast](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/hast) | 3.0.5 | 开发期语法树类型 |
