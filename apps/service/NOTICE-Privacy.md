# 桌面端本地脱敏依赖

| 组件及源码 | 版本 | 许可 | 用途 |
| --- | --- | --- | --- |
| [spaCy](https://github.com/explosion/spaCy) | 3.8.2 | MIT | 本地实体识别 |
| [zh_core_web_sm](https://github.com/explosion/spacy-models/releases/tag/zh_core_web_sm-3.8.0) | 3.8.0 | MIT | 中文模型 |
| [en_core_web_sm](https://github.com/explosion/spacy-models/releases/tag/en_core_web_sm-3.8.0) | 3.8.0 | MIT | 英文模型 |
| [spacy-pkuseg](https://github.com/explosion/spacy-pkuseg) | 1.0.2 | MIT | 中文分词 |
| [CPython](https://github.com/python/cpython) | 3.12 | PSF License | 随桌面服务分发的解释器 |
| [PyInstaller](https://github.com/pyinstaller/pyinstaller) | 6.22.0 | GPL-2.0-or-later，含引导程序例外 | 将识别进程打包成独立目录 |
| [PyInstaller Hooks Contrib](https://github.com/pyinstaller/pyinstaller-hooks-contrib) | 2026.6 | 构建钩子 GPL-2.0-or-later，运行时钩子 Apache-2.0 | 收集动态依赖 |

以上上游代码和模型权重均未修改。安装包内的 `dist/privacy-ner/licenses/` 保留 Python 与构建环境中各包提供的许可，包括两个模型的 `LICENSES_SOURCES`。模型仅用于本机脱敏预览。
