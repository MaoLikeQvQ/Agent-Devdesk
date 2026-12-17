# Agent-Devdesk 角色基准测试

用同一模型分别运行 TaskLead 独立实施、TaskLead 委派 Worker 两种模式。两种模式都经过正式交付和独立验收，分别记录耗时与 Token 用量。

[成绩索引](LEADERBOARD.md) · [题目](tasks.ts) · [目标生成](goal.ts) · [独立验收](check.mjs)

## 运行条件

在仓库根目录使用 Node 24 和项目指定的 pnpm 版本，安装锁定依赖，准备 Git 和 Playwright Chromium。支持使用工作台检测到的 Chrome 或 Edge。通过业务内核的模型设置保存连接。命令读取 `$AGENT_DEVDESK_DATA_DIR/engine/model-settings.sqlite`，未设置数据目录时使用 `~/.agent-devdesk/engine/model-settings.sqlite`。

`models` 只显示模型 ID、协议及连接标识。同一模型有多条连接时，使用连接标识消除歧义。

```sh
pnpm benchmark models
pnpm benchmark run --help
```

**执行 `run` 会调用真实模型并消耗额度。** 它会在本机运行所选代码、角色扩展和生成的项目命令，请只使用可信提交。候选运行时、共享契约及团队角色包取自本地 Git `HEAD`，工作区依赖锁文件须与该提交一致。当前题库、独立验收脚本和单人角色包分别记录摘要。每个样本使用独立临时项目、模型配置和资料目录，自动合入只在基准项目中执行。基准不更改工作台日常的模型选择。

```sh
pnpm benchmark run --model MODEL_ID
pnpm benchmark run --model CONNECTION_ID --label 1214 --suite full
pnpm benchmark run --model MODEL_ID --suite modules --baseline OLD_REF --baseline-runtime --fixed-thinking medium
```

| 参数 | 作用 |
| --- | --- |
| `--suite mvp`（默认） | T01 提示框定位、T04 独立并行、T05 依赖交接、T06 共享文件互斥，每轮 8 个任务 |
| `--suite full` | 加入 T02 跨文件修改、T03 调试回归、T07 失败恢复、T08 队列调度，每轮 16 个任务 |
| `--suite modules` | T09 至 T12 两组多模块题，分别考察局部修复与扩大范围后的整合，每轮 8 个任务 |
| `--baseline OLD_REF` | 每题增加一次旧版团队角色包运行，共用候选运行时，要求 Pi SDK 版本匹配 |
| `--baseline-runtime` | 配合 `--baseline` 构建旧版运行时与角色包，要求依赖锁文件相同，双方均有对比构建入口 |
| `--fixed-thinking medium` 或 `xhigh` | 固定各角色思考强度。默认 TaskLead 使用 low，自主选择 Worker 强度。模型服务可能映射到其他预算 |
| `--repeats 3` | 每组采样三次，各轮交替运行顺序。默认一轮 |
| `--timeout-seconds 900` | 每项正式任务的等待上限，默认 900 秒。可按 Ctrl+C 中断整批 |
| `--label 1214` | 添加可随报告公开的版本标签，请勿写入敏感信息 |

## 检查结果

单人模式使用[专用角色包](solo/)，要求 Worker 数为零。团队模式要求实际委派。T04 核对独立范围及执行重叠，T05 检查前置任务成功结算与交接，T06 检查同批冲突声明、互斥执行与独立分工并行。最终验收从正式合入提交重新检出代码，校验批次启动时固定的脚本摘要。T03 另用[回归验证](check-regression.mjs)核实测试能在原始版本上发现问题。

[多模块题](modules.ts)采用独立的[检查脚本](check-modules.mjs)。T09 从版本证据找出发布资格，T10 扩展到审批失效、合入复验、收件箱和命令行回放。T11 处理请求版本与导航恢复，T12 加入逐文件保存、过期回执、键盘操作与权限变更。各题从原始样本开始，只有题目材料和固定检查脚本进入被测仓库。正确答案保留在[测试夹具](../../tests/fixtures/harness-modules/)中。

通过以下命令运行受控回归。这些用例使用临时项目和本地测试响应，不能据此判断真实模型的自主决策质量。

```sh
pnpm --filter @agent-devdesk/service exec vitest run tests/harness-benchmark.test.ts tests/harness-comparison.test.ts tests/orchestration-metrics.test.ts
```

## 评分和导出

终端在任务运行期间约每五秒报告一次进度。本地报告保存在数据目录下的 `engine/harness-benchmark/RUN_ID/report.md`，同目录的 `run.json` 包含逐次结果。运行失败、中断、超时或等待用户输入时仍保留已获得的记录。

- 时间分以任务实际运行时间为准。并行区间只计一次，独立验收用于判断是否具备评分资格。
- Token 汇总包含 TaskLead 和所有 Worker 的非缓存输入、缓存读取、缓存写入、输出及失败尝试可用的统计。用量缺失时显示已知小计，仍可比较有效耗时。
- 两项节省率各按 `(1 - 本次值 / 参照值) × 100%` 计算。耗时从 100 秒降至 80 秒得 +20%，Token 从 10 万增至 13 万得 -30%。
- 同批次先取每题配对节省率的中位数，跨模型先比较每题的测量中位数。套件内各题等权。该指标的计划样本均通过且数值有效时才给出全套分数。
- 团队收益以同一模型的单人结果为参照。角色包更新以同批次复测的旧版为参照。跨模型按相同套件、执行模式、运行时、角色包、环境和设置分组，分别固定参照批次。

选定真实批次后可导出到仓库内的 `apps/service/benchmarks/harness/results/` 并更新成绩索引。首次导出可将该批次自身设为参照。同组后续批次沿用固定参照，重复导出保留历史结果。导出只生成本地 Markdown、JSON 和 CSV 文件，不调用模型，不创建 Git 提交，也不推送。公开前请检查导出内容，个人原始记录及数据库留在本地数据目录。

```sh
pnpm benchmark export --run REFERENCE_RUN_ID --reference-run REFERENCE_RUN_ID
pnpm benchmark export --run ANOTHER_RUN_ID
```
