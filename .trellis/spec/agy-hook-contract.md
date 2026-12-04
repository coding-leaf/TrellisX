---
covers:
  - src/hooks/*.ts
---
# Antigravity Hook 协议与隔离契约

## 宿主契约与单源匹配
- `.agents/hooks.json`（老仓兼容 `.agent/hooks.json`）的 `PreToolUse.matcher` 由纯策略模块 `src/hooks/agy-guard.ts` 导出的 `AGY_PRE_TOOL_USE_MATCHER` 唯一定义（`src/templates/content.ts` 兼容 re-export），必须覆盖 `edit`、`write`、`replace`、`create`、`delete`、`patch`、`command`、`bash`、`swarm`、`subagent`、`run_workflow`。
- 模块分层保持严格无环 DAG（`task.ts -> content.ts -> agy-guard.ts -> shell.ts`）：`agy-guard.ts` 严禁反向依赖 `src/core/task.ts`，动态任务快照由门面 `src/hooks/agy.ts` 注入。
- 任何异常均 Fail-Open（`pre-invocation` 与 `stop` 返回 `{}`，`pre-tool-use` 返回 `{"decision":"allow"}`）。

## 仓库解析优先级（多工作区安全）
- 文件类工具优先从 `toolCall.args` 目标路径向上查找 `.trellis/`；其次按 `data.cwd` → `data.workspacePaths[]`（均为空时回退 `process.cwd()`）。`PreInvocation` 与 `Stop` 按去重后的全部工作区 `.trellis/` 仓库根依次处理。

## 主会话 vs 子代理判定（严禁按 `.git` 文件一刀切）
- `transcript.jsonl` 首行 `USER_INPUT` 正向判定为主会话，并自动清理 `child_sessions.json` 中的误记条目（自愈）；首行超 4 KB 截断时直接对 4 KB 头部字段匹配，保持 O(1) IO。
- 首行 `SYSTEM_MESSAGE` 含 `[Message]` 或 `lastUserInput` 含 `SWARM_DIR=` / `swarm_monitor` / `swarm_narrator` 判定为子代理/Swarm worker。
- `spawn_window` 仅在精确匹配 `invoke_subagent(workspace/Workspace="inherit" 或省略)` 或 `swarm(action="add", workspace="inherit")` 时打开（若由子代理/Swarm 协调者二次派发则透传根 `parentId`），绝不响应 `define_subagent` / `manage_subagents` 或 `share`/`branch` 隔离工作区，并在 `child_sessions.json` 记录 `parentId` 供各级子代理继承根会话写锁与回传 `touched` 标记。
- 子代理/Swarm worker 的 `PreInvocation` 保持零注入豁免；在 `PreToolUse` 时与主会话共用统一 `WriteGuard`，若 `parentId` 对应父会话处于 `planning`，子代理的文件写、Shell 写、`run_workflow` 与 `share`/`branch` 隔离工作区同样被拦截（仅放行父任务 `research/**` 与仓外路径），且被拒写入不向父会话传播 `touched` 标记；任意阶段均禁止子代理/Swarm 执行 `tlx task create|use|start|archive`（放行只读 `list`/`current` 与 `spec`/`diff-tests`）。

## 注入去重、统一写闸门与 Shell 桥接
- 轮次指纹从 `transcript.jsonl` 尾部 64 KB 块逆向取最新 `USER_INPUT` `step_index`（退回 `lastUserInput` 哈希，无证据返回 `null` 而非递增 `seq:`）；同轮 `init`/`input:<hash>` 升级至 `step:` 仅原地更新指纹不自增 `turnSeq`，无新用户输入证据时绝不自增；同轮同状态去重不重复注入。
- 未绑定会话若仓内存在活跃任务，仅每会话注入 1 次 1 行 `tlx task use` 轻提示（`unboundHintShown`），不加锁。
- **统一写闸门（`WriteGuard`：冷启动跨轮门 + `planning` 写锁）**：
  - **冷启动门**：默认启用（`TLX_COLD_START_GATE=0|false|off` 可关闭）。无活跃任务且 `turnSeq <= freeCycleStartTurn` 时进入首轮只读对齐窗口（白名单仅 `.trellis/**` 与仓外路径）；首句 `!go` 在 `PreInvocation` 将 `freeCycleStartTurn` 压至 `turnSeq - 1` 当轮直通（不影响 `planning` 写锁）；仓内存在 `building` 任务时在拒信中提示 `tlx task use <slug>`。跨仓编辑且目标仓该会话尚未初始化（`turnSeq === 0`）时，回退读取主工作区同 `sessionId` 的冷启动轮次；主工作区无 `.trellis/` 时回退检查 `!go` 或 `transcript.jsonl` 最新 `USER_INPUT` 的 `step_index > 0`（目标仓自身 `planning` 任务锁仍正常生效）。
  - **`planning` 写锁**：主会话白名单为 `<task>/**` 与 `.trellis/.runtime/**`（及仓外路径），子代理白名单为 `<task>/research/**`（及仓外路径）；主/子相对路径统一按 `baseCwd` 解析。
  - **多通道原子拦截**：文件写（含 `create`/`delete`/`patch`，锁定期缺路径默认 `deny`）、`run_workflow`（锁定期 `deny`）、Shell 命令、隔离工作区（`swarm(action="add")` 与 `invoke_subagent` 兼容 `workspace ?? Workspace` 的 `share | branch`）均受 `WriteGuard` 约束；复合 Shell 命令先完整提取全部显式目标与不透明就地写命令（`sed -i`、`perl -i`、`patch`、`git apply|merge|cherry-pick|revert`、PowerShell 无路径写 cmdlet、内联脚本写文件），放行仓外路径与 `/dev/null` / `2>&1`，任一仓内目标越界或命中不透明写则整条 `deny`；仅当整条命令放行且主会话命中 `<task>/plan.md` 时才更新 `planWrittenTurn`。
- `tlx task start` 的 slug 解析与 CLI 共享 `parseFlags`（跳过前置 flag）；同轮自批拦截（含单条复合命令串联 `tlx task create` 与 `tlx task start`，或同条命令先写 `plan.md` 再 `tlx task start`）优先于 `WriteGuard` Shell 拒信且不可被 `--force` 绕过；POSIX 桥接必须使用 `export TLX_SESSION_ID='...'; <cmd>` 以兼容复合命令。

## Stop Hook 收尾门禁（O(1) 快路径 + 去重）
- 入口快路径：若 `terminationReason !== "NO_TOOL_CALL"`、`fullyIdle === false`、`continuationActive === true`、为子代理/Swarm worker、本会话未触碰非 `.trellis/` 仓库代码（`touched_sessions.json`）、或当前活跃任务处于 `planning`，直接 O(1) 返回 `{}`（不起 `git`）。
- 子代理/Swarm worker 编辑非 `.trellis/` 仓库文件或执行 `git merge`/`cherry-pick`/`apply`/`revert` 时自动向 `parentId` 传播 `touched` 标记；主会话执行上述文件编辑或 git 变更命令同样记录 `touched`；仅编辑 `.trellis/**` 或仓外文件不触发标记。
- 仅在检测到标脏 Spec（`checkSpecs`）或高风险测试断言删除（`scanTestDiff`）时返回 `{"decision":"continue","reason":"..."}`（标脏提示仅引导 `tlx spec check` 与按需同步，不直接诱导 `tlx spec ack`）；按 `(sessionId, sha256(stale+riskyTests))` 在 `stop_dedup.json` 去重，同一状态每会话最多提醒 1 次。
