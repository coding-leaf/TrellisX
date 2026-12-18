# Delivery: Decouple AGY hooks, extract core session state machine, and unify WriteGuard

> 独立只读验收（`tlx-verify` 子代理）结论：**PASS（0 Blocker）**

## 1. 测试断言审计
- `tlx diff-tests`（基线 `98534f84`）：
  - **既有测试修改/删除**：`none`（零削弱、零删除）
  - **新增测试文件**：`test/agy-guard.test.ts`（6 组测试覆盖 `shell.ts` 复合命令多目标提取 / `>>` 不重复 / `git revert`、`session.ts` 状态转移、`agy-guard.ts` 单源 Matcher 与原子评估、以及 4 处漂移端到端回归）
- 全量测试：`pnpm test` — **25/25 PASS, 0 FAIL**

## 2. 改动与偏离
- **严格遵循 `plan.md` 与 4 条实现约束**，保持不动区（`spec.ts`、`cli.ts`、`diff-tests.ts`、`glob.ts`、`git.ts`、`init.ts`、`skill-sync.ts`、`paths.ts`、`flags.ts`）零触碰，保持 `package.json` 零运行时外部依赖。
- **实际模块与行数**：
  - `src/core/session.ts`（178 行，新增）：`SessionState` 读写与显式状态转移（落盘单文件 `.trellis/.runtime/sessions/<id>.json` 不变）
  - `src/core/task.ts`（275 行，-91 行）：聚焦纯任务生命周期，兼容 re-export 全部会话导出
  - `src/hooks/shell.ts`（250 行，新增）：无状态 Shell 词法/多目标/不透明写分析与 `git revert` 识别
  - `src/hooks/agy-guard.ts`（361 行，新增）：纯无盘 IO 策略模块（仅依赖 `node:path`、`core/paths.ts`、`hooks/shell.ts`，严格无环 DAG），单源导出 `AGY_PRE_TOOL_USE_MATCHER` 与统一 `WriteGuard`
  - `src/hooks/agy-runtime.ts`（207 行，新增）：封装 `.trellis/.runtime/agy/` 下 4 套运行期 JSON 状态库
  - `src/hooks/agy-transcript.ts`（183 行，新增）：封装 `transcript.jsonl` O(1) 头尾嗅探与主/子会话判定
  - `src/hooks/agy.ts`（411 行，原 1,147 行）：瘦身为薄门面编排层，保持既有全部导出签名不变
  - `src/templates/content.ts`（235 行）：改为从 `agy-guard.ts` 引入并兼容 re-export `AGY_PRE_TOOL_USE_MATCHER`
  - `.trellis/spec/agy-hook-contract.md` & `.trellis/spec/task-session-contract.md`：同步 `covers:` 与新契约并完成 `tlx spec ack`
- **细微偏离说明（无行为回退）**：
  - `analyzeShellWrite(cmd, baseCwd)` 省去了未使用的 `repoRoot` 参数，`!go` 旁路合入 `advanceSessionTurn`；
  - `agy-guard.ts`（361 行）与 `agy.ts`（411 行）略高于计划估算的 ~280 行，主要因保留完整导出接口、类型声明与三套保真拒信模板。

## 3. 行为验货

| 场景 | 预期 | 实测证据 |
| :--- | :--- | :--- |
| 严格无环 DAG 与防环依赖 | `task.ts -> content.ts -> agy-guard.ts -> shell.ts`，`agy-guard.ts` 不 import `task.ts` / `session.ts` / `content.ts` | 只读审计核对全仓 import 拓扑 L0–L6 零环；`pnpm run typecheck` + `pnpm run build` 0 错误 |
| 漂移 #4：规划期 Shell 写锁与原子性 | `planning` 主/子拦截越界重定向与 `sed -i` / `git apply` / 内联脚本；复合命令半合法半越界整条 `deny` 且不改 `planWrittenTurn`；合法写 `plan.md` 同步更新 `planWrittenTurn`；`echo > plan.md && tlx task start` 同轮被拒 | `test/agy-guard.test.ts` Test 3 & Test 4 PASS |
| 漂移 #3 & #4b：隔离工作区统一拦截 | `cold-start` 与 `planning` 同时拦截 `swarm(action="add")` 与 `invoke_subagent(workspace ?? Workspace)` 的 `share \| branch`；仅 `inherit` 开 `spawn_window` | `test/agy-guard.test.ts` Test 5 PASS |
| 漂移 #1：`planning` 相对路径按 `baseCwd` 解析 | 主会话在子目录 `cwd` 下编辑相对路径，按 `baseCwd` 解析并报错对应相对路径 | `test/agy-guard.test.ts` Test 4 PASS |
| 漂移 #2：`git revert` 与子代理 `touched` 传播 | 解锁态子代理执行 `git revert` / `git apply` 向 `parentId` 回传 `touched` 并触发父会话 `Stop` 检查 | `test/agy-guard.test.ts` Test 6 PASS |
| 相邻流程防回归（Handoff / Stop / Spec / Task） | `tlx task create && tlx task start` 串联优先报 `[tlx plan gate]`；既有 19 组 Hook/Task/Spec/Diff-Tests/Skill-Sync 全部无回归 | `pnpm test` 25/25 PASS（`test/agy-hook.test.ts` 等全绿） |

- **Spec 标脏摘要（`tlx spec check`）**：`all 3 watched spec(s) are up to date`（`agy-hook-contract.md` 覆盖 5 文件、`task-session-contract.md` 覆盖 2 文件均已 ack）。

## 4. 独立分级
- **Blocker**：无。
- **Nit（已即时修复）**：
  - 修复 `shell.ts` 解析 `>>` 时索引未跳过第二个 `>` 导致的重复目标记录（并补入 `>>` 断言）；
  - 修复 `agy-guard.ts` `readWorkspaceMode` 在 `workspace: ""` 时的空串回退逻辑。
- **保留 Nit（信息提示）**：工作区存在 4 个 `.agents/skills/*/.tlx-managed` CRLF/LF stat 差异（`git diff` 为空），提交时注意不要误暂存。

## 5. 0.1% 风险自白（必填）
1. **子代理执行 `tlx task start` 的同轮防自批边界（`src/hooks/agy.ts`）**：`evaluatePlanStartCommand` 与重构前一致仅作用于主会话（`!isChild`）；若在 `planning` 期 `plan.md` 已去掉占位符，理论上被派发的 `inherit` 子代理若在当轮通过 `run_command` 主动执行 `tlx task start <slug>` 不会被同轮自批闸门拦截（需人工评估后续是否也应对子代理禁跑 `tlx task start`）。
2. **轻量 Shell 静态分析器的固有覆盖边界（`src/hooks/shell.ts`）**：针对 PowerShell 写 cmdlet 带前置非路径参数（如 `Out-File -InputObject /tmp/x src/a.ts`）、带全局参数的 git 子命令（如 `git -C sub revert`）、命令替换 `$(...)` 或通用文件命令（`cp` / `mv` / `dd`），按零依赖轻量词法设计不在确定性覆盖范围内。
3. **跨会话并发写 `spawn_window.json`（`src/hooks/agy-runtime.ts`）**：沿用既有单文件 IPC 设计，若同一仓库两个独立主会话在 15s 窗口内同时启动 `inherit` 子代理，后写入者会覆盖 `parentId`。
4. **最建议人看的 2 处**：`src/hooks/agy.ts` 中 `handlePreToolUse` 的三通道编排与 `planStart`/`WriteGuard` 优先级顺序、`src/hooks/agy-guard.ts` 的 `resolveWriteGuard` 与 `evaluateShellCommand`。
