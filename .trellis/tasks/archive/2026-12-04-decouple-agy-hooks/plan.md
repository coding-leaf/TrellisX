# Plan: Decouple AGY hooks, extract core session state machine, and unify WriteGuard

## 给人看（确认后再动工）

### 1. 改动链路图

```mermaid
flowchart LR
    A["AGY Hook 入口 (agy.ts 薄门面)"] --> B["身份与轮次嗅探 (agy-transcript.ts)"]
    A --> C["运行期状态库 (agy-runtime.ts)"]
    A --> D["会话轮次状态机 (core/session.ts)"]
    A --> E["统一写闸门纯策略 (agy-guard.ts)"]
    E --> F["无状态 Shell 分析 (shell.ts)"]
    G["任务生命周期 (core/task.ts)"] --> D
    G --> H["模板层 (templates/content.ts)"]
    H -->|"单源引入 Matcher"| E
```

### 2. 决策与变化表

| 场景 / 瓶颈 | 改动前 | 改动后（收益与代价） |
| :--- | :--- | :--- |
| 单文件巨石与状态杂糅 | 1,147 行单文件混写协议入口、4 套运行期状态库、日志嗅探、Shell 词法分析、双份闸门与收尾审计；会话轮次状态散落在任务与 Hook 两处手改 | 拆为 5 个扁平 Hook 子模块 + 1 个核心会话状态模块，依赖严格无环（DAG）；单文件控制在 ~150–280 行，纯逻辑可脱离 Hook 独立单测；代价是新增 5 个源码文件并需同步两份 Spec 覆盖范围 |
| 规划期（`planning`）写锁漏洞（漂移 #4） | 仅拦截文件编辑工具，未拦截终端写命令与隔离工作区（`share` / `branch`），主/子会话可通过重定向、`sed -i` 或开独立工作区绕过 | 冷启动门与规划期门（主/子会话）收敛为同一套参数化写闸门：规划期显式目标写入按白名单放行（写到 `plan.md` 同步更新轮次防同轮自批），无精确目标写命令与隔离工作区统一拦截 |
| 主/子会话行为漂移（漂移 #1–#3） | 主会话规划期按仓库根解析相对路径（子代理按当前工作目录）；子代理执行 `git` 变更命令不回传触碰标记；冷启动漏检子代理隔离工作区 | 主/子会话走同一套策略与路径解析基准（统一按当前工作目录解析）；非锁定期主/子会话的 `git` 变更命令（含 `revert`）统一回传触碰标记；隔离工作区拦截同时覆盖 Swarm 与子代理 |
| 工具匹配规则倒挂 | 钩子匹配正则反向定义在模板层，策略层另写一套字符串判断，靠胶水测试兜底 | 匹配正则与工具分类同源收拢在纯策略层，模板层仅反向引入并兼容重导出，避免循环依赖 |
| Hook 冷启动与落盘兼容性 | 单文件会话 JSON 读写，零外部依赖 | 保持零外部依赖与单文件会话 JSON 落盘格式完全不变，无额外磁盘读写，已有运行期文件无缝兼容 |

### 3. 不动区、风险与取舍
- **不动区与边界**：不重构 `spec.ts`、`cli.ts`、`diff-tests.ts`、`glob.ts`、`git.ts`、`init.ts`、`skill-sync.ts`、`paths.ts`、`flags.ts`；不做多宿主抽象层；不改变 `.trellis/.runtime/` 任何 JSON 文件路径与字段格式；`agy.ts` 与 `task.ts` 既有对外导出保持完全兼容。
- **风险与取舍**：
  - **环依赖风险（最高风险）**：由于任务层依赖模板层，模板层引入策略层 Matcher 后，策略层严禁反向引入任务层，所有任务清单或占位符检查均以纯值/回调注入，借构建期类型与单测校验。
  - **复合命令原子性风险**：含多条分段或多目标重定向的复合命令若部分合法、部分越界，需先完整扫描全部显式目标与不透明写特征，任一越界即整条拒绝，避免放行漏网或误记 `plan.md` 写入轮次。
  - **规划期终端误伤取舍**：规划期拦截 `sed -i` / `perl -i` / `patch` / `git apply|merge|cherry-pick|revert` / 内联脚本写文件，但仍放行白名单目录内显式重定向、仓外临时路径以及 `inherit` 只读调研子代理。

### 4. 验收证据（Proof）
- **命令验证**：
  - `pnpm run typecheck` — 0 错误
  - `pnpm run build` — 生成 `dist/` 且更新全局 `tlx` 链接，0 错误
  - `pnpm test` — 既有全部测试 + 新增 `shell.ts` / `agy-guard.ts` / `session.ts` 与 4 处漂移回归单测全绿
  - `tlx spec check && tlx diff-tests` — 无未同步标脏 Spec，无既有测试断言被削弱或删除
- **视觉/交互验证**：无（纯 CLI / Hook 后端工程底座）

---

## 给 AI 看（执行、关联与接力）

### 改动清单与顺序

1. **`src/core/session.ts`（新增）** — 抽离 `SessionState` 定义、`resolveSessionId` / `sessionFilePath` / `readSessionState` / `writeSessionState`，并收拢显式状态转移函数：`advanceSessionTurn`、`applyColdStartBypass`、`bindSessionToTask`、`recordPlanWritten`、`resetSessionsForArchivedTask`、`markUnboundHintShown`、`recordStatusInjection`、`isColdStartGateEnabled`、`isColdStartLocked`。保持 `.trellis/.runtime/sessions/<sessionId>.json` 单文件落盘结构不变。
2. **`src/core/task.ts`（修改）** — 聚焦纯任务生命周期（`task.json`、`plan.md` 占位符检测、原子归档与 `archive/index.md`），改调 `core/session.ts` 的语义化转移函数；同时 `export` re-export `SessionState`、`resolveSessionId`、`readSessionState`、`writeSessionState`、`sessionFilePath`，保证 `src/cli.ts`、`test/task.test.ts`、`test/agy-hook.test.ts` 零导入改动。
3. **`src/hooks/shell.ts`（新增）** — 迁出纯无状态 Shell 分析与重写逻辑：`splitShellSegments`、`tokenizeShellArgs`、`analyzeShellWrite(cmd, repoRoot, baseCwd)`（结构化返回 `{ explicitTargets: string[]; opaqueWriteReason: string | null }`，扫描整条复合命令，保留 `2>&1` 与 `/dev/null|nul|$null` 豁免）、`isGitMutationCommand`（覆盖 `git apply | merge | cherry-pick | revert`）、`parseTlxTaskStartSlug`、`rewriteSessionCommand`。
4. **`src/hooks/agy-guard.ts`（新增 · 纯无盘 IO 策略模块）** — 仅依赖 `node:path`、`../core/paths.js`、`./shell.js`（**严禁 import `task.ts` / `session.ts` / `content.ts`**）：
   - 单源导出 `AGY_PRE_TOOL_USE_MATCHER` 与 `classifyAgyTool(toolName)`（覆盖 `file-write` / `command` / `swarm` / `subagent` / `other`）以及 `extractTargetFilePath` / `extractCommandLine` / `isRepoCodeFileTarget`；
   - 定义参数化 `WriteGuard`：`{ mode: "cold-start" | "planning-main" | "planning-child"; allowedAbsDirs: string[]; taskSlug?: string; taskRelDir?: string; buildingSlugs?: string[] }`；
   - 实现统一评估器：`evaluateFileWrite`、`evaluateShellCommand`、`evaluateSpawn`（兼容 `args.workspace ?? args.Workspace`，冷启动与规划期统一拦截 `share | branch`，仅 `inherit` 标记 `openSpawnWindow` 与数量 `spawnCount`）以及 `evaluatePlanStartCommand`（通过纯值快照 `targetTaskStatus` / `isPlaceholderUntouched` / `turnSeq` / `planWrittenTurn` 判定）；
   - 按 `mode` 分流生成与现有 `test/agy-hook.test.ts` 完全兼容的拒信前缀与解锁引导（`[tlx cold-start gate]` / `[tlx planning gate]` / `[tlx plan gate]`，`Child/subagent` 文案、`buildingSlugs` `tlx task use <slug>` 提示等）。
5. **`src/templates/content.ts`（修改）** — 改为 `import { AGY_PRE_TOOL_USE_MATCHER } from "../hooks/agy-guard.js"` 并 `export { AGY_PRE_TOOL_USE_MATCHER }`，形成严格无环 DAG：`task.ts -> content.ts -> agy-guard.ts -> shell.ts -> (paths.ts, flags.ts)`。
6. **`src/hooks/agy-runtime.ts`（新增）** — 封装 `.trellis/.runtime/agy/` 下 4 个短生命周期 JSON 存储：`spawn_window.json`（`recordSpawnWindow` / `claimSpawnWindow` / `readActiveSpawnParent`）、`child_sessions.json`（`recordChildSession` / `removeChildSession` / `getChildSessionEntry` / `isKnownChildSession` / `getChildParentId`）、`touched_sessions.json`（`markSessionTouched` / `isSessionTouched`）、`stop_dedup.json`（`hasSeenStopFingerprint` / `recordStopFingerprint`）。
7. **`src/hooks/agy-transcript.ts`（新增）** — 封装 AGY `transcript.jsonl` 路径解析、4 KB 首行分类、64 KB 尾部逆向 `step_index` 扫描、`computeTurnFingerprint`、`hasSwarmWorkerPromptMarker`、`isEstablishedMainSession` 与 `isChildOrWorkerSession`（含 `USER_INPUT` 自愈）。
8. **`src/hooks/agy.ts`（重构瘦身）** — 保留全部现有导出类型与函数签名（`AgyHookInput`、`PreInvocationOutput`、`PreToolUseOutput`、`StopOutput`、`resolveHookRepoRoot`、`rewriteSessionCommand`、`handlePreInvocation`、`handlePreToolUse`、`handleStop`、`runAgyHook`）；编排主/子会话统一走 `agy-guard.ts`（注入 `buildingSlugs` / `isPlanPlaceholderUntouched` 纯值快照），执行副作用（`recordPlanWritten`、`markSessionTouched`、`recordSpawnWindow`）与 `Stop` 审计。
9. **测试补充与回归（`test/`）** — 保持现有 `test/agy-hook.test.ts` 与 `test/task.test.ts` 全部断言零削弱通过；新增针对以下场景的单测（可在独立 `test/agy-guard.test.ts` 或 `test/agy-hook.test.ts` 中覆盖）：
   - `shell.ts` 复合命令多目标提取、仓外路径放行、半合法半越界原子拒绝、`git revert` 识别；
   - `planning` 阶段主/子会话 Shell 写拦截（显式白名单放行、写 `plan.md` 同步记 `planWrittenTurn` 防同轮自批、无精确路径写命令拒绝）；
   - `planning` 与 `cold-start` 阶段 `swarm` 与 `invoke_subagent`（`workspace` / `Workspace` 大小写）`share | branch` 拦截与 `inherit` 放行；
   - 主会话 `planning` 相对路径按 `baseCwd` 解析回归；
   - 子代理执行 `git apply / merge / cherry-pick / revert` 向父会话传播 `touched` 回归；
   - `session.ts` 独立状态转移单测。
10. **Spec 契约同步** — 更新 `.trellis/spec/agy-hook-contract.md`（`covers:` 扩展为 `src/hooks/*.ts`，补充 `planning` 阶段统一 `WriteGuard` 与 `invoke_subagent` 隔离工作区、`git revert` 触碰传播规则）与 `.trellis/spec/task-session-contract.md`（`covers:` 加入 `src/core/session.ts`），完成后执行 `tlx spec ack` 与全量验收命令。

### 关键实现约束（不可妥协）

1. **防隐性环依赖**：链路为 `task.ts -> content.ts -> agy-guard.ts`；`agy-guard.ts` **严禁** import `task.ts`（如 `listActiveTasks` / `isPlanPlaceholderUntouched`），一律由 `agy.ts` 注入纯值快照或回调。
2. **Shell 多目标与原子性**：`shell.ts` 结构化提取整条复合命令的全部 `explicitTargets: string[]` 与 `opaqueWriteReason`；仓外路径（如 `/tmp/*`）保持放行；任一仓内目标不在 `allowedAbsDirs` 内或存在 `opaqueWriteReason` 则整条命令 `deny`；仅在整条命令最终放行且命中主会话 `<task>/plan.md` 时才更新 `planWrittenTurn`（且被拒命令绝不触发 `planWrittenTurn` 或 `touched`）。
3. **导出兼容与对称细节**：`src/core/task.ts` 同步 re-export `SessionState` / `resolveSessionId` / `readSessionState` / `writeSessionState` / `sessionFilePath`；`invoke_subagent` 兼容 `workspace ?? Workspace` 大小写且仅在 `inherit` 时开 `spawn_window`；`isGitMutationCommand` 补齐 `git revert` 触碰传播（主/子会话一致）。
4. **拒信文案保真**：`WriteGuard` 统一判定逻辑，但按 `cold-start` / `planning-main` / `planning-child` 分流输出对应前缀与解锁引导，保持现有 `test/agy-hook.test.ts` 全部正则断言原样通过。

### 关联 Spec / Skill / Research
- Spec（`tlx spec match` 命中）：
  - `.trellis/spec/agy-hook-contract.md`
  - `.trellis/spec/task-session-contract.md`
- Skill：`.agents/skills/tlx-plan/SKILL.md`、`.agents/skills/tlx-verify/SKILL.md`、`.agents/skills/tlx-sync-spec/SKILL.md`

### Handoff 快照（阶段切换/开新会话前更新）
- **当前环节**：`building`（实现、Spec 同步、独立只读 `tlx-verify` 与 `delivery.md` 均已完成，待用户确认交付单后提交并执行 `tlx task archive decouple-agy-hooks`）
- **已确认决策**：AGY 单宿主内部 5 文件扁平拆分 + `src/core/session.ts` 单文件落盘兼容 + 统一参数化 `WriteGuard` 修复 4 处漂移 + 纯策略 `agy-guard.ts` 单源持有 `AGY_PRE_TOOL_USE_MATCHER`
- **关键文件**：`.trellis/tasks/2026-12-04-decouple-agy-hooks/delivery.md`、`src/core/session.ts`、`src/hooks/agy.ts`、`src/hooks/agy-guard.ts`、`src/hooks/shell.ts`、`test/agy-guard.test.ts`
- **下一步**：用户确认交付单并提交代码后，运行 `tlx task archive decouple-agy-hooks`
