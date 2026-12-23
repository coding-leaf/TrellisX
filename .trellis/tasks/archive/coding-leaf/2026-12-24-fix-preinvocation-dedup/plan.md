# Plan: 收口 PreInvocation 阶段去重与子代理豁免

## 本片目标与改动（仅 1 个可独立验证的最小闭环）
消除 Antigravity `PreInvocation` Hook 的两类误导性重复注入（已绑定任务按轮刷屏 / 同轮 CLI+Hook 双打，以及子代理/Swarm worker 被误当新对话注入接力提醒并写垃圾 session 文件），同时保持 Hook 极薄、零宿主私有日志嗅探、未绑定/子代理路径 O(1) 不扫盘：

1. **统一阶段签名并在绑定时预置（`src/core/session.ts`、`src/core/task.ts`）**：
   - 新增共享契约函数 `buildStatusSig(slug: string, status: string): string`（格式 `${slug}:${status}`，参数用 `string` 或本地类型，**严禁** `session.ts` 反向 `import type` 引用 `task.ts` 以守住 DAG 无环不变量）；移除死函数 `computeInputFingerprint` 及未使用的 `node:crypto` 导入。
   - `bindSessionToTask(repoRoot, sessionId, taskRelDir, slug, status?)` 接收可选 `status`：当 `status === "planning" || status === "building"` 时，直接预置 `lastInjectedStatusSig = buildStatusSig(slug, status)`；否则置 `null`。
   - `createTask`、`useTask`、`startTask` 调用 `bindSessionToTask` 时传入当前任务 `status`（且 `startTask` 仅在通过占位符与切片门禁、落盘 `building` 后才调用，门禁拦截失败时保持原 `planning` 签名不被污染）。
2. **补齐 CLI `planning` 期编辑范围提示（`src/cli.ts`）**：
   - `task create` 与 `task use`（`planning` 态）在既有 stdout 句末追加 ` Only ${relDir}/** may be edited now.`（保留既有前缀与句号，零破坏 `test/init.test.ts`），确保 Hook 不再同轮双打后模型仍能第一时间看到规划期编辑范围约束（同时惠及非 AGY 宿主）。
3. **收口 `PreInvocation` 去重、O(1) 短路与子代理纯 stdin 过滤（`src/hooks/agy.ts`）**：
   - **O(1) 未绑定短路**：对齐 `handleStop`，将 `const active = resolveActiveTask(...)` 改为 `const active = sess.taskDir ? resolveActiveTask(repoRoot, undefined, sessionId) : null;`，避免子代理与未绑定工具循环在进入门控前全量扫描 `.trellis/tasks/`。
   - **已绑定任务**：将 `sig` 从 `${slug}:${status}:${inputHash}` 改为 `buildStatusSig(active.record.slug, active.record.status)`；仅当外部/跨会话修改了 `task.json` 状态或旧签名不匹配时补注 1 次，之后同阶段无论用户输入如何变化均零重注。
   - **未绑定接力提醒**：在 `if (!active)` 内先保留 `clearSessionStatusSig(sess)`，再新增纯 stdin 门控 `canEmitUnboundHint(data)`，仅在同时满足以下条件时才扫描活跃任务、落盘 `unboundHintShown` 并注入 1 行接力提示（不满足时直接早退，**零扫盘、零磁盘写、不生成垃圾 session 文件**）：
     - `invocationNum` 未传或为 `0`（遵照 `hooks.md` 将轮次级提示门控在 `invocationNum == 0`，杜绝工具循环中途误注入）；
     - `initialNumSteps` 兼容 proto3 `protojson` 零值省略：显式传入 `<= 0` 时跳过；若 `hookEventName === "PreInvocation"` 且 `initialNumSteps === undefined` 同样按省略的 `0` 跳过（真实人类首轮已有 `USER_INPUT`，`initialNumSteps >= 1` 必非零序列化）；
     - `lastUserInput` 经 `trim()` 后非空，且不匹配 `/^\[Message\]\s+(?:timestamp=|sender=)/`、`/\bSWARM_DIR=\S+/`、`/\bload\s+the\s+swarm_(?:monitor|narrator)\s+skill\b/i`（覆盖官方小写 `load the swarm_narrator skill`，同时避免误杀粘贴普通日志或讨论环境变量的人类首轮输入）。
4. **单测迁移与仓内运行时同步（`test/task.test.ts`、`test/agy-hook.test.ts`、`.trellis/bin/`）**：
   - `test/task.test.ts`：将 `useTask` 断言从 `lastInjectedStatusSig === null` 迁移为精确值（`"handoff-demo:planning"` / `"handoff-demo:building"`），补充 `createTask` / `startTask` 预置、`startTask` 门禁失败不污染签名、`bindSessionToTask` 传 `undefined` / `"archived"` 置 `null` 及 `archiveTask` 清空断言。
   - `test/agy-hook.test.ts`：覆盖同会话 `create/use/start` 零双打、跨会话/外部状态跃迁补注 1 次后多轮不同输入零重注、子代理/Swarm 各形态（空 `lastUserInput`、`initialNumSteps === 0`、`hookEventName: "PreInvocation"` 省略 `initialNumSteps`、`invocationNum > 0`、`[Message] timestamp=...`、`load the swarm_narrator skill`、`SWARM_DIR=/tmp/x`）既不注入也不落盘 session 文件，以及正常人类粘贴 `[Message] connection closed` / 讨论 `SWARM_DIR=` 不误杀；多工作区与 `hooks.json` 子进程 e2e **同时保留非空 `injectSteps` 正向断言**（未绑定人类首轮接力 + 跨会话状态跃迁补注）与同会话零双打断言，防 fail-open `{}` 假绿。
   - 构建并运行 `node dist/cli.js init --bin-only` 同步 `.trellis/bin/`。
- **留待后续切片**：无

## 不动区与风险
- **不动区**：`src/hooks/agy.ts` 中的 `PreToolUse`（`planning` 文件写锁 / `swarm` 门禁 / `TLX_SESSION_ID` 桥接）与 `Stop` 审计逻辑、`.agents/hooks.json`、`src/core/spec.ts`、`src/core/diff-tests.ts`、`AGENTS.md`、内置 Skill 均不改动；严守零运行时依赖与不读取宿主 `transcript.jsonl` 边界。
- **已知预期 `diff-tests` 变更**：
  - `test/task.test.ts` 中 `useTask` 既有断言由 `null` 升级为 `"handoff-demo:planning"` / `"handoff-demo:building"`（契约演进的等价强化迁移）。
  - `test/agy-hook.test.ts` 中 `PreInvocation` 测试（含多工作区与 subprocess e2e）按新契约重写断言，并严格保留原 `in next turn` 负断言、`building` 2 行格式、跨用户隔离、旧版 session JSON 兼容、20 条指纹上限及非空 `injectSteps` 正向验证，验收时对照 `diff-tests` 逐项核实无断言削弱。
- **已知边界风险**：若用户在本会话执行 `/compact` 压缩上下文，因 Hook 坚持不嗅探宿主私有日志，同阶段不会自动重注（由 `AGENTS.md` 路由 + `PreToolUse` 写锁/Swarm 门 + `Stop` 审计兜底）。

## 验证方式
1. `pnpm run build && node dist/cli.js init --bin-only && pnpm run check`：类型检查、构建、全部单元测试（含 `.trellis/bin/` 同步、零依赖、DAG 无环分层、`AGENTS.md <= 600B` 等全部仓内不变量）全绿。
2. `node .trellis/bin/cli.js diff-tests`：核实仅计划内测试契约演进，无无关断言削弱；随后由独立只读子代理执行 `tlx-verify` 验收。

## 关键文件与接力
- **关键文件**：`src/core/session.ts`、`src/core/task.ts`、`src/cli.ts`、`src/hooks/agy.ts`、`test/task.test.ts`、`test/agy-hook.test.ts`、`.trellis/bin/`
- **决策与理由**：
  - **已绑定任务去重**：选“按 `slug:status` 去重并在 `create/use/start` 预置签名 + CLI `planning` 态补齐编辑范围尾句”，弃选“保留 `lastUserInput` 指纹按轮刷屏”与“Hook 每阶段仍同轮二次兜底”（消除同任务多轮刷屏及同轮双打，同时避免丢掉规划期编辑范围提示）。若后续实测发现长对话 `/compact` 后高频忘掉阶段且现有门禁兜底不足，再重评是否增加轻量重锚机制。
  - **子代理/Swarm 豁免**：选“O(1) 短路 + 纯官方 `PreInvocation` stdin 过滤（`invocationNum == 0`、`initialNumSteps > 0` 含 protojson 零值省略防护、`lastUserInput` 非空且不命中精确子代理/Swarm 正则）”，弃选“恢复抽读 `transcriptPath` 首行”（坚守零宿主私有日志嗅探与零额外 I/O 边界；经 `pulsehub` 52 个会话及刚派出的审查子代理本身实证复现）。若后续宿主改为在子代理 `PreInvocation` 传非空自定义 `lastUserInput` 且 `initialNumSteps > 0` 导致漏网，再重评是否基于显式 `transcriptPath` 做 1 次性轻量兜底。
- **下一步**：待用户审阅确认修订后的 `plan.md` 后，执行 `node .trellis/bin/cli.js task start fix-preinvocation-dedup` 进入 `building` 态实施。
