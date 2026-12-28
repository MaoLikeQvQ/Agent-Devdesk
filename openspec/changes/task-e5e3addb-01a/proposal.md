## Why

`创建项目检查计划：A 类型检查，B 测试，C 构建依赖 A、 B。` 中的一个空格会让 `explicitGraph` 无法识别整份计划。用户在顿号旁排版不应改变依赖关系，也不应让残缺的列表变得可执行。

## What Changes

- 仅在依赖编号间的中文顿号两侧接受任意数量的普通空格、制表符和全角空格，兼容紧凑写法。
- 保留编号、依赖顺序、稳定拓扑排序和现有拒绝路径。新增解析入口正反例，覆盖非计划输入。

## Capabilities

### New Capabilities

- `reliable-execution`：沿用未归档变更 `task-446eadd8-343` 的能力名，仅新增显式检查计划多依赖解析要求。正式规格目录尚无该能力。

### Modified Capabilities

无。

## Impact

获批后由 TaskLead 在共享工作区仅修改 `apps/service/src/workspace/check-graph.ts` 和 `apps/service/test/check-plans.test.ts`。不改契约、调度、授权、存储、界面或其他提案。不执行 Git 写入或提交，不安装依赖，不启动桌面应用。保留其他未提交改动与暂存状态。
