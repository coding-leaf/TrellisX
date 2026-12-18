# Plan: Harden workflow gates against fingerprint race and tool/subagent bypasses

## 给人看（确认后再动工）

### 1. 改动链路图

```mermaid
flowchart LR
    U["PreInvocation"] --> FP["computeTurnFingerprint<br/>init/input -> step:0 原地升级<br/>无新输入证据绝不 seq++"]
    T["PreToolUse"] --> M["AGY_PRE_TOOL_USE_MATCHER<br/>补齐 create/delete/patch/run_workflow"]
    M --> FW["文件写: 锁定期缺路径默认 deny"]
    M --> WF["run_workflow: 锁定期默认 deny"]
    M --> CMD["Shell: 子代理禁跑 tlx task create/use/start/archive"]
```

### 2. 决策与变化表

| 场景 / 瓶颈 | 改动前 | 改动后（收益与代价） |
| :--- | :--- | :--- |
| **同轮指纹跳变导致 `turnSeq` 误自增** | 首轮第 1 次 `PreInvocation` 若 transcript 未落盘记 `input:<hash>`（或 `seq:1`），第 2 次读到 `step:0` 误将 `turnSeq` 增至 `2` 自解冷启动门；无新输入证据时 `seq:${turnSeq+1}` 兜底每次工具调用都自增 | `computeTurnFingerprint` 无证据返回 `null`（移除递增 `seq:` 兜底）；`advanceSessionTurn` 首次无证据置 `turnSeq=1, fp="init"` 且后续无证据不自增；`init` 或 `input:<hash>` 同轮升级到 `step:0`（或相同 `lastUserInput` 哈希升级到 `step:N`）仅原地更新指纹，绝不二次自增，**不引入新持久化字段** |
| **工具匹配器盲区、缺路径写与子代理越权** | `matcher` 与分类器漏 `create`/`delete`/`patch`/`run_workflow`；锁定期文件写工具提取不到路径直接 `allow`；子代理可执行 `tlx task create/use/start/archive` | `AGY_PRE_TOOL_USE_MATCHER` 与 `classifyAgyTool` 补齐 `create`/`delete`/`patch`/`run_workflow`（锁定期拦截 `run_workflow`）；锁定期文件写缺路径默认 `deny`；任意阶段拦截子代理执行 `tlx task create|use|start|archive`（放行只读 `list`/`current` 与 `spec`/`diff-tests`） |

### 3. 不动区、风险与取舍
- **不动区与边界**：
  - 保持极简，**不新增** `SessionState` 持久化字段、**不加**第 2 轮+ `free-scope` 多文件记账、**不加**复杂 Shell `cd` 解析；
  - 保持零运行时依赖与严格无环 DAG（`task.ts -> content.ts -> agy-guard.ts -> shell.ts`）；
  - 不削弱任何既有测试断言。
- **风险与取舍**：
  - `.agents/hooks.json` 的 `PreToolUse.matcher` 更新后，需在 Antigravity 执行 `/hooks` 重新信任并新开会话使新 matcher 生效；
  - 仅在命令位置精确匹配 `tlx task (create|use|start|archive)`，避免误杀只读子代理运行 `rg -n "tlx task create" src/`。

### 4. 验收证据（Proof）
- **命令验证**：
  - 先写复现失败测试并确认复现，再修代码；
  - `pnpm run typecheck && pnpm run build && pnpm test && tlx spec check && tlx diff-tests` 全绿（全局 `tlx` 已通过 `pnpm run build` 刷新）。
- **视觉/交互验证**：无（纯 CLI / Hook 引擎改动）。

---

## 给 AI 看（执行、关联与接力）

### 改动清单与顺序
1. `test/agy-guard.test.ts` & `test/agy-hook.test.ts` — 先增补 2 组复现失败测试（指纹竞态/无证据不自增、`matcher`/分类器/缺路径 `deny`/`run_workflow`/子代理禁 `tlx task` 变更）并跑 `pnpm test` 确认复现。
2. `src/hooks/agy-transcript.ts` & `src/core/session.ts` — `computeTurnFingerprint` 移除递增 `seq:` 兜底；`advanceSessionTurn` 实现 `init` / `input:<hash>` 同轮原地升级与无新输入证据不自增（零新字段，完全兼容现有单测）。
3. `src/hooks/shell.ts`、`src/hooks/agy-guard.ts`、`src/hooks/agy.ts`、`.agents/hooks.json` — 补齐 `AGY_PRE_TOOL_USE_MATCHER` 与 `classifyAgyTool`（`create|delete|patch|run_workflow`），锁定期拦截 `run_workflow` 及缺路径文件写，任意阶段拦截子代理执行 `tlx task create|use|start|archive`。
4. `.trellis/spec/agy-hook-contract.md` & `.trellis/spec/task-session-contract.md` — 同步契约并 `tlx spec ack`。
5. 跑 `pnpm run typecheck && pnpm run build && pnpm test && tlx spec check && tlx diff-tests`，最后派发只读 `tlx-verify` 输出 `delivery.md`。

### 关联 Spec / Skill / Research
- Spec（`tlx spec match` 命中）：
  - `.trellis/spec/agy-hook-contract.md`
  - `.trellis/spec/task-session-contract.md`
- Skill：`.agents/skills/tlx-verify/SKILL.md`、`.agents/skills/tlx-sync-spec/SKILL.md`
- Research：无

### Handoff 快照（阶段切换/开新会话前更新）
- **当前环节**：`building`（实现完成、独立只读 `tlx-verify` 通过并产出 `delivery.md`，待用户确认提交与 `tlx task archive harden-workflow-gates`）
- **已确认决策**：极简范围——只修指纹跳变/无证据自增 + matcher/分类器/缺路径 deny/子代理禁 `tlx task` 变更；砍掉 `free-scope` 与复杂 Shell `cd` 追踪
- **关键文件**：`src/hooks/agy-transcript.ts`、`src/core/session.ts`、`src/hooks/shell.ts`、`src/hooks/agy-guard.ts`、`src/hooks/agy.ts`、`.agents/hooks.json`、`test/agy-guard.test.ts`、`test/agy-hook.test.ts`
- **下一步**：用户确认交付单并提交代码后，运行 `tlx task archive harden-workflow-gates`（本仓需执行 `/hooks` 重新信任并开新会话生效新 matcher）
