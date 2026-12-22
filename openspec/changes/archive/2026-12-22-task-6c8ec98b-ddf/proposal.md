# 会话工具分组与执行项箭头显隐

## Why

会话中连续出现多条「读取文件 8 次」等记录时，折叠箭头一直显示，增加了浏览摘要时的视觉干扰。组标题与组内执行项应在用户准备操作时提示可展开，并在展开后持续标明状态。

## What Changes

- 折叠时，仅当指针悬浮在对应触发按钮上或按钮获得键盘焦点时显示箭头。
- 展开后箭头常显；重新折叠后恢复上述规则。分组与每条执行项独立判断。
- 保留现有图标、文字、点击范围和展开逻辑。不改变独立命令记录或其他折叠控件。

## Capabilities

### New Capabilities

- `session-tool-disclosure`：定义会话工具分组及其可展开执行项的箭头显隐规则。

### Modified Capabilities

无。

## Impact

仅涉及 `apps/web/src/features/session/` 中 `ToolGroup` 的展示样式及相关检查。任务 `disclosure` 可独立交付，不依赖 `commands`，不修改共享契约、服务或已有正式规格。
