---
covers:
  - src/hooks/agy.ts
---
# Antigravity Hook 协议与隔离契约

## 宿主契约与单源匹配
- `.agent/hooks.json` 的 `PreToolUse.matcher` 由 `src/templates/content.ts` 导出的 `AGY_PRE_TOOL_USE_MATCHER` 唯一定义，必须覆盖 `edit`、`write`、`replace`、`command`、`bash`、`swarm`、`subagent`。
- 任何异常均 Fail-Open（`pre-invocation` 与 `stop` 返回 `{}`，`pre-tool-use` 返回 `{"decision":"allow"}`）。

## 仓库解析优先级（多工作区安全）
- 文件类工具优先从 `toolCall.args` 目标路径向上查找 `.trellis/`；其次 `data.cwd` → `process.cwd()` → `data.workspacePaths[]`。

## 主会话 vs 子代理判定（严禁按 `.git` 文件一刀切）
- `transcript.jsonl` 首行 `USER_INPUT` 正向判定为主会话，并自动清理 `child_sessions.json` 中的误记条目（自愈）；首行超 4 KB 截断时直接对 4 KB 头部字段匹配，保持 O(1) IO。
- 首行 `SYSTEM_MESSAGE` 含 `[Message]` 或 `lastUserInput` 含 `SWARM_DIR=` / `swarm_monitor` / `swarm_narrator` 判定为子代理/Swarm worker。
- `spawn_window` 仅在精确匹配 `invoke_subagent` 或 `swarm(action="add", workspace="inherit")` 时打开（若由子代理/Swarm 协调者二次派发则透传根 `parentId`），绝不响应 `define_subagent` / `manage_subagents`，并在 `child_sessions.json` 记录 `parentId` 供各级子代理继承根会话 `planning` 写锁与回传 `touched` 标记。
- 子代理/Swarm worker 的 `PreInvocation` 保持零注入豁免；在 `PreToolUse` 执行文件写工具时，若 `parentId` 对应父会话处于 `planning`，子代理同样被拦截（仅放行父任务 `research/**` 与仓外路径），且被拒写入不向父会话传播 `touched` 标记。

## 注入去重、闸门与 Shell 桥接
- 轮次指纹从 `transcript.jsonl` 尾部 64 KB 块逆向取最新 `USER_INPUT` `step_index`（退回 `lastUserInput` 哈希）；同轮同状态去重不重复注入。
- 未绑定会话若仓内存在活跃任务，仅每会话注入 1 次 1 行 `tlx task use` 轻提示（`unboundHintShown`），不加锁。
- **冷启动跨轮门（Cold-Start Turn Gate）**：默认启用（`TLX_COLD_START_GATE=0|false|off` 可关闭）。当会话无活跃任务且 `turnSeq <= freeCycleStartTurn` 时进入首轮只读对齐窗口：
  - 主会话与继承父锁的各级子代理/Swarm 均禁止写入仓内非 `.trellis/` 文件（放行 `.trellis/**` 与仓外路径），禁止在冷启动锁定期开启 `workspace: "share" | "branch"` 独立写工作区 Swarm，且被拒写入不传播 `touched` 标记；
  - 对高置信度终端就地写命令（`sed -i`、`perl -i`、`patch`、`git apply|merge|cherry-pick|revert`、PowerShell 写文件 cmdlet、`tee` 写仓内源码、内联脚本写文件、非 `/dev/null` 且非 `.trellis/` 的输出重定向）返回 `deny`，同时放行只读检索命令、`tlx` 命令与 `2>&1` 等 fd 重定向；
  - 拒信明禁命令行/脚本绕过，且当仓内存在 `building` 任务时列出 slug 提示直接 `tlx task use <slug>` 自解锁；
  - 用户输入以 `!go` 开头时在 `PreInvocation` 中将 `freeCycleStartTurn` 压至 `turnSeq - 1` 当轮直通（不影响已有 `planning` 任务的写锁）。
- `tlx task start` 的 slug 解析与 CLI 共享 `parseFlags`（跳过前置 flag）；同轮自批拦截（含单条复合命令串联 `tlx task create` 与 `tlx task start`）不可被 `--force` 绕过；POSIX 桥接必须使用 `export TLX_SESSION_ID='...'; <cmd>` 以兼容复合命令。

## Stop Hook 收尾门禁（O(1) 快路径 + 去重）
- 入口快路径：若 `terminationReason !== "NO_TOOL_CALL"`、`fullyIdle === false`、`continuationActive === true`、为子代理/Swarm worker、本会话未触碰非 `.trellis/` 仓库代码（`touched_sessions.json`）、或当前活跃任务处于 `planning`，直接 O(1) 返回 `{}`（不起 `git`）。
- 子代理/Swarm worker 编辑非 `.trellis/` 仓库文件时自动向 `parentId` 传播 `touched` 标记；主会话执行 `git merge`/`cherry-pick`/`apply` 同样记录 `touched`；仅编辑 `.trellis/**` 或仓外文件不触发标记。
- 仅在检测到标脏 Spec（`checkSpecs`）或高风险测试断言删除（`scanTestDiff`）时返回 `{"decision":"continue","reason":"..."}`（标脏提示仅引导 `tlx spec check` 与按需同步，不直接诱导 `tlx spec ack`）；按 `(sessionId, sha256(stale+riskyTests))` 在 `stop_dedup.json` 去重，同一状态每会话最多提醒 1 次。
