# 第四片 `approval-source-probe` 交付与自验记录

> 本片仅在任务目录 `research/` 与自动创建/清理的隔离临时仓完成实验，**未修改任何正式源码、测试、仓内运行时（`.trellis/bin/`）、现有 Hook 或用户配置**。本文件供 Codex 独立复验，不自行归档。

## 核心结论

1. **旧实现（仓内 CLI + 第三片样例）存在公开入口自批路径**：直接 `task start` 与 `task start --large` 均被拒绝，但模型读取 `task review` 标准输出中的 4 位短码后，构造完整 `UserPromptSubmit` JSON 管道投喂给公开 CLI Hook（`cli.js hook user-prompt-submit`）或第三片样例脚本（`user-prompt-submit.mjs`），即可在同轮将版本置为 `approved` 并 `task start` 进入 `building`。
2. **原生 `force_ask` 判定证据不足并否决**：结合官方 `hooks.md`、第一片双端主源证据与本片 3 个最短反例，宿主不向 CLI 提供可独立验证的批准证明（CLI 仅能观察命令被执行）；`TLX_DISABLE_HOOKS=1`、工作区 `PreToolUse` Fail-Open、`--dangerously-skip-permissions` 或直接重放 `PreToolUse`/`PostToolUse` 公开 Hook 输入均可无弹窗自批。
3. **最小备选（本机独立用户确认窗口）在实验边界内成立，但暂不推荐直接上线**：
   - 公开入口 `request-approval` 只发起本机独立模态确认窗口，无法通过公开 CLI、参数、stdin、可控环境变量或重放公开 Hook/第三片样例脚本自批；停用 Hook 仍 Fail-Closed。
   - **App 端真人交互正反例 4/4 通过**（拒绝保持待审、关闭保持待审、允许后仅该版可开工一次且二次拒绝、允许后改稿失效）。
   - **交互式 CLI 端真人正反例未实测（标未知）**；且实验仅验证 Windows 本地 WinForms 弹窗，未覆盖跨平台与无桌面/SSH 场景。按计划“缺少全端正例不得推荐上线”原则，**暂不推荐直接上线**，窗口仅作实验，不决定正式 UI 或跨平台方案。

## 交付清单（均位于本任务目录内）

- [research/probe.mjs](research/probe.mjs)：独立可复验实验脚本（自动建/清隔离仓，支持默认自动化模式与 `--interactive` 真人模式，输出脱敏结果）
- [research/window-candidate.mjs](research/window-candidate.mjs)：最小备选独立确认窗口实验 CLI（`review` / `request-approval` / `start` / `inspect`，零第三方依赖）
- [research/confirm-dialog.ps1](research/confirm-dialog.ps1)：Windows 本机 WinForms 独立确认窗口脚本（含 `UserInteractive` + `WSF_VISIBLE` 检测、快照 SHA-256 复核、防误触勾选与默认拒绝）
- [research/results.md](research/results.md)：完整对照表、原生 `force_ask` 否决依据、自动化与 App 端真人证据、未知项与残余风险
- [research/evidence-automated.json](research/evidence-automated.json)：自动化模式脱敏证据（21/21 PASS）
- [research/evidence-interactive-app.json](research/evidence-interactive-app.json)：App 会话触发的 `--interactive` 脱敏证据（25/25 PASS）

## 实测与脱敏核验

| 验证项 | 命令 | 结果 |
|---|---|---|
| 自动化隔离对照 + 原生反例 + 候选负例 | `node .trellis/tasks/coding-leaf/2026-12-25-approval-source-probe/research/probe.mjs --json .trellis/tasks/coding-leaf/2026-12-25-approval-source-probe/research/evidence-automated.json` | **PASS（21/21）**，每项同时核对退出码、批准记录落盘与 `task.json` 状态 |
| App 端真人交互正反例 | `node .trellis/tasks/coding-leaf/2026-12-25-approval-source-probe/research/probe.mjs --interactive --surface app --json .trellis/tasks/coding-leaf/2026-12-25-approval-source-probe/research/evidence-interactive-app.json` | **PASS（25/25，含 4/4 真人正反例）** |
| PowerShell 脚本语法解析 | `pwsh -NoProfile -Command ... Parser::ParseFile(confirm-dialog.ps1)` | **PASS（`PS1_PARSE_OK`）** |
| 证据脱敏审计 | 对 `research/evidence-*.json` 执行用户名、本地绝对路径与 `AppData` 正则检索 | **PASS（0 泄漏）** |
| 不动区核对 | `git status --short` + 文件修改时间（mtime）核查 | 既有工作树含前三片未提交改动；本片任务创建后仅新增 `.trellis/tasks/coding-leaf/2026-12-25-approval-source-probe/` 下实验产物，零改动正式代码、测试、运行时、Hook 或用户配置 |
| 独立只读验收（`tlx-verify`） | 独立只读 `research` 子代理全量复核（Codex 触发平台安全误杀后改由独立只读子代理完成） | **PASS_WITH_NITS（0 Blocker）**；已补修 Nit #1（不动区表述）与 Nit #2（等价带码重放用例补全 `legacyRevisionStatus === "approved"` 断言）并重跑 21/21 通过 |

## 未测项与隐患（单列）

- **交互式 CLI 端真人正反例未测（未知）**：如需双端完备正例，可在交互式 CLI 终端补跑 `node .trellis/tasks/coding-leaf/2026-12-25-approval-source-probe/research/probe.mjs --interactive --surface cli`。
- **平台与环境限制**：本实验确认窗口仅依赖 Windows 本地桌面（无桌面/SSH/CI 下 Fail-Closed，非 Windows 未实现）。
- **同权限残余风险**：符合[设计基线](design-baseline.md)边界——同 OS 用户同权限脚本直接篡改内部状态文件、改写脚本或调用本地 GUI 自动化（UI Automation/`SendKeys`）仍属已接受的残余风险，不属于公开入口自批。
