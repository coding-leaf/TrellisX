# Plan: 收束边界：瘦身 Hook、解耦 Init 与 AGENTS 路由

## 目标与改动

将 TrellisX 从“48% 源码做 Antigravity 反越狱猫鼠游戏”的状态，收束回**跨宿主轻量工程底座 + 可选极薄“防糊涂”Hook + 强锚定工作流**：

```mermaid
flowchart LR
    A["AGENTS.md (3行路由, <=600B)"] --> B["CLI 任务流 (task create/use/start/archive)\n每阶段输出下一步 + 占位符防空壳"]
    A --> C["按需 Skill (tlx-plan / tlx-verify / tlx-distill)"]
    B --> D["CI 确定性反压 (diff-tests --strict / 可选 spec check --strict)"]
    B -. "可选 --hooks (仅 AGY)" .-> E["单一极薄 Hook (agy.ts ~260行)\n状态1行提醒 + planning直观文件写护栏 + Stop轻量审计"]
```

### 1. 砍掉对抗式 Hook 与私有内部嗅探（-1,639 行生产代码 / -594 行 guard 单测）
- **删除文件**：
  - `src/hooks/shell.ts`（771 行：手写跨平台 Shell 分词、69 个 Node 参数表、3 套 env 模拟、递归拆壳）
  - `src/hooks/agy-guard.ts`（443 行：`WriteGuard`、`swarm`/`subagent`/`run_workflow` 封堵、防同轮校验）
  - `src/hooks/agy-runtime.ts`（248 行：15 秒 `spawn_window.json`、`child_sessions.json` 等 4 个运行态文件）
  - `src/hooks/agy-transcript.ts`（177 行：读取 `~/.gemini/antigravity/brain/.../transcript.jsonl` 与 `SWARM_DIR=`）
  - `test/agy-guard.test.ts`（594 行）
- **瘦身 `src/core/session.ts`（217 → ~100 行）**：
  - 移除冷启动首轮锁与轮次状态机：`turnSeq`、`freeCycleStartTurn`、`planWrittenTurn`、`lastTurnFingerprint`、`lastInjectedTurn`、`isColdStart*`、`advanceSessionTurn`、`TLX_COLD_START_GATE`、`!go`。
  - `SessionState` 仅保留：`sessionId`、`taskDir`、`slug`、`lastInjectedStatusSig`、`unboundHintShown`、`touched`、`stopFingerprints`、`reviewedTestFingerprints`、`updatedAt`（全部收敛在单一 `.trellis/.runtime/sessions/<sid>.json`，不再生成 `.trellis/.runtime/agy/`）。
- **收束 `src/hooks/agy.ts` 为单一极薄文件（577 → ~260 行）**：
  - `AGY_PRE_TOOL_USE_MATCHER` 收窄为 `".*(edit|write|replace|command|bash).*"`（移除 `create|delete|patch|swarm|subagent|run_workflow`，彻底消除对 `github_create_issue` 等无路径 MCP 工具的误匹配）。
  - `PreInvocation`：绑定活跃任务（`planning`/`building`）时按 `slug:status:inputHash` 去重注入 1 行状态与下一步；未绑定且仓内有当前用户活跃任务时每会话提示 1 次 `task use <slug>`。
  - `PreToolUse`：
    - 文件写工具（`edit`/`write`/`replace`）：**仅在绑定 `planning` 任务且参数带明确仓内路径、且落在 `active.relDir` 与 `.trellis/.runtime/` 之外时 `deny`**；缺路径或无活跃任务一律 `allow`；写入仓内非 `.trellis/` 文件时标记 `sess.touched = true`。
    - 命令工具（`command`/`bash`）：**永不 `deny`、不解析 Shell AST**；仅当命令调用 `tlx` 或 `.trellis/bin/cli.js` 的 `task`/`spec`/`diff-tests` 且不含 `TLX_SESSION_ID` 时，前缀注入会话变量（win32 用 `$env:TLX_SESSION_ID='<sid>'; `，POSIX 用 `export TLX_SESSION_ID='<sid>'; `）。
  - `Stop`：仅当正常结束且（绑定 `building` 任务 或 `sess.touched === true`）时运行 `checkSpecs` + `scanTestDiff`，结合 `reviewedTestFingerprints` 与 `stopFingerprints` 去重，同一问题最多提醒 1 次；无改动/纯问答 O(1) 早退。
  - 保留 `TLX_DISABLE_HOOKS=1` / `TRELLIS_DISABLE_HOOKS=1` 与最外层 `try/catch` fail-open。

### 2. 工作流硬路由回填 `AGENTS.md` + CLI 阶段引导（不恢复独立 `workflow.md`）
- **`src/templates/content.ts`**：在 `TEMPLATE_AGENTS_MD` 中写入极简 3 行工作流路由（轻量直改 / 复杂走 `tlx-plan` + `task create/start` + `tlx-verify` + `task archive` / 重复踩坑走 `tlx-distill`），并同步更新 `AGY_PRE_TOOL_USE_MATCHER` 与 `tlx-plan` 文案（移除“收到下一轮批准”的跨轮锁耦合表述，改为“用户确认后执行 `task start`”）。
- **`src/cli.ts`**：补全 `task use` / `task start` 控制台“下一步”提示，与 `task create` 形成完整阶段接力。
- **本仓 `AGENTS.md`**（严守 `<= 600` 字节）：纳入极简 3 行工作流路由，并将同步命令更新为 `node dist/cli.js init --bin-only`。

### 3. `tlx init` 跨宿主默认与升级解耦
- **`src/core/flags.ts` & `src/cli.ts`**：`BOOLEAN_FLAGS` 新增 `"hooks"` 与 `"bin-only"`；校验互斥参数（`--minimal` 不可与 `--hooks` / `--bin-only` 同用，`--bin-only` 不可与 `--hooks` 同用）。
- **`src/core/init.ts`**：
  - 默认 `tlx init`：写入跨宿主通用底座（`AGENTS.md` + `.trellis/.gitignore` + `.trellis/bin/` + `.trellis/tasks/` + `.agents/skills/tlx-{plan,verify,distill}/SKILL.md`），**不再默认生成 `.agents/hooks.json`**；
  - `tlx init --hooks`：在默认底座基础上写入/合并 `.agents/hooks.json`（保留旧 `.agent/hooks.json` 就地合并与非法 JSON 警告）；
  - `tlx init --bin-only`：仅强制刷新 `.trellis/bin/`（清孤儿 `.js`），绝不覆写 `AGENTS.md`、`.agents/skills/` 与 `hooks.json`；
  - `tlx init --minimal`：保持不变（仅 `AGENTS.md` + `.trellis/.gitignore`）。

### 4. 清理关联模块、不变量、单测与文档
- **`src/core/task.ts` & `src/core/user.ts`**：移除仅供已删 Shell env 模拟使用的 `ignoreEnv` / `ignoreEnvUser` 参数及 `planWrittenTurn` 注释；保留 `isPlanPlaceholderUntouched` CLI 占位符检查。
- **`test/repo-invariants.test.ts`**：更新纯模块列表为 `["src/core/flags.ts", "src/core/glob.ts"]`，移除已删 `agy-guard.ts`/`shell.ts` 断言；其余 9 项核心不变量（零依赖、无环 DAG、单向分层、`.trellis/bin/` 字节同步、`flags` AST 同步、禁硬编码命令、`.agents/hooks.json` 同步、fail-open、归档原子性、`AGENTS.md <= 600B`）全部保留。
- **`test/agy-hook.test.ts` / `test/init.test.ts` / `test/task.test.ts`**：重写 `agy-hook.test.ts` 为聚焦薄 Hook 的高信噪比单测（1,679 → ~260 行）；更新 `init.test.ts` 覆盖默认无 Hook、`--hooks`、`--bin-only`、`--minimal`；更新 `task.test.ts` 清理已删字段断言。
- **`README.md`、`.agents/hooks.json`、`.trellis/bin/`**：更新 README（档位说明、极薄 Hook 定位、最新 `.trellis/bin/` 体积）；本仓保留 `.agents/hooks.json`（同步新 matcher）并执行构建与 `node dist/cli.js init --bin-only` 同步 `.trellis/bin/`。

## 不动区与风险
- **不动区**：
  - `src/core/spec.ts`（595 行）、`src/core/glob.ts`（217 行）、`src/core/diff-tests.ts`（181 行）、`src/core/git.ts`、`src/core/paths.ts` 保持功能不变（`spec` 继续作为零开销可选能力）。
  - 零运行时依赖约束、`AGENTS.md <= 600B` 约束、按 `user` 隔离任务与归档索引机制保持不变。
  - 不新增 Claude Code / Codex / Cursor 等其他宿主 Hook 适配器。
- **取舍与风险**：
  - **刻意放弃的能力**：无任务冷启动首轮只读锁（`!go` / `TLX_COLD_START_GATE`）、Shell 写命令拦截、同轮 `create && start` 硬拦截与子代理写锁继承——均明确退出 TrellisX 职责范围，由 `AGENTS.md` 路由与人的习惯承担。
  - **已知预期告警**：删除 `test/agy-guard.test.ts` 与重写 `test/agy-hook.test.ts` 属于清理已废弃功能的测试，会导致本次 PR 期间 `tlx diff-tests` 报告测试变更（需在验收时对照被删功能确认保留模块零断言削弱）。
  - **本仓 Hook 刷新**：本仓 `.agents/hooks.json` 的 `matcher` 收窄后，在 Antigravity 中需执行一次 `/hooks` 重新信任并新开会话生效。

## 验证方式
1. `pnpm run build && node dist/cli.js init --bin-only`：确认 `.trellis/bin/` 已删除 4 个废弃 `.js` 文件且总体积降至 ~95–105 KB，且未改动本仓 `.agents/skills/`。
2. `pnpm run check`：类型检查、构建、全部单元测试（含全部仓内不变量测试）与 `spec check --strict` 全绿。
3. `node .trellis/bin/cli.js diff-tests`：核查仅废弃 Hook 测试被删除/重写，`spec.test.ts`、`diff-tests.test.ts`、`task.test.ts`、`init.test.ts`、`repo-invariants.test.ts` 保留功能断言无任何削弱。
4. 手动核查 `AGENTS.md` 字节数 `<= 600`、`git status` 干净无多余文件、以及新开临时目录分别实测 `node dist/cli.js init` / `--hooks` / `--bin-only` / `--minimal` 输出符合预期。

## 关键文件与接力
- **关键文件**：
  - 删除：`src/hooks/{shell,agy-guard,agy-runtime,agy-transcript}.ts`、`test/agy-guard.test.ts`
  - 核心改写：`src/hooks/agy.ts`、`src/core/session.ts`、`src/core/init.ts`、`src/core/flags.ts`、`src/cli.ts`、`src/templates/content.ts`
  - 联动清理与同步：`src/core/task.ts`、`src/core/user.ts`、`test/{agy-hook,init,task,repo-invariants}.test.ts`、`AGENTS.md`、`README.md`、`.agents/hooks.json`、`.trellis/bin/`
- **已确认决策**：5 项收敛定稿——`AGENTS.md` 3 行路由+CLI 输出（无 `workflow.md`）、极薄防糊涂单文件 Hook、默认跨宿主 `init` + `--hooks` + `--bin-only`、完整保留可选 `spec`、仅维持 AGY 极薄 Hook 且本仓保留 `.agents/hooks.json` 吃狗粮。
- **下一步**：用户确认本 `plan.md` 后，执行 `node .trellis/bin/cli.js task start slim-harness` 解锁并按序实施。
