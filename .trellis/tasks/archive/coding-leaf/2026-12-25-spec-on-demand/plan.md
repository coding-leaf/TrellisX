# Plan: Spec 按需浮出与正面 Skill 收口

## 本片目标与改动
让真实项目中的 `.trellis/spec/` 路径暗坑卡片能够按需自然浮出，同时保持全正面 Skill 引导、零强制写文档越权，以及零 Spec 仓的 O(1) `spec check` 静默短路；完成后同步更新本机所有已使用 TrellisX 的仓库。

1. **正面重构 `tlx-verify`（[src/templates/content.ts](src/templates/content.ts) & `.agents/skills/tlx-verify/SKILL.md`）**：
   - 收尾按三类正面信号盘点沉淀候选：① 新定型或变更跨模块/双端契约（字段、枚举、路由、缓存键）；② 遇到跨文件或外部依赖隐性暗坑；③ 本轮经历打回返工或用户纠偏。
   - 命中时列出 1–2 个候选落点（优先单测或校验，路径暗坑提议 `.trellis/spec/<domain>.md`），交由用户确认后走 `tlx-distill`（无命中则略过）。
2. **正面扩宽 `tlx-distill` 与 `TEMPLATE_AGENTS_MD`（[src/templates/content.ts](src/templates/content.ts) & `.agents/skills/tlx-distill/SKILL.md`）**：
   - 将 `tlx-distill` 触发范围扩展至首次定型跨端契约与遇到外部/平台暗坑；明确长篇 `docs/` 场景仅抽炼绑定具体目录的高密度契约与暗坑条目为单页 `.trellis/spec/<domain>.md`，先在对话亮草稿经确认后落盘并执行 `spec ack`。
   - 全文改用正面祈使表述（描述触发条件、执行步骤与产出形态）。
   - `TEMPLATE_AGENTS_MD` 的 `tlx-distill` 条目同步点明 `.trellis/spec/` 路径暗坑落点。
3. **`task archive` 1 行非阻断 Spec 轻提示（[src/core/spec.ts](src/core/spec.ts) & [src/cli.ts](src/cli.ts)）**：
   - 在 `src/core/spec.ts` 新增导出 `findArchiveSpecTipAreas(repoRoot, baseCommit)`，复用 `discoverSpecs`、`deriveModuleArea`、`matchesAnyGlob` 与 `resolveGitCommit`：
     - 0-Spec 仓：仅当本次改动覆盖 ≥2 个独立源码模块目录时返回这些目录（单目录/文档小改保持静默）。
     - 已有 Spec 仓：返回本次改动中未被任何 scoped Spec 覆盖的源码模块目录。
     - 非 git 仓或无有效改动时返回空数组，永不阻断归档。
   - `src/cli.ts` 的 `task archive` 在输出 `Archived` / `Index updated` 后，仅当 `tipAreas.length > 0` 时附 1 行 `Tip` 提醒按需走 `tlx-distill` 亮草稿生成 `.trellis/spec/<domain>.md`。
4. **完成后批量同步本机已使用 TrellisX 的 8 个老仓**（仅对含 `.trellis/bin/cli.js` 与 `.agents/skills/tlx-plan` 的真 TrellisX 仓执行 `init --force --hooks`，对已有 `.codex/hooks.json` 的 7 个仓附加 `--codex-hooks`；不触碰各仓 `AGENTS.md`、自建 Skill/Hook、Spec 及任务；不触碰 8 个非 TrellisX 的旧 `.trellis` 目录）：
   - `D:\code\Workspace\AndroidProjectEND\workspace`（含 Codex）
   - `D:\code\Workspace\AndroidProjectProduct\NotePad`（含 Codex）
   - `D:\code\Workspace\AndroidProjectProduct\Task04`（含 Codex）
   - `D:\code\Workspace\j2ee-final-wms-purchase`（含 Codex）
   - `D:\code\Workspace\JD\Workspace`（含 Codex）
   - `D:\code\Workspace\pulsehub`（含 Codex）
   - `D:\code\Workspace\wms-review-s3`（仅 AGY Hooks）
   - `D:\code\Workspace\xray-panel`（含 Codex）

## 不动区与风险
- `checkSpecs`、`spec check --strict` 与 `Stop` Hook 的 0-Spec O(1) 短路逻辑保持不变，避免噪音或诱发模型未经确认自建 Spec。
- 本仓根 `AGENTS.md` 保持 `<= 600 B`；不新增 CLI 命令或标志。
- 批量同步 8 个老仓仅更新工作区受管文件（`.trellis/bin/`、`.agents/skills/tlx-*`、`.agents/hooks.json` / `.codex/hooks.json`），不替老仓自动 `git commit` 或 `git push`；若某老仓存在未提交冲突或坏配置会先跳过并如实汇报。
- **留待后续切片**：治理文件写保护（3A）、单独限制 `--large` 与 `spec ack`（2A/2C）。

## 验证方式
- `pnpm run clean && pnpm run build && node dist/cli.js init --bin-only && pnpm run check` 全绿（含 `repo-invariants` 校验 `CORE_SKILLS` 与 `.agents/skills/tlx-*/SKILL.md`、`.trellis/bin/` 逐字节同步与 `AGENTS.md <= 600 B`）。
- 在 `test/spec.test.ts` 与 `test/task.test.ts` 补单测覆盖：0-Spec 单目录静默、0-Spec 跨 ≥2 目录输出 `Tip`、已有 Spec 仓覆盖目录静默与未覆盖新目录输出 `Tip`、非 git 仓与失效 `baseCommit` 回退安全。
- 对 8 个本地 TrellisX 老仓逐一核对同步退出码与 `git status --short` 变动范围（确认零覆盖 `AGENTS.md`）。

## 关键文件与接力
- **关键文件**：`src/templates/content.ts`、`.agents/skills/tlx-verify/SKILL.md`、`.agents/skills/tlx-distill/SKILL.md`、`src/core/spec.ts`、`src/cli.ts`、`test/spec.test.ts`、`test/task.test.ts`。
- **决策与理由**：将 0→1 轻提示放在 `task archive` 尾部而非 `Stop` Hook 或 `spec check`，是因为 `Stop` Hook 强制续跑易诱发模型擅自建 Spec 或自跑 `spec ack`，且 `spec check --strict` 须保持零 Spec 仓 CI 零误报；`task archive` 处于闭环收尾自然节点，1 行非阻断提示兼顾召回率与克制度。若未来实战仍频繁遗漏 Spec 沉淀，再重评是否于 `tlx-verify` 输出强制结构化段落。
- **下一步**：呈交本计划与正面 Skill 草稿待用户审阅，确认后执行 `node .trellis/bin/cli.js task start spec-on-demand` 串行实施并按 `tlx-verify` 验收，随后批量同步 8 个本地 TrellisX 仓。
