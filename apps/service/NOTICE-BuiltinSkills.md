# 角色内置默认技能来源与许可说明

`apps/service/src/harness/builtin-skills/` 包含 17 项随默认角色主包（Main、TaskLead、Worker）自动提供的内置技能，构建时复制到 `apps/service/dist/harness/builtin-skills/`。以下记录各项来源、许可与改动：

| 技能目录 | 分配角色 | 来源 | 许可 | 改动说明 |
| --- | --- | --- | --- | --- |
| `ai-workspace-ui` | Main、TaskLead、Worker | 本仓库 `skills/ai-workspace-ui` | 本项目许可 | 保留正文与参考资料 |
| `devdesk-scope` | Main | 本仓库 `skills/devdesk-scope` | 本项目许可 | 无改动 |
| `devdesk-lead` | TaskLead | 本仓库 `skills/devdesk-lead` | 本项目许可 | 无改动 |
| `devdesk-worker` | Worker | 本仓库 `skills/devdesk-worker` | 本项目许可 | 无改动 |
| `devdesk-verify` | TaskLead、Worker | 本仓库 `skills/devdesk-verify` | 本项目许可 | 无改动 |
| `animate-ui` | TaskLead、Worker | 本机 `~/.codex/skills/animate-ui`（Animate UI 官方技能） | 见目录内 `NOTICE.md` | 保留原正文与参考资料，去除隐藏文件 |
| `vercel-react-best-practices` | TaskLead、Worker | 本机 `~/.agents/skills/vercel-react-best-practices`（Vercel 1.0.0） | MIT | 保留原正文与规则目录 |
| `web-accessibility` | TaskLead、Worker | 本机 `~/.codex/skills/web-accessibility`（akillness/jeo-skills 2.1.0） | MIT | 跳过 `evals/` 目录，保留正文与参考资料 |
| `codebase-design` | Main、TaskLead | 本机 `~/.codex/skills/codebase-design` | 来源未单列许可（内部自用） | 保留原正文与参考资料 |
| `rust-code-review` | TaskLead、Worker | 本机 `~/.agents/skills/rust-code-review` | Apache-2.0 | 保留原正文、示例与参考资料 |
| `rust-style-clippy` | Worker | 本机 `~/.agents/skills/rust-style-clippy` | Apache-2.0 | 保留原正文、示例与参考资料 |
| `surgical-patch` | Worker | 本机 `~/.codex/skills/surgical-patch` | 来源未单列许可（内部自用） | 保留原正文 |
| `safe-refactor` | Worker | 本机 `~/.codex/skills/safe-refactor` | 来源未单列许可（内部自用） | 保留原正文 |
| `investigate-first` | Main、TaskLead、Worker | 本机 `~/.codex/skills/investigate-first` | 来源未单列许可（内部自用） | 保留原正文 |
| `verify-and-stop` | TaskLead、Worker | 本机 `~/.codex/skills/verify-and-stop` | 来源未单列许可（内部自用） | 保留原正文 |
| `webapp-testing` | Worker | 本机 `~/.codex/skills/webapp-testing`（Anthropic 官方技能） | 见目录内 `LICENSE.txt` | 保留原正文、示例与辅助脚本 |
| `license-compliance-triage` | Main、TaskLead | 本机 `~/.agents/skills/license-compliance-triage` | Apache-2.0 | 保留原正文与参考资料 |
