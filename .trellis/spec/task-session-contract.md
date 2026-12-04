---
covers:
  - src/core/task.ts
  - src/core/session.ts
---
# Task & Session 状态契约

## 持久化状态机（仅 3 态）
- `task.json.status` 仅允许：`planning` | `building` | `archived`。
- `createTask()` 记录 `baseCommit`（当前 Git `HEAD`），供多 Commit 任务的 `tlx spec match` / `tlx diff-tests` 作为默认基线。

## 会话指针与 Handoff（`.trellis/.runtime/sessions/<sessionId>.json`）
- `SessionState` 读写与显式状态转移收拢在 `src/core/session.ts`（`src/core/task.ts` 保持兼容 re-export），落盘仍维持单文件 `.trellis/.runtime/sessions/<sessionId>.json`。
- 活跃任务按 `sessionId` 隔离；字段含 `taskDir`、`slug`、`turnSeq`、`freeCycleStartTurn`（默认 `1`，冷启动跨轮门锚点）、`planWrittenTurn`、`lastTurnFingerprint`、`lastInjectedTurn`、`lastInjectedStatusSig`、`unboundHintShown`；`advanceSessionTurn` 在首次无证据时置 `turnSeq=1` (`"init"`)，后续无新用户输入证据绝不自增，且同轮 `"init"` / `"input:<hash>"` 升级至 `"step:<N>"` 仅原地更新指纹（零新增持久化字段）。
- `useTask()` 仅绑定当前会话到已有活跃任务：**禁止**改写 `task.json`（保留原 `status` 与 `startedAt`）；仅在切换到不同任务（含未绑定会话首次绑定）时才将 `planWrittenTurn` 清为 `null`，同会话重复 `use` 同一任务必须保留原 `planWrittenTurn` 防绕过。
- `startTask()` / `tlx task start` 不提供 `--force` 绕过占位符闸门；`isPlanPlaceholderUntouched()` 仅匹配非围栏代码块内的独立整行 `PLAN_PLACEHOLDER_MARKER`，不误伤正文反引号或代码块示例引用。

## 原子归档与同日防冲突
- `archiveTask()` 必须**先 `renameSync` 移动目录**，成功后再将目标 `task.json.status` 置为 `archived`（防 Windows 占锁留下“活跃目录 + archived 状态”半死态）。
- 目标归档目录已存在时自动追加 `-2`、`-3` 后缀，并向 `.trellis/tasks/archive/index.md` 追加 1 行摘要。
- 归档清理引用该任务的会话指针时，必须将 `freeCycleStartTurn` 复位为 `Math.max(1, turnSeq + 1)`，同时锁住归档当轮余下工具调用与下一轮新需求首轮。
