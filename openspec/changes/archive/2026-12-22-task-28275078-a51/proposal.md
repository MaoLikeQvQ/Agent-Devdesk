# 独立命令执行记录箭头显隐

## Why

会话中，组内命令已有折叠时隐藏箭头的样式，独立单条命令和命令分组标题却一直显示箭头。同一条命令在成组前后的操作提示不一致。

## What Changes

- 命令分组、独立单条命令和组内各条命令分别判断自身状态。折叠时仅在悬浮或键盘聚焦对应按钮时显示箭头，展开后常显。
- 保持现有自动展开和手动选择优先行为，尤其是正在查看的首条命令转入分组时不收起。
- 仅规划 `commands`，不依赖 `disclosure`，不调整普通工具分组或其他折叠控件。

## Capabilities

### New Capabilities

- `session-command-disclosure`：规定会话命令分组和单条命令的箭头显隐及成组时的展开状态延续。

### Modified Capabilities

无。

## Impact

预计仅调整 `apps/web/src/features/session/command-trace.css` 并进行相关检查。复用现有组件和图标，不改变命令执行、服务端数据、共享契约或依赖。
