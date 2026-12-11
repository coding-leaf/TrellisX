# Delivery: Harden workflow gates (`harden-workflow-gates`)

> **验收结论**：**PASS**（独立只读 `tlx-verify` 验收：0 Blocker；Nit #1 已顺手补齐单测正向断言）
> **Spec 标脏摘要（`tlx spec check`）**：`Spec Check: all 3 watched spec(s) are up to date.`（FYI 未关联 Spec 的改动区域：`test/`）

## 1. 测试断言审计
- **`tlx diff-tests` 实测结果**：`Modified/deleted existing tests: none`（零既有测试被修改或删除，`test/agy-hook.test.ts` 与 `test/agy-guard.test.ts` 原有断言全部保留）。
- **新增覆盖（2 个测试文件）**：
  - `test/agy-guard.test.ts`：新增 `agy-guard & session pure unit checks`，覆盖 `classifyAgyTool`（`create_file`/`delete_file`/`apply_patch`/`run_workflow`/`default_api_run_workflow`）、`.agents/hooks.json` 与 `AGY_PRE_TOOL_USE_MATCHER` 单源一致性，以及 `advanceSessionTurn` 的 `null -> init -> step:0 -> step:8` 与后续轮次同哈希 `input:<hash> -> step:6` 原地升级不自增 / 真实下轮 `step:10` 正常自增。
  - `test/agy-hook.test.ts`：新增 2 组端到端回归测试：
    1. 同轮 `input:<hash> -> step:0` 原地升级不自增 `turnSeq`（冷启动门维持 `deny`）、真实下一轮 `step:5` 正常解锁至 `turnSeq=2`、无证据重复 `PreInvocation` 维持 `turnSeq=1` 且不绕过 `planning` 同轮自批拦截；
    2. 模板 matcher 覆盖 `create_file`/`delete_file`/`apply_patch`/`patch_file`/`run_workflow`；冷启动与 `planning` 拦截上述写工具、缺路径写与 `run_workflow`，`building` 放行 `run_workflow`；子代理在 `building` 阶段仍被拦截 `tlx task create|use|start|archive`（含 `npx`/`pnpm exec` 包装），放行只读命令 `tlx task list`/`current`/`tlx spec check`/`rg -n "tlx task create" src/`。

## 2. 改动与偏离
- **改动文件核对（11 个已跟踪文件，无越界文件）**：
  - 源码：`src/core/session.ts`、`src/hooks/agy-transcript.ts`、`src/hooks/agy-guard.ts`、`src/hooks/agy.ts`、`src/hooks/shell.ts`
  - 配置与契约：`.agents/hooks.json`、`.trellis/spec/agy-hook-contract.md`、`.trellis/spec/task-session-contract.md`、`.trellis/spec/.ack.json`
  - 测试：`test/agy-guard.test.ts`、`test/agy-hook.test.ts`
- **硬边界核对**：
  - 与精简版 `plan.md` 完全一致（零新增 `SessionState` 持久化字段、无 `free-scope` 与复杂 Shell `cd` 追踪）。
  - 零外部依赖：`package.json` 无 `dependencies`；仅使用 Node 内置 `node:crypto`。
  - 严格无环 DAG：`src/core/task.ts -> src/templates/content.ts -> src/hooks/agy-guard.ts -> src/hooks/shell.ts` 无环。
  - Spec 已同步并完成 `tlx spec ack`。

## 3. 行为验货

### 一手命令验收
| 场景 | 预期 | 实测证据 |
| :--- | :--- | :--- |
| 类型检查 + 构建 + 单测 | 全部通过且刷新 `dist/cli.js` | `pnpm run typecheck && pnpm run build && pnpm test` 退出码 `0`：`tests 30 / pass 30 / fail 0` |
| Spec 路由与标脏审计 | 命中 2 份契约 Spec 且全部最新 | `tlx spec match` 命中 `agy-hook-contract.md`、`task-session-contract.md`；`tlx spec check` 输出 `all 3 watched spec(s) are up to date.` |
| 测试断言防削弱审计 | 无既有测试断言被删改 | `tlx diff-tests` 输出 `Modified/deleted existing tests: none` |
| 同轮指纹竞态 & 无证据调用 | `input:<hash> -> step:0` 原地升级不自增；无证据重复调用维持 `turnSeq=1` | `test/agy-hook.test.ts` 与 `test/agy-guard.test.ts` 回归用例全部通过 |
| 扩展 matcher / 缺路径写 / `run_workflow` / 子代理禁改任务 | 锁定期 `create`/`delete`/`patch`/缺路径写/`run_workflow` 均 `deny`；子代理禁 `tlx task create\|use\|start\|archive`，放行只读命令 | `test/agy-hook.test.ts` 与 `.agents/hooks.json` 单源一致性断言全部通过 |

### 最近相邻流程防回归抽查（基于已构建 `dist/cli.js` 独立临时仓实测）
1. **`tlx init` 合并 `.agents/hooks.json`**：保留预置 `userCustom` hook 且注入最新 `PreToolUse.matcher`：`.*(edit|write|replace|create|delete|patch|command|bash|swarm|subagent|run_workflow).*`。
2. **`!go` 豁免 + `Stop` O(1) 快路径 + `planning` 写锁与同轮自批**：`!go` 首轮放行 `edit_file`；未触碰代码会话 `Stop` 返回 `{}`；`planning` 拦截 `src/a.ts`、放行 `plan.md` 并阻断同轮 `tlx task start`。

## 4. 独立分级
- **Blocker**：无（0 项）。
- **Nit**（剩余 2 项，均属有意极简边界，不阻塞交付）：
  1. `src/hooks/shell.ts`（`matchSubagentForbiddenTaskCommand`）：按极简边界仅匹配命令位 `tlx`/`tlx.cmd`/`node ...cli.js` 及常见包装词，不递归展开带引号嵌套子 Shell（如 `bash -c "tlx task start ..."`）或绝对路径 `/path/to/tlx`。
  2. `src/hooks/agy-guard.ts`（`classifyAgyTool` + `evaluateFileWrite`）：`create|delete|patch` 采用子串匹配且锁定期缺路径默认 `deny`；当前 Antigravity 内置工具无误伤，若未来出现无 `Path` 参数的顶层非文件写工具（如 `github_create_issue`），在锁定期会被 fail-closed 拦截。

## 5. 0.1% 风险自白（必填）
- **客观无法测的残余边界与隐含假设**：
  1. **宿主 `/hooks` 缓存生效时机**：`.agents/hooks.json` 已更新，但宿主实际对 `create`/`delete`/`patch`/`run_workflow` 生效需在当前工作区执行 `/hooks` 重新信任并开新会话。
  2. **极端宿主 Payload 形态**：若第 1 轮首次 `PreInvocation` 同时缺失 `transcriptPath` 与 `lastUserInput`（记 `turnSeq=1, fp="init"`），而第 2 轮仍缺失 `transcriptPath` 仅提供 `lastUserInput`，因无法区分“同轮补齐输入”与“跨轮首次出现输入”，`sameTurnFromInit` 会保守保持 `turnSeq=1`（多锁 1 轮，fail-closed）；反之若某宿主首条 `USER_INPUT` 的 `step_index > 0` 且第 2 次 `PreInvocation` 省略 `lastUserInput`，`sameTurnFirstStep` 仅对 `step:0` 生效。
  3. **多路径/纯文本补丁工具边界**：若未来出现仅传 patch 文本而不传 `Path` 字段的补丁工具，在 `planning` 期连修改 `plan.md` 也会因缺路径被拒（需用 `edit_file`/`write_file`）。
- **最建议人类重点复核的 2 处代码**：
  1. `src/core/session.ts`（`advanceSessionTurn` L109-L148）：核对 `sameTurnFromInit` / `sameTurnFirstStep` / `sameTurnInputToStep` 与 `!go` 豁免的先后交互。
  2. `src/hooks/shell.ts`（`matchSubagentForbiddenTaskCommand` L237-L262）与 `src/hooks/agy-guard.ts`（`classifyAgyTool` L66-L84）：核对词法匹配严格度与防误杀取舍。
