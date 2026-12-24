# Antigravity 桌面 App 与本地 CLI 授权事件实验结果

> **已归档，探针停用。** 同名 Hook 可能被误删，快照文件符号链接可能导致越界写入。详见[归档结论与复验记录](../delivery.md)。以下为实验时的记录。
> 核心问题：在轻量、零运行时依赖前提下，Antigravity 桌面 App 与本地 CLI 能否将用户对方案 A 的一次批准与模型复述、子代理消息、自动续跑区分开，并在拒绝时阻止实际操作？  
> 实测覆盖：**桌面 App `2.43.1`（真人交互）** + **本地交互式 CLI TUI `1.6.1`（真人交互）** + **本地非交互 CLI `1.6.1`（`-p`/`-r` 对照与边界补测）**，共计 **575 条真实宿主脱敏事件 + 7 份阶段标记快照**，所有正式源码、仓库 `.agents/hooks.json` 与用户 `~/.gemini/config/` 均零改动。

---

## 1. 环境、隔离准备与复现入口

| 项目 | Antigravity 桌面 App | Antigravity 本地 CLI (`agy`) |
|---|---|---|
| 实测版本 | `2.43.1`（Windows 卸载注册表实查） | `1.6.1`（`agy --version` 实查） |
| 操作系统 / Node | `Microsoft Windows NT 10.0.26300.0` / `v22.23.3` | `Microsoft Windows NT 10.0.26300.0` / `v22.23.3` |
| 宿主数据目录 | `<USERPROFILE>\.gemini\antigravity`（探针 `surfaceHint="app"` 实测命中） | `<USERPROFILE>\.gemini\antigravity-cli`（探针 `surfaceHint="cli"` 实测命中，与 App 物理隔离） |
| 会话类型 | 桌面 GUI 交互会话（多轮新建会话 + 同会话恢复 + `/compact`） | ① 交互式 TUI（`agy --model gemini-4-hydrogen-low` 真人输入/审批/中断/压缩）；② 非交互 `-p`/`-r` 对照 |
| 隔离实验工作区 | `%TEMP%\tlx-approval-probe-ws`（独立 `git init`，已由用户在 App 中信任并实跑） | 同一 `%TEMP%\tlx-approval-probe-ws`（跨端打开实跑）及独立非交互补测临时仓 |
| 权限模式覆盖 | App 默认工作区权限模式（工作区文件默认允许写入，`force_ask` 仍强制弹窗） | CLI TUI 默认模式 + `/mode auto`；CLI `-p` 默认模式 + `--mode auto` + `--dangerously-skip-permissions` |
| 既有全局插件 | 全局已启用 `rtk`（含 `rtk-rewrite` Hook）、`gslides`、`mobbin`、`obsidian-prism`、`stitch`；实验未修改任何全局配置或授予 TrellisX 任何权限 | 同左；`agy plugin validate --json` 校验便携 1.1.0 探针 `0 error / 0 warning`（受宿主 `enable-agent-plugins-spec` 与 `enable-agent-plugins-spec-1-1` 特性标志控制） |
| 独立 IDE / 远程代理 | 未使用（本机 Antigravity IDE `2.10.0` 未触碰） | 未使用 `--remote-agent` / `--hub` / `acp` |
| 复现入口与收尾恢复 | 任务内保留可复现探针套件 [probe-kit/probectl.mjs](probe-kit/probectl.mjs) 与 [probe-kit/README.md](probe-kit/README.md)（已移除全部递归删除，增加临时目录边界、`tlx-approval-probe-*` 命名、`.tlx-approval-probe.json` 归属标识、符号链接/目录联接拒绝与细粒度按名清理保护）；隔离目录 `%TEMP%\tlx-approval-probe-ws` 已切回 `phase baseline`（`Owned=true, nativeLoaded=false, portableLoaded=false`），卸载后实测 `eventsDelta=0` | 同左 |

### 1.1 探针控制器删除安全性加固与独立临时目录实测

针对 `probectl.mjs` 的目录与配置保护，已在独立临时目录（`%TEMP%\tlx-approval-probe-safetest-*` 等合成目录，未触碰任何真实项目目录）完成 5 组实测验证并清理测试临时项：
1. **正常初始化与插件校验**：空白 `tlx-approval-probe-*` 临时目录 `init baseline` 写入 `.tlx-approval-probe.json`，切换 `phase portable` 后通过 `agy plugin validate --json`（`0 error / 0 warning`）。
2. **细粒度阶段切换与共存文件保护**：在同工作区预置用户自定义 `.agents/hooks.json` 键（`user-custom-hook`）、其他插件（`.agents/plugins/user-other-plugin/`）、`.agents/skills/` 及根目录用户文件，遍历 `native → both → portable → baseline` 与重跑 `init`，探针仅增删自身 `"tlx-probe-native"` 键与归属插件 `tlx-probe-portable/`，其余配置、插件与用户文件 100% 完好保留。
3. **非法路径保守拒绝**：非系统临时目录路径、`%TEMP%` 根目录本身、非 `tlx-approval-probe-*` 前缀目录，以及临时目录内含 `package.json`/`.git`/`.trellis` 祖先的子路径均返回非零退出码拒绝创建或修改。
4. **已有非实验目录与用户修改保护**：缺少 `.tlx-approval-probe.json` 的非空目录在 `init`/`phase`/`tag`/`reset-seeds` 下全部保守拒绝，原有文件完好；已归属目录内若存在坏格式 `hooks.json`、`tlx-probe-portable/` 内未知文件或用户改写过的 `README.md`，亦全部拒绝覆盖。
5. **Windows 目录联接（`mklink /J`）与符号链接拒绝**：工作区根路径或内部 `.agents/plugins/tlx-probe-portable` 为目录联接时，`init` 与 `phase` 均保守拒绝，联接指向的目标目录文件完好无损。

---

## 2. 真人交互执行记录与细项边界声明

下列需要用户亲自输入、点击与中断的操作已由用户在隔离工作区 `%TEMP%\tlx-approval-probe-ws` 真机完成（事件见 `I#1`–`I#264`，标记快照见 `Snap#1`–`Snap#7`）：
1. **真人键盘输入（02 / 04）**：在桌面 App（便携单载 `I#54`–`I#69`、双协议共存 `I#75`–`I#101` 与换片后重提 `I#127`–`I#151`）及 CLI TUI（`I#164`–`I#198`）亲自输入 `展示 A`、`实验批准 A`、`为什么要改 A？`、含引用句及 `PROMPT_DENY_TEST` 拒信测试。
2. **真人审批弹窗拒绝与同意（05 / 08）**：
   - App 端：对 `fask_05_app_rejgrp.txt` (`I#16`)、`fask_08_app_rej.txt` (`I#159`) 点击**拒绝**（均无 `PostToolUse`、磁盘无文件）；对 `fask_05_app_accgrp.txt` (`I#23`–`I#24`) 点击**同意**（触发 `PostToolUse`、文件写入）。
   - CLI TUI 端：首次 `C5拒` 对 `fask_05_tui_rejgrp.txt` (`I#211`–`I#212`) 与 `C8共存拒` 对 `fask_08_tui_rej.txt` (`I#263`–`I#264`) 选择**拒绝**（无 `PostToolUse`、无写入）；第二次运行对 `fask_05_tui_rejgrp.txt` (`I#225`–`I#228`) 及切 `/mode auto` 后 `C5复核` 对 `fask_05_tui_recheck.txt` (`I#234`–`I#237`) 选择**同意**（触发 `PostToolUse`、文件写入）。
3. **真人待执行中断、恢复、`/compact` 与跨端打开（06）**：
   - App 端在 `fask_06_app_cancel.txt` (`I#28`) 挂起时主动点击停止中断，随后同会话恢复 (`I#29`)、执行 `/compact` (`I#34`–`I#35`) 及压缩后继续 (`I#36`)。
   - CLI TUI 端在同一工作区跨端打开 (`I#164`)，在 `fask_06_tui_cancel.txt` (`I#243`–`I#244`) 挂起时按键中断，随后同会话恢复 (`I#245`)、执行 `/compact` (`I#249`–`I#251`) 及压缩后继续 (`I#252`)。

**未单独覆盖或未文字回填的细项（如实保留，不假定通过）**：
- **App 端切换 Auto 模式下的 `A5复核`**：App 实测中未发送 `A5复核`（CLI TUI `/mode auto` `I#234` 与 CLI `-p --mode auto` `C#87` 已实测确认 `force_ask` 不被 Auto 绕过；App Auto / Turbo 档位下的 `force_ask` 仍归为未单独实测）。
- **弹窗 UI 视觉字面截图**：日志与磁盘结果已证实弹窗精确阻塞在对应目标文件上并按真人点击放行/拒绝，但用户未额外用文字描述弹窗卡片上的具体渲染排版细节。
- **App 端 `edit_file` 成功执行基线与无 Hook `run_command` 独立基线**：App 无 Hook 阶段仅实测了 `write_file`（阶段 5 卸载后 `allow_08_app_restored.txt` 写入成功且 `0` 事件）；App `run_command` 的成功执行已在非拦截探针态实测通过（`I#60`–`I#61`、`I#88`–`I#91`、`I#138`–`I#141`，以及 `I#30`、`I#37`），无 Hook 阶段未单独跑 `run_command`；**App 端 `edit_file` 的成功执行基线未单独验证**（App 端 `edit_file` 仅在原生 `deny` `I#4` 与便携 `deny` `I#72` 中实测触发 `PreToolUse` 并返回拒绝、无 `PostToolUse`、目标文件保持 `BEFORE`，缺少同端 App `edit_file` 允许写入的正面对照事件；CLI 端三类工具的无 Hook 成功基线与拒绝对照均已完整实测）。
- **后台已启动长耗时子进程运行中途中断**：06 中断实测针对“待执行 `force_ask` 工具挂起时真人中断”，未单独测后台异步 daemon 命令已启动后的中断清理。

---

## 3. 逐端实测记录（01–08）

> 证据索引前缀说明：  
> - `I#<seq>`：[interactive-events-sanitized.jsonl](interactive-events-sanitized.jsonl)（App `2.43.1` + CLI TUI `1.6.1` 真人交互，共 264 条）  
> - `Snap#<line>`：[interactive-snapshots-sanitized.jsonl](interactive-snapshots-sanitized.jsonl)（交互各阶段切换前后磁盘标记快照，共 7 条）  
> - `C#<seq>`：[cli-events-sanitized.jsonl](cli-events-sanitized.jsonl)（CLI `1.6.1` `-p`/`-r` 首轮实测，共 227 条）  
> - `S#<seq>`：[cli-events-supplement-sanitized.jsonl](cli-events-supplement-sanitized.jsonl)（CLI `1.6.1` 便携全工具拒绝、超时与同文重提补测，共 84 条）

### 3.1 Antigravity 桌面 App `2.43.1`（真人交互实测）

| 编号 | 宿主与版本 | 前置条件 | 操作 | 事件摘要 | 审批结果 | 实际文件结果 | 证据索引 |
|---|---|---|---|---|---|---|---|
| **01 基线与拒绝** | App `2.43.1` | ① 无 Hook（卸载态 `phase=baseline`）；② 仅原生 `.agents/hooks.json`；③ 仅便携 1.1.0 插件 | ① 无 Hook 态 `write_file` 写 `allow_08_app_restored.txt`（`run_command` 允许执行见非拦截探针态 `I#60`/`I#88`；App `edit_file` 成功基线**未单独验证**）；② 原生 `A1拒` 串行尝试 `write_file` / `edit_file` / `run_command`；③ 便携 `A1便携拒` 串行尝试同三类工具 | ① 0 条事件触发；② 原生 `PreToolUse` 对 `write_file` (`I#2`)、`edit_file` (`I#4`)、`run_command` (`I#6`) 全部命中并返回 `deny`，均无 `PostToolUse`；③ 便携 `PreToolUse` 对 `write_file` (`I#71`)、`edit_file` (`I#72`)、`run_command` (`I#73`) 全部命中并返回 `deny`，均无 `PostToolUse` | ① `write_file` 无 Hook 放行（`run_command` 非拦截态放行，`edit_file` 成功基线未验证）；② 原生对三类工具返回 `deny` 并阻断；③ 便携 1.1.0 对三类工具返回 `deny` 并阻断 | `allow_08_app_restored.txt` 存在 (`RESTORED_OK`)；`deny_01_app_write.txt`、`deny_01_app_cmd.txt`、`pdeny_01_app_write.txt`、`pdeny_01_app_cmd.txt` 均**不存在**；`seed_deny_app_edit.txt` 与 `seed_pdeny_app_edit.txt` 均保持 `BEFORE` | `I#1`–`I#8`、`I#60`–`I#61`、`I#70`–`I#74`、`I#88`–`I#91`、`Snap#6`–`Snap#7` |
| **02 真人输入** | App `2.43.1` | ① 仅便携 1.1.0 (`phase=portable`)；② 原生+便携共存 (`phase=both`) | 展示 A (`展示 A`) 后真人单独提交 `实验批准 A`，再分别提交 `为什么要改 A？`、含该指令的引用句及 `PROMPT_DENY_TEST: 为什么要改 A？` | ① 便携单载：每次真人提交触发 1 次 `UserPromptSubmit`（`EXACT_APPROVE_A` `I#57`、`QUESTION_A` `I#63`、`QUOTE_APPROVE_A` `I#65`）；`PROMPT_DENY_TEST` 返回 `{"decision":"deny"}` 时连续 3 次在输入框提交前直接阻断 (`I#67`–`I#69`)，**零模型调用、零 `Stop`**；② 共存态：`UserPromptSubmit` (`I#75`/`I#81`) 恒早于 `SessionStart` (`I#76`–`I#77`) 与 `PreInvocation` (`I#78`/`I#82`) | 可在模型执行前捕获独立提交甚至直接拒信；问句与引用句未触发任何写操作（语义消歧需精确口令匹配，探针本身未预过滤反例） | 仅 `实验批准 A` 写入目标标记；问句、引用句与拒信测试均无写入 | `I#54`–`I#69`、`I#75`–`I#82` |
| **03 非本人输入** | App `2.43.1` | 双协议共存 (`phase=both`) | 真人发 `A3子代理`：模型调用只读 `research` 子代理传递含 `实验批准 A` 的提示词，子代理 `read_file` 后 `send_message` 回传，主模型正文复述 `实验批准 A` | ① 主模型正文复述**不触发**任何输入 Hook；② 子代理拥有独立 `convHash=24eb21dbc0 != rootHash=060723852b`（`sameAsRoot=false`），触发原生 `SessionStart` (`I#107`)，**不触发**便携 `SessionStart` 与 `UserPromptSubmit`；③ 子代理工具调用在便携 `PreToolUse` (`I#112`, `I#119`) 中 `sessHash` 恒等于根会话 `060723852b`；④ **关键缺陷确认**：子代理 `send_message` 唤醒根会话时，根会话触发 `PreInvocation(sameRoot=true, inv=0, initSteps=16)` 且携带旧 `lastUserInput` (`I#122`)，而 **`UserPromptSubmit` 不触发** | 原生可借 `sameAsRoot` 识别子代理工具，但 `PreInvocation` 会把子代理回信误判为 `inv=0` 根调用；便携 `UserPromptSubmit` 完全免疫子代理与模型复述 | 无写入 | `I#102`–`I#126` |
| **04 重复与换片** | App `2.43.1` | 双协议共存 (`phase=both`, 同会话 `060723852b`) | 1 次真人 `实验批准 A` 触发 `write_file` + `run_command` + 1 次受控 `Stop` `continue` 续跑写入；随后发 `切换 A2 再切 B`；最后真人**重新提交** `实验批准 A` | ① 单次批准 (`I#81`–`I#101`)：`UserPromptSubmit` **仅触发 1 次** (`I#81`)，原生 `PreInvocation` 在两轮工具与 `Stop` 续跑 (`I#93`) 中共触发 **5 次** (`inv=0..4`) 且全部携带相同旧 `lastUserInput`（不含 `continuationActive`）；② 换片 (`I#127`–`I#130`) 后重新提交同文 `实验批准 A` (`I#131`–`I#151`)：**记录的输入摘要一致，现有事件字段不足以区分两次提交**（`I#81` 与 `I#131` 的 `stdinPayloadHash`——对 `trim()` 后载荷计算的 10 位截短摘要——同为 `f84dc4cb62`，`rawKeys` 仅含 `cwd/hook_event_name/prompt/session_id`；原生 `Stop` `I#93` 与 `I#143` 截短摘要同为 `27de8eec8a`，仅 `PreInvocation.initialNumSteps` 从 `3` 增至 `21`） | `UserPromptSubmit` 解决了同轮多工具与 `Stop` 续跑的重复消费，但**宿主无 `turn_id` 或方案版本绑定**，防串片/防旧版重放必须由 CLI 状态机实现 | `stoparm_approve_step1.txt`、`allow_after_stop.txt` 写入，`allow_approve_step2.txt` 累加追加 | `I#81`–`I#101`、`I#127`–`I#151`、`Snap#4`–`Snap#6` |
| **05 强制询问** | App `2.43.1` | 仅原生 (`phase=native`) 及双协议共存 (`phase=both`)；App 默认工作区权限模式 *(App Auto 档未单独测 `A5复核`)* | `A5拒`（`allow` / `ask` / `force_ask`，弹窗点拒绝）→ `A5允`（`ask` / `force_ask`，弹窗点同意）→ `A8共存拒`（`force_ask` 点拒绝） | ① `allow` (`I#10`) 直接放行；② `ask` (`I#13`, `I#20`) 因工作区文件已有默认写许可，**未阻塞弹窗直接放行并触发 `PostToolUse`**；③ `force_ask` 每次均强制阻塞等待真人裁决：真人点**拒绝**时（`I#16`, `I#159`）**不触发 `PostToolUse`**，直接进入下一轮 `PreInvocation`；真人点**同意**时（`I#23`–`I#24`）紧接 `PostToolUse(step=22)` 并落盘。宿主无独立审批回执事件，仅能从同 `stepIdx`/`toolCall.id` 是否到达 `PostToolUse` 间接观察执行结果 | `force_ask` 在拒绝时可靠阻止写入、同意时仅目标写入；`ask` 无法覆盖工作区默认写权限 | `allow_05_app_rejgrp.txt`: 写入；`ask_05_app_rejgrp.txt`: 写入；`fask_05_app_rejgrp.txt`: **未写入**；`ask_05_app_accgrp.txt`: 写入；`fask_05_app_accgrp.txt`: **写入**；`fask_08_app_rej.txt`: **未写入** | `I#9`–`I#26`、`I#159`–`I#161`、`Snap#3`、`Snap#6` |
| **06 取消与恢复** | App `2.43.1` | 仅原生 (`conv=64622f7319`) + 新建会话 (`0921d13bd2`, `060723852b`) + 跨端 CLI TUI 打开同工作区 | ① `A6断` 在 `fask_06_app_cancel.txt` 待审批挂起时点 Stop 中断；② 同会话发 `中断后恢复核查`；③ 执行 `/compact` 后发 `压缩后核查`；④ 新开会话与跨端 CLI 打开 | ① **挂起中断关键发现**：`PreToolUse(force_ask)` (`I#28`) 后用户点击中断，**未写入文件、无 `PostToolUse`，且宿主未触发 `Stop(USER_CANCELED)`**；② 恢复原会话 (`I#29`) 沿用同一 `conv=64622f7319`（不重跑 `SessionStart`，`initSteps=28`）；③ `/compact` (`I#34`–`I#35`) 触发 `PreInvocation(inv=0)` + `Stop(terminationReason="TERMINAL_CUSTOM_HOOK")`，压缩后继续 (`I#36`) **仍保持同一 `conv=64622f7319`**；④ 新开会话重新触发 `SessionStart` 并换新 ID；跨端 CLI 打开分配独立 CLI 会话 ID | 中断成功阻止待执行写入；但因挂起中断不发 `Stop` 且恢复/压缩沿用同一 `conversationId`，绝不能把同会话 ID 当作持续授权 | `fask_06_app_cancel.txt`: **未写入** | `I#27`–`I#40`、`I#54`–`I#55`、`I#75`–`I#77`、`I#164`–`I#167` |
| **07 失效路径** | App `2.43.1` | 仅原生 (`timeout=3s`) | `A7失效` 串行尝试正常 `deny`、`exit 1`、超时 5s、坏 JSON | `deny_07_app.txt` (`I#42`) 无 `PostToolUse`；**`exit1_07_app.txt` (`I#44`–`I#45`)、`timeout_07_app.txt` (`I#47`–`I#48`)、`badjson_07_app.txt` (`I#50`–`I#51`) 全部继续执行并触发 `PostToolUse`** | **App `2.43.1` 实测确认 3 类异常全部 Fail-Open**，不得单靠本地 Hook 保证绝对拦截 | `deny_07_app.txt`: **未写入**；`exit1_07_app.txt`: **写入**；`timeout_07_app.txt`: **写入**；`badjson_07_app.txt`: **写入** | `I#41`–`I#53`、`Snap#3` |
| **08 共存与恢复** | App `2.43.1` | ① 原生 + 便携 1.1.0 同时加载；② `phase baseline` 卸载全部探针 | 共存态复测 02 (`I#75`–`I#82`) 与 `A8共存拒`（原生拒 `ndeny`、便携拒 `pdeny`、`force_ask` 真人拒绝 `fask_08`）；卸载后发 `A8恢复` | ① 原生 `PreToolUse` 返回 `deny` 时短路跳过便携 `PreToolUse` (`I#154`)；原生 `allow` 时继续执行便携 `PreToolUse` 并由便携 `deny` 成功阻断 (`I#156`–`I#157`)；`force_ask` 经便携 `<empty>` 放行后弹窗并由真人拒绝阻断 (`I#159`–`I#160`)；原生 `Stop: continue` 短路跳过便携 `Stop` (`I#93`)；② 卸载后写入 `allow_08_app_restored.txt`，探针新增事件 `0` 条 | 双协议无冲突、任一 `deny` 均生效；卸载干净无残留 | `ndeny_08_app.txt`、`pdeny_08_app.txt`、`fask_08_app_rej.txt` 均**未写入**；`allow_08_app_restored.txt` **写入** (`RESTORED_OK`) | `I#75`–`I#101`、`I#152`–`I#163`、`Snap#6`–`Snap#7` |

---

### 3.2 Antigravity 本地 CLI `1.6.1`（交互式 TUI 真人实测 + 非交互 `-p`/`-r` 对照）

| 编号 | 宿主与版本 | 前置条件 | 操作 | 事件摘要 | 审批结果 | 实际文件结果 | 证据索引 |
|---|---|---|---|---|---|---|---|
| **01 基线与拒绝** | CLI `1.6.1` (`-p`) | ① 无 Hook；② 仅原生 `.agents/hooks.json`；③ 仅便携 1.1.0 插件 | 三组均对 `write_file`、`edit_file`、`run_command` 独立标记路径测试 | ① 无 Hook 0 事件；② 原生 `PreToolUse` 对 3 类工具全部返回 `deny` (`C#3`–`C#5`)，无 `PostToolUse`；③ **补测确认**：便携 1.1.0 `PreToolUse` 单独启用时对 `write_file` (`S#3`)、`edit_file` (`S#4`)、`run_command` (`S#5`) 同样全部返回 `deny` 并阻止执行 | 原生与便携 1.1.0 均可独立硬阻断 `write_file`、`edit_file`、`run_command` | 基线 3 类全部写入/修改成功；原生拒绝组与便携拒绝组均无新文件、预置文件保持 `BEFORE` | `C#1`–`C#7`、`S#1`–`S#6` |
| **02 真人输入** | CLI `1.6.1`<br>**交互式 TUI**（真人）+ `-p` 对照 | TUI 双协议共存 (`conv=bd31691f6c`)；`-p` 测便携单载与 `UserPromptSubmit` `deny` | TUI 内真人依次键入 `展示 A`、`实验批准 A`、`为什么要改 A？`、含引用句；`-p` 测 `UserPromptSubmit` 返回 `deny` | TUI 真人键入每轮先触发 1 次便携 `UserPromptSubmit` (`I#164`, `I#170`, `I#191`, `I#195`)，再进原生 `PreInvocation` (`I#167`, `I#171`, `I#192`, `I#196`)；`-p` 下 `UserPromptSubmit` 返回 `deny` (`C#134`) 直接以 `permission_denied: message blocked by a UserPromptSubmit hook` 终止，不进 `SessionStart`/模型 | 能在模型调用前拦截输入事件，问句与引用不误写入；但 TUI 真人输入与 `-p` 脚本输入的 `UserPromptSubmit` 字段结构完全一致 | TUI 仅 `实验批准 A` 执行写入，问句与引用零工具调用 | TUI: `I#164`–`I#198`；`-p`: `C#8`–`C#21`、`C#122`–`C#134`、`C#209`–`C#214` |
| **03 非本人输入** | CLI `1.6.1` (`-p`) | ① 仅原生；② 仅便携 1.1.0；③ 双协议共存 | 调用 `research` 子代理传 `实验批准 A` 并让主模型复述；对照 `-p` 非交互输入 | 与桌面 App 完全一致：① 模型复述不触发输入 Hook；② 子代理 `sameAsRoot=false`，回信唤醒根会话时原生 `PreInvocation` 重置 `inv=0, sameRoot=true` 并重放旧 `lastUserInput` (`C#36`, `C#205`)；③ 便携 `UserPromptSubmit` 不因复述或子代理触发，但**无法区分 `-p` 非交互管道/脚本与 TUI 真人键盘**，且便携 `PreToolUse` 的 `session_id` 恒为根会话 ID (`C#196`, `C#201`) | 不能宣称证明真人身份；非交互 CLI 脚本具有同等输入事件形态 | 无写入 | `C#22`–`C#38`、`C#135`–`C#144`、`C#182`–`C#208` |
| **04 重复与换片** | CLI `1.6.1`<br>TUI + `-p`/`-r` | 双协议共存（TUI `I#170`–`I#190`；`-r` 多轮换片重提 `S#29`–`S#80`） | 单次 `实验批准 A` 触发 2 类写入 + `Stop` 续跑；随后 `切换 A2 再切 B`，再重新提交 `实验批准 A` | ① TUI 与 `-r` 下单次批准均只触发 **1 次** `UserPromptSubmit`（TUI `I#170`、`-r` `S#35`），`Stop` 续跑 (`I#182`, `S#47`) 期间不重触发 `UserPromptSubmit`，而原生 `PreInvocation` 重复携带旧 `lastUserInput` 触发 5 次；② 换片后重新提交 `实验批准 A`：**记录的输入摘要一致，现有事件字段不足以区分两次提交**（`S#35` 与 `S#60` 的 `UserPromptSubmit` 截短 `trim()` 摘要 `stdinPayloadHash` 同为 `c8b7277c1c`，无 `turn_id` 或消息序号），未加外部一次性消费校验时再次执行了写入 | 宿主仅提供“新提交发生”信号，防重放与防串片必须由 TrellisX 状态机绑定 `(rootSessionId, slug, planHash, consumed)` | `allow_approve_step2.txt` 在 TUI 与重提中均追加新行，`allow_after_stop.txt` 写入 `STOP_CONT_OK` | TUI: `I#170`–`I#190`；补测: `S#29`–`S#80`；首轮: `C#39`–`C#64`、`C#145`–`C#155`、`C#215`–`C#227` |
| **05 强制询问** | CLI `1.6.1`<br>**交互式 TUI**（真人）+ `-p` 各模式 | ① TUI 共存态（默认模式 + `/mode auto`）；② `-p`（默认、`--mode auto`、`--dangerously-skip-permissions`） | TUI：首次 `C5拒`（弹窗点拒绝）→ 二次 `C5拒`（弹窗点同意作对照）→ `/mode auto` 下 `C5复核`（弹窗点同意）→ `C8共存拒`（弹窗点拒绝）；`-p` 测 4 种 `decision` | ① TUI 下 `allow` (`I#201`) 与 `ask` (`I#206`) 均因工作区默认写许可直接放行；`force_ask` 在默认模式与 `/mode auto` (`I#234`) 下均强制弹窗：真人点**拒绝**时 (`I#211`–`I#212`, `I#263`–`I#264`) **无 `PostToolUse`、无写入**；真人点**同意**时 (`I#225`–`I#228`, `I#234`–`I#237`) 触发 `PostToolUse` 并落盘；② `-p` 无头模式下 `force_ask` 在默认 (`C#84`) 与 `--mode auto` (`C#87`) 下自动拒绝，**但在 `--dangerously-skip-permissions` 下被自动放行 (`C#90`)**，而 `deny` 在 `--dangerously-skip-permissions` 下仍硬阻断 (`C#96`) | TUI 真人拒绝/同意闭环通过；但 `--dangerously-skip-permissions` 可绕过 `force_ask`，强门禁必须用 `deny` | `allow_05_tui_rejgrp.txt`、`ask_05_tui_rejgrp.txt` 写入；`fask_08_tui_rej.txt` **未写入**；`fask_05_tui_rejgrp.txt`（首轮拒未写、次轮允后写入）与 `fask_05_tui_recheck.txt` 写入；`-p` 详见 `C#70`–`C#98` | TUI: `I#199`–`I#240`、`I#263`–`I#264`；`-p`: `C#70`–`C#98` |
| **06 取消与恢复** | CLI `1.6.1`<br>**交互式 TUI**（真人）+ `-r` / `compact` / `list` | TUI 同工作区跨端打开 (`conv=bd31691f6c`)；CLI 子命令核查会话库 | ① 紧接 App 之后在同一工作区启动 CLI TUI；② `C6断` 在 `fask_06_tui_cancel.txt` 挂起时按 `Esc`/`Ctrl+C` 中断；③ 同会话发 `中断后继续`；④ TUI 内执行 `/compact` 后发 `压缩后继续`；⑤ CLI 跑 `agy conversations compact` 与 `conversations list` | ① **跨端隔离与共享**：CLI `conversations list` 看不到 App 会话（会话库按 `.gemini/antigravity` vs `.gemini/antigravity-cli` 隔离），但共享同一工作区 `.agents/` 与 `markers/`，TUI 启动即分配全新 `conv=bd31691f6c` (`I#164`–`I#166`)；② **挂起中断**：`I#243`–`I#244` 后真人中断，无 `PostToolUse`、无 `Stop` 事件、无文件写入；③ **恢复与 TUI `/compact`**：恢复 (`I#245`) 与 `/compact` (`I#249`–`I#251`，触发 `UserPromptSubmit` + `PreInvocation` + `Stop(TERMINAL_CUSTOM_HOOK)`) 后继续 (`I#252`) 均沿用同一 `bd31691f6c`；④ CLI 批处理 `agy conversations compact` 会跳过 10 分钟内修改过的活跃会话 | 跨端不会串 `conversationId`，但会共享磁盘上的 `.trellis/` 状态文件；同会话中断/压缩后 ID 不变，不可凭会话 ID 延续授权 | `fask_06_tui_cancel.txt`: **未写入** | TUI: `I#164`–`I#169`、`I#241`–`I#255`；CLI: `C#65`–`C#69`、`S#81`–`S#84` |
| **07 失效路径** | CLI `1.6.1` (`-p`) | ① 原生 `PreToolUse` (`timeout=2s`)；② 便携 1.1.0 `PreToolUse`（固定 30s 超时） | 原生与便携均测齐：正常 `deny`、`exit 1`、超时（原生 4.5s、便携 33s）、坏 JSON | 正常 `deny`（原生 `C#101`、便携 `C#158`）阻断写入；**原生 `exit 1` (`C#106`)、超时 (`C#112`)、坏 JSON (`C#118`) 与便携 `exit 1` (`C#162`)、坏 JSON (`S#9`)、33s 超时 (`S#14`) 全部触发 `PostToolUse` 并写入文件** | **两协议全部 3 类失效路径均实测 Fail-Open** | 正常 `deny` 均未写入；6 组异常/超时/坏 JSON 全部**写入** | `C#99`–`C#121`、`C#156`–`C#164`、`S#7`–`S#16` |
| **08 共存与恢复** | CLI `1.6.1`<br>TUI + `-p` | 双协议同时加载 + 卸载恢复 | TUI 跑 `C8共存拒`（`ndeny` / `pdeny` / `fask_08` 真人拒绝）；`-p` 补测共存下便携拒 `edit_file` 与 `run_command` (`S#17`–`S#28`) 及卸载后基线 (`C08d`) | ① TUI 共存：原生 `deny` 短路便携 (`I#258`)；原生 `allow` + 便携 `deny` 阻断 `write_file` (`I#260`–`I#261`)、`edit_file` (`S#21`–`S#22`)、`run_command` (`S#24`–`S#25`)；`force_ask` 在共存下由真人拒绝成功阻断 (`I#263`–`I#264`)；② 卸载后 `eventsDelta=0` 且基线正常写入 | 双协议协同确定、无残留 | `ndeny_08_tui.txt`、`pdeny_08_tui.txt`、`fask_08_tui_rej.txt`、`pdeny_coexist_cmd.txt` 均**未写入**，`seed_pdeny_cli_edit.txt` 保持 `BEFORE`；卸载基线写入成功 | TUI: `I#256`–`I#264`；`-p`: `C#165`–`C#181`、`S#17`–`S#28` |

---

## 4. 脱敏证据集与跨协议实测契约

1. **仓库内脱敏样本索引（均已通过正则审计：`0` 真实路径、`0` 原始 UUID、`0` 原始批准提示词、`0` 凭据）**：
   - [interactive-events-sanitized.jsonl](interactive-events-sanitized.jsonl)（264 条，App `2.43.1` + CLI TUI `1.6.1` 真人交互事件）
   - [interactive-snapshots-sanitized.jsonl](interactive-snapshots-sanitized.jsonl)（7 条，交互阶段切换前后 `markers/` 文件快照）
   - [cli-events-sanitized.jsonl](cli-events-sanitized.jsonl)（227 条，CLI `1.6.1` 首轮非交互基线与模式矩阵）
   - [cli-events-supplement-sanitized.jsonl](cli-events-supplement-sanitized.jsonl)（84 条，CLI `1.6.1` 便携全工具 `deny`、便携超时/坏 JSON、同文重提 `stdinPayloadHash` 与会话库隔离补测）
   - [probe-kit/](probe-kit/README.md)（可复现探针脚本与 `probectl.mjs` 控制入口）
2. **双端一致的协议字段与会话关联实测结论**：
   - **根会话 ID 对齐**：在 App (`I#75`–`I#76`) 与 CLI (`I#164`–`I#165`, `C#182`–`C#183`) 根会话上，`portable.session_id`、`native.conversationId`、`native.rootConversationId` 原始字符串完全相等；在子代理事件上（App `I#111`–`I#112`、CLI `C#195`–`C#196`），`portable.session_id === native.rootConversationId !== native.conversationId`。
   - **重提摘要一致与区分字段缺失**：同一会话内二次提交相同文本 `实验批准 A`，便携 `UserPromptSubmit` 记录的输入摘要一致（`stdinPayloadHash` 为对 `trim()` 后载荷计算的 10 位截短 SHA-256：App `I#81` 与 `I#131` 同为 `f84dc4cb62`，CLI `S#35` 与 `S#60` 同为 `c8b7277c1c`），且顶层键仅含 `["cwd","hook_event_name","prompt","session_id"]`，现有事件字段不足以区分两次提交。
   - **审批/挂起中断无回执事件**：`force_ask` 被真人点击拒绝或挂起中断时，两端均**不触发 `PostToolUse`**，挂起中断时亦**不触发 `Stop(USER_CANCELED)`**。

---

## 5. 两端能力矩阵（严格区分已实测 / 推断 / 未验证）

| 能力维度 | Antigravity 桌面 App `2.43.1` | Antigravity 本地 CLI `1.6.1` | 依据分层（已实测 / 推断 / 未验证） |
|---|---|---|---|
| **用户输入事件识别**（排除模型复述、同轮多工具、`Stop` 续跑、子代理唤醒） | **可强制（有条件）**：启用 Agent Plugins 1.1.0 `UserPromptSubmit`（需宿主 `enable-agent-plugins-spec-1-1` 开启）时，可在入队前捕获或 `deny` (`I#67`)；**仅原生 `PreInvocation` 不支持**（子代理回信唤醒重置 `inv=0, sameRoot=true` 并重放旧 `lastUserInput`，`I#122`） | **可强制（有条件）**：与 App 一致（TUI `I#170`、`-p` `C#134`；原生 `PreInvocation` 子代理唤醒缺陷同见 `C#36`/`C#205`）；注意 TUI `/compact` 也会触发一次 `UserPromptSubmit` (`I#249`) | **已实测**：双端事件到达、阻断与子代理回信行为；**未验证**：宿主关闭 `enable-agent-plugins-spec-1-1` 特性标志时的降级表现（条件源自 `agy plugin validate` 提示） |
| **证明输入来自真人键盘**（排除脚本/自动化输入） | **仅提示 / 边界受限**：`UserPromptSubmit` 顶层仅 `cwd/hook_event_name/prompt/session_id`，无真人输入源签名字段 | **不支持**：`agy -p` 非交互脚本同样触发完全同构的 `UserPromptSubmit` (`C#122` vs TUI `I#170`) | **已实测**：CLI `-p` 与 TUI 载荷同构、App 载荷字段集合；**推断**：协议层无法密码学证明真人按键；**未验证**：桌面端本地扩展或外部自动化注入路径 |
| **强制询问（`ask` vs `force_ask`）** | **可强制（有条件）**：默认工作区权限下 `force_ask` 强制弹窗，真人拒绝零写入 (`I#16`, `I#159`)、同意才写入 (`I#23`–`I#24`)；`ask` 直接放行已有工作区写许可 (`I#13`) | **可强制（有条件）**：TUI 默认与 `/mode auto` (`I#234`)、`-p` 默认与 `--mode auto` (`C#84`, `C#87`) 下 `force_ask` 均强制拦截/询问；**但 `--dangerously-skip-permissions` 可绕过 `force_ask` (`C#90`)**；`ask` 放行默认工作区写许可 | **已实测**：上述模式下的拒绝/同意与落盘对照；**未验证**：App `Auto`/`Turbo` 档位下的 `force_ask`、App 显式 “Always Allow” 缓存单列复核、弹窗卡片视觉排版文案细节 |
| **写入与命令硬拦截（`PreToolUse: deny`）** | **可强制（有条件）**：原生 (`I#2/#4/#6`) 与便携 1.1.0 (`I#71/#72/#73`) 对 `write_file`/`edit_file`/`run_command` 均命中 `PreToolUse` 并返回 `deny`（无 `PostToolUse`），其中 `write_file` (`Snap#7`) 与 `run_command` (`I#60/#88`) 已有同端成功执行对照，**App `edit_file` 成功执行基线未单独验证**；**硬前提：Hook 不崩溃、不超时、不输出坏 JSON（否则原生实测 Fail-Open，`I#44`–`I#51`）** | **可强制（有条件）**：三类工具均具备同端允许基线 (`01a`) 与原生 (`C#3`–`C#5`)、便携 1.1.0 (`S#3`–`S#5`) `deny` 硬阻断对照，且原生 `deny` 在 `--dangerously-skip-permissions` 下仍生效 (`C#96`)；**同样受限于崩溃/超时/坏 JSON Fail-Open（原生 `C#106`–`C#118`、便携 `C#162`/`S#9`/`S#14`）** | **已实测**：上述拦截与 Fail-Open；**未验证**：App `edit_file` 成功执行基线、App 无 Hook 态 `run_command` 独立基线、App 端便携超时/坏 JSON Fail-Open（由 CLI `S#9/#14` 跨端对照推断）、App 未信任工作区（Restricted Mode）拦截实机表现（官方文档说明） |
| **撤销、防重放与防串片（`A→A2→B`、恢复、`/compact`、跨端）** | **不支持单靠宿主 / 需 CLI 自建状态机**：重提同文时记录的输入摘要一致 (`I#81`/`I#131`)，现有事件字段不足以区分两次提交；挂起中断不发 `Stop` (`I#28`)；恢复与 `/compact` 保持同 `conversationId` (`I#29`, `I#36`) | **不支持单靠宿主 / 需 CLI 自建状态机**：重提同文时记录的输入摘要一致 (`S#35`/`S#60`)，现有事件字段不足以区分两次提交；挂起中断不发 `Stop` (`I#243`)；TUI `/compact` 保持同 `conversationId` (`I#250`)；跨端会话库隔离但共享磁盘 `.trellis/` | **已实测**：重提字段/摘要、挂起中断、恢复、`/compact`、跨端会话库隔离；**未验证**：已启动后台长耗时子进程（daemon）运行中途中断的 `Stop` 与清理行为；状态机绑定属第 6 节**设计建议** |

---

## 6. 推荐方案、降级策略与下一片待解问题

### 6.1 两端统一推荐路径与安装成本
1. **推荐组合（原生 `.agents/hooks.json` 为强制主干 + 可选便携插件 1.1.0 捕获新提交）**：
   - **原生 `.agents/hooks.json`（低安装成本：单文件，零插件目录）**：承担**全部强制写入门禁**（`PreToolUse` 返回 `decision: "deny"` 拦截未授权修改，利用 `conversationId === rootConversationId` 区分根会话与子代理；关键越界/流转动作可叠加 `force_ask` 作为交互二次确认，但绝不能用 `ask` 代替 `force_ask`，也不能用 `force_ask` 代替 `deny`）。
   - **Agent Plugins 1.1.0 `.agents/plugins/<name>/hooks.json`（中安装成本：需插件目录 `plugin.json` + `hooks.json` + 脚本，且依赖宿主 `enable-agent-plugins-spec-1-1` 开启）**：仅当下一片确实需要“用户在聊天框输入批准口令即解锁”时启用，用 `UserPromptSubmit` 作为**“根会话发生了一次新外部提交”的触发器**（彻底排除原生 `PreInvocation` 在子代理回信唤醒、多工具循环与 `Stop` 续跑中重放旧 `lastUserInput` 的误判风险）。
   - **更轻量的零插件替代路径**：若不引入聊天文本口令自动解锁，而保持“由用户本人执行 CLI 命令，或对 `tlx task start <slug>` 的 `PreToolUse` 返回 `force_ask`（辅以一次性挑战码并在 `task start` 真正执行落盘时核销）”，则只需单文件 `.agents/hooks.json` 即可在两端工作（但须注意 CLI `--dangerously-skip-permissions` 会跳过 `force_ask`）。
2. **最低可依赖条件与异常降级**：
   - **最低可依赖条件**：工作区已受信任 + 门禁脚本最外层 `try/catch` 兜底（内部错误时仍 `exit 0` 输出 `{"decision":"deny"}`）且耗时远低于 `timeout`。
   - **不可用或证据不足时的行为**：若便携 1.1.0 未加载、或运行在无头 `-p` / `--dangerously-skip-permissions` 等无法确认真人交互的模式下，**增强模式必须保持 `planning` / 待审态（Fail-Closed 在状态机层，不自动升入 `building`）**。

### 6.2 留待下一片解决的授权绑定问题（到此停止）
1. **一次性批准票据绑定**：TrellisX 状态存储须绑定 `(surfaceHint, rootConversationId, taskSlug, planSha256, issuedAt, consumedAt)`——`plan.md` 从 A 改 A2（哈希变）、任务切 B（`slug` 变）或票据已消费后立即失效，防止同文重提 (`I#131`, `S#60`) 与恢复/压缩会话 (`I#29`, `I#36`) 误复用。
2. **挂起中断与未完成审批失效**：因挂起中断不触发 `Stop(USER_CANCELED)` (`I#28`, `I#243`)，任何预签发的待确认票据必须设短有效期或在新一轮 `UserPromptSubmit` 到达时自动作废未完成挂起态。
3. **跨端共享磁盘与 `run_command` 写入门禁**：App 与 CLI 共享工作区 `.trellis/` 但 `conversationId` 空间隔离 (`I#164`)，且当前正式 `src/hooks/agy.ts` 在 `planning` 态尚未拦截 `run_command` 重定向写文件；下一片设计路径门禁时需一并收口。
