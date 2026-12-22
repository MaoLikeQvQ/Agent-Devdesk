## Why

桌面服务无法发现终端已安装的 pnpm。任务候选随目标前进或子任务冲突时，原流程中断，即使本地修改与候选无关也会阻止快进。

## What Changes

- 为本地任务准备可用命令环境，区分依赖准备与代码验收。
- 复用 TaskLead 在临时目录解决文本冲突，重新验证新候选。
- 按项目串行合入，保护本地修改与既有授权。

## Capabilities

### New Capabilities

### Modified Capabilities

- `git-execution` 增加环境检查、冲突恢复与精确快进保护。

## Impact

影响桌面服务启动和 workflow 交付流程。保留原角色、独立工程引擎、历史任务人工授权和正式复验规则。
