# 本地实体检测评测

本地脱敏窗口使用 [spaCy 双语辅助进程](../../src/privacy/spacy_ner.py)。中文用 `zh_core_web_sm`，英文用 `en_core_web_sm`，模型均为 3.8.0。[第三方组件说明](../../NOTICE-Privacy.md)列出依赖、许可和来源。项目不再训练或分发自有分类器。

[服务端](../../src/privacy/entities.ts)校验 UTF-16 边界，合并完整门牌和公司名称，过滤部分代码标识符。检测只生成预览。任一模型无法加载、超时或输出不合法时，本次检查失败且不生成发送凭据。识别成功也可能漏检，必须人工复核。

## 复测

准备 Python 3.12 和 Node.js 24。在仓库根目录执行以下命令。安装脚本优先使用下载目录的原始 wheel，也可用 `pnpm setup:privacy /path/to/wheels` 指定目录。缺少 wheel 时从对应的 GitHub Release 获取。脚本校验 SHA-256，并在忽略提交的 `apps/service/.privacy-venv` 中安装 Python 依赖和桌面打包工具。只有准备环境需要网络，运行时不会下载模型。

```sh
pnpm setup:privacy
pnpm --dir apps/service exec vitest run tests/privacy
pnpm --dir apps/service exec tsx --test test/privacy-legacy.test.ts test/project-engine.test.ts
pnpm --dir apps/service exec tsx scripts/privacy-benchmark.ts --timing
```

默认组有 300 条合成文本。每种语言用 10 个模板各替换 10 组值，含 30 条正常反例。`--development` 和 `--regression` 切换其他模板组。`--timing` 另报 256、1,000 和 32,000 个 UTF-16 代码单元的端侧耗时，包含管道通信。首调含进程和双模型加载。

## 默认组实测

| 语言 | 精确命中 | 完整覆盖 | 正常文本误改 |
| --- | ---: | ---: | ---: |
| 中文 | 35/70 | 38/70 | 0/30 |
| 英文 | 61/70 | 67/70 | 0/30 |
| 中英混合 | 51/90 | 53/90 | 0/30 |

精确命中要求两端完全一致，完整覆盖允许遮住更多内容。正常文本误改按至少出现一个预测区间的反例条数计。只测现行实体模块及其边界规则，不含凭据、字段规则、人工遮盖和外发过程。旧版同组完整覆盖依次为 65/70、66/70、83/90。中文和混合文本覆盖下降，尤其要核对姓名和机构。模板间高度相关，不能外推真实文本的漏检率，不能据此自动放行。
