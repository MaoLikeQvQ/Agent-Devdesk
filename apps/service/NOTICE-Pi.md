# 工具、联网和媒体依赖

下列组件沿用上游发行包，接入和适配代码由 Agent-Devdesk 维护。服务保留分发依赖中的许可文件。前端终端依赖许可见同级 NOTICE-Terminal.md。

| 组件 | 版本 | 许可 | 集成方式 |
| --- | --- | --- | --- |
| [Pi SDK、Pi AI、MCP、Code Mode 及配套包](https://github.com/earendil-works/pi/tree/v1.11.0/packages) | 1.11.0 | MIT | 会话、工具检索、图片、授权、MCP、脚本和独立 TUI |
| [node-pty](https://github.com/microsoft/node-pty) | 1.1.0 | MIT | 交互式终端，仅对应用内的启动程序副本恢复执行位 |
| [sharp](https://github.com/lovell/sharp) | 0.34.5 | Apache-2.0 | 本地图片处理和多帧 GIF，随平台分发对应的 @img 组件 |
| [ipaddr.js](https://github.com/whitequark/ipaddr.js) | 2.5.0 | MIT | 公网地址校验 |
| [htmlparser2](https://github.com/fb55/htmlparser2) | 10.0.0 | MIT | 网页正文提取 |

## Pi

[上游许可证](https://github.com/earendil-works/pi/blob/v1.11.0/LICENSE)

MIT License

Copyright (c) 2026 Earendil Inc.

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