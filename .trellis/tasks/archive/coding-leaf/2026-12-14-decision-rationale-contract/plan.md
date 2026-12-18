# Plan: 决策理由与重评前提契约闭环（零新命令）

## 本片目标与改动（仅 1 个可独立验证的最小闭环）
在不新增独立 `tlx decision` 命令或 ADR 目录的前提下，补齐“任务级决策回溯 + 防中途转向假历史 + 长期架构取舍可评估防翻案 + 归档标题可读性”闭环：

1. **轻量文本契约升级**（`src/templates/content.ts`、`src/cli.ts` `SPEC_HELP_TEXT`、本仓 `.agents/skills/tlx-{plan,verify,distill}/SKILL.md`）：
   - `renderPlanTemplate`：将 `已确认决策：<核心结论>` 升级为 `决策与理由：<选 X 弃 Y 的依据及重评前提；实施中若有转向须在归档前回写；无分歧写“无”>`，并移除 `## 不动区与风险` 中重复的“关键取舍”表述。
   - `tlx-plan`：要求落盘 `plan.md` 时将拍板的选/弃依据与重评前提写入 `决策与理由`。
   - `tlx-verify`：第 1 步对照 `plan.md` 与 `git diff` 时，顺查实施中途若有取舍转向是否已回写 `plan.md`（仅只读核查提醒，不改文件）。
   - `tlx-distill` 与 `SPEC_HELP_TEXT`：明确 `.trellis/spec/*.md`（配 `watch: []`）兼任路径绑定的长期架构取舍，记录规则时须附弃选原因与重评前提（区分临时妥协与永久红线）。
2. **`analyzePlanScope` 防误伤弃选方案**（`src/core/task.ts`）：
   - 支持跳过 `## 决策...` 章节，以及跳过 `- **决策与理由**` / `- **已确认决策**`（含英文 `Confirmed Decision(s)` / `Decision(s) & Rationale`）列表项及其缩进子列表（含缩进围栏块），避免在理由中列举弃选文件或参考配置时误触发 12 文件软门禁。
3. **`archiveTask` 自动从 `plan.md` 首行回填可读标题**（`src/core/task.ts`）：
   - 当未显式传 `--title`（`record.title === record.slug`）时，自动解析 `plan.md` 首部 `# Plan: <标题>`（若形如 `<slug> (<可读标题>)` 或 `<slug> — <可读标题>` 或完整可读标题均妥善提取非空文本），同步写入归档 `task.json` 与 `archive/<owner>/index.md`。
4. **单测覆盖与运行时同步**（`test/task.test.ts`、`test/init.test.ts`、`.trellis/bin/`）。

- **留待后续切片**：无

## 不动区与风险
- **不动区**：不改 `AGENTS.md`（保持 `<= 600B`）、不改 `src/hooks/agy.ts`、不改 `src/core/spec.ts` 与 `src/core/diff-tests.ts` 核心算法、不改已有 CLI `Next:` 提示格式（确保零既有测试断言削弱）。
- **风险**：多行缩进决策子列表跳过逻辑需在遇到同级或更外层列表项/标题时准确恢复扫描，通过单测覆盖紧邻的 `- **关键文件**` / `- **下一步**` 不被误跳过。

## 验证方式
- `pnpm run build && node dist/cli.js init --bin-only && pnpm run check` 全绿。
- `node .trellis/bin/cli.js diff-tests` 确认 `Modified/deleted existing tests: none`。
- 独立只读子代理执行 `tlx-verify`，通过后执行 `node .trellis/bin/cli.js task archive decision-rationale-contract` 实测 `index.md` 自动提取本计划中文标题。

## 关键文件与接力
- **关键文件**：`src/templates/content.ts`、`src/core/task.ts`、`src/cli.ts`、`.agents/skills/tlx-plan/SKILL.md`、`.agents/skills/tlx-verify/SKILL.md`、`.agents/skills/tlx-distill/SKILL.md`、`test/task.test.ts`、`test/init.test.ts`
- **决策与理由**：
  - 采用“复用 `plan.md` `决策与理由` + `watch: []` 路由型 Spec”方案，弃选独立 `tlx decision` / `.trellis/decisions/` 目录（无路径 `covers:` 召回易沦为只写不读的死文档，且增加第 4 套概念负担）；若未来跨仓检索决策出现结构化查询刚需再重评。
  - 弃选往 `archive/<owner>/index.md` 表格塞决策列（单切片常含 2~3 条多行决策，硬抽一行会截断或撑爆 Markdown 表格），改为 `archiveTask` 在 `title === slug` 时从 `# Plan:` 提取可读标题，跨历史搜决策直接走 `rg "决策与理由" .trellis/tasks/archive`。
  - 中途转向回写 `plan.md` 由主编码代理负责，只读 `tlx-verify` 仅做 `plan.md` vs `git diff` 一致性核查，守住只读子代理边界。
- **下一步**：用户已许可本收敛方案，执行 `node .trellis/bin/cli.js task start decision-rationale-contract` 进入编码。
