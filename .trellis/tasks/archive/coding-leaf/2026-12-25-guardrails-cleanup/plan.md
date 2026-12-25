# Plan: 治理文件写保护与去 --large 解锁诱饵（Slice 1）

## 本片目标与改动
作为剩余护栏改造的 **Slice 1**，聚焦「开工锁权与防热心扩改」独立闭环（共 7 个核心改动文件，不触碰 `spec ack` 与 `task archive` 核账）：

- **治理变更**：`.agents/skills/tlx-plan/SKILL.md`, `.agents/skills/tlx-build/SKILL.md`

1. **去 `--large` 诱饵并固化启动豁免（2A）**：
   - 删除 `src/core/task.ts` 切片拦截报错中的 `or rerun ... --large` 诱导文案，改为提示拆片或向用户确认范围；同步清理 `src/templates/content.ts` 与 `.agents/skills/tlx-plan/SKILL.md`、`.agents/skills/tlx-build/SKILL.md` 中的 `--large` 引导，仅静默保留 CLI `--large` 参数。
   - 仅在 `planning -> building` 转换时于 `task.json` 一次性写入 `largeSliceApproved`（已在 `building` 态重入 `startTask` 不覆盖，为后续切片的归档核账留出字段）。
2. **`building` 态治理文件写保护（3A — AGY 与 Codex 双端共用）**：
   - 新增 `src/core/governance.ts`，收口受保护治理路径集合（根 `AGENTS.md`、`.trellis/spec/**` 含 `.ack.json`、`.agents/**`、`.agent/**`、`.codex/**`、`.trellis/bin/**`、`.trellis/tasks/**/task.json`，Windows 下大小写归一化）与显式白名单解析：
     - 仅解析 `plan.md` 中显式的 `- **治理变更**：...` 行（默认空数组，支持精确文件路径与末尾 `/` 目录前缀，彻底规避自然语言提及导致的误放行，也规避 `analyzePlanScope` 过滤 `.trellis/spec/` 的问题）。
   - 仅在 `planning -> building` 转换时于 `task.json` 一次性固化 `approvedGovernancePaths`（已在 `building` 重入不覆盖；旧 `building` 任务无该字段时回退读取 `plan.md` 显式槽位）。
   - 在 `src/hooks/agy.ts`（`edit_file`/`write_file`）与 `src/hooks/codex.ts`（`apply_patch`）的 `PreToolUse` 中，仅对已绑定 `building` 任务的会话拦截未入白名单的治理文件写入；无活跃任务时的日常轻改保持放行。

## 不动区与风险
- 不新增确认弹窗、审批 Token、CLI 新命令或新标志；本仓根 `AGENTS.md` 保持 `<= 600 B`，零运行时依赖。
- 已知接受的轻量边界：3A 仅覆盖文件写入工具，不解析任意 shell 重定向；Swarm worker / 未绑定子代理与现有 `planning` gate 保持相同单 session 边界；无活跃任务时保留轻改自由。
- **留待后续切片（Slice 2）**：① 2C（`ackSpecs` 拦截桥接会话未改 Spec 的静默签收 + `spec check` 提示收紧）；② 2B + 4（`tlx-verify` 行为级验收否决权、`tlx-distill` 落盘时序对齐到归档后、`getChangedFilesSince` 对齐 `getMergeBase` 与 `archiveTask` 客观核账 🟡 警告）；③ 按需同步本机 8 个业务老仓。

## 验证方式
- `pnpm run clean && pnpm run build && node dist/cli.js init --bin-only && pnpm run check` 全绿（含 `repo-invariants` 校验 `CORE_SKILLS` 与 `.agents/skills/tlx-*/SKILL.md`、`.trellis/bin/` 逐字节同步与根说明长度限制）。
- 补齐/迁移单测（`test/task.test.ts`、`test/agy-hook.test.ts`、`test/codex-hook.test.ts`）：
  - 2A：切片拦截文案不含 `--large`，`planning -> building` 固化 `largeSliceApproved`，已在 `building` 重入 `startTask` 不覆盖 `largeSliceApproved` / `approvedGovernancePaths`；
  - 3A：显式 `- **治理变更**：` 精确文件与末尾 `/` 目录前缀放行、自然语言提及治理文件不误放行、未声明受保护路径（含 `.ack.json` 与 `task.json`）在 AGY 与 Codex 双端被拒、无活跃任务放行、旧 `building` 任务无快照字段时正常回退。
- 完成后派独立只读子代理执行 `tlx-verify` 验收并汇报，本片完结即止步。

## 关键文件与接力
- **关键文件**：`src/core/governance.ts`、`src/core/task.ts`、`src/hooks/agy.ts`、`src/hooks/codex.ts`、`src/templates/content.ts`、`.agents/skills/tlx-plan/SKILL.md`、`.agents/skills/tlx-build/SKILL.md`。
- **决策与理由**：① 主动拆分为 Slice 1（3A + 2A，7 个核心文件）与 Slice 2（2C + 2B/4），严格守住单切片 ≤12 核心文件上限而不动用 `--large`；② 放弃复用 `analyzePlanScope` 提取 3A 白名单，改用显式 `- **治理变更**：` 槽位，避免 `.trellis/spec/` 被滤掉及自然语言误放行；③ 将 `.ack.json` 与 `task.json` 直接纳入受保护路径（CLI 在 Node 写盘不走文件写入 Hook，零额外成本）；④ 若后续实战发现显式槽位成本过高或需覆盖子代理，再按复发案例重评。
- **下一步**：停留在 `planning` 态呈交 `plan.md` 等待用户审阅，确认后执行 `node .trellis/bin/cli.js task start guardrails-cleanup` 串行实施。
