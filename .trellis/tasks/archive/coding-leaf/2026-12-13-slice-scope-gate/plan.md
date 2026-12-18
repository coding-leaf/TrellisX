# Plan: Add plan slice scope soft gate and finalize tlx-plan/distill

## 本片目标与改动（收束档位 B）
合并当前未提交的 `tlx-plan` / `tlx-distill` 改写，并为 `task start` 增加跨宿主、零依赖的**大切片软门禁（`--large` 显式放行）**，把“AI 惯性塞超级大切片”拦在编码前、同时对正常小切片零摩擦：

1. **反合理化 Skill 与 `plan.md` 模板**（`src/templates/content.ts` + 本仓 `.agents/skills/tlx-{plan,distill}/SKILL.md`）：
   - `tlx-plan` 补齐具象拆片红线（横跨多个独立子系统/中间件、含多套独立验收维度、或拟触达核心文件超 ~12 个时，禁止以“一次性搭好底座”为由塞入单 task，必须先列拆片路线并只落第一片）；明确 `task start` 触发大切片拦截时优先拆片，仅在用户明确同意后才用 `--large`。
   - `renderPlanTemplate` 在目标节补齐“拟触达核心文件 <= 12”提示与显式 `留待后续切片` 槽位。
   - 保留已改写的 `tlx-distill`（面向未来的可执行规则 + 四层分流 + 先亮草稿再落盘）。
2. **`task start` 大切片软门禁**（`src/core/task.ts`、`src/core/flags.ts`、`src/cli.ts`）：
   - `src/core/task.ts` 新增纯检测函数 `analyzePlanScope(planText)`：
     - **过滤非目标区**：跳过 `不动区 / 风险 / 关联 Spec / 后续切片 / 暂不做` 章节及 `留待后续切片` 行，并排除 `plan.md` / `delivery.md` / `task.json` / `cli.js` / `.trellis/spec/*` 引用，避免写清楚“不做什么”反而触发误报。
     - **双信号软阈值（均默认 `12`）**：统计活跃章节内去重后的**拟触达文件路径数**（`> 12`）与 **ASCII 目录树节点数**（`[├└]──`，`> 12`）；命中任一项即判为疑似超级大切片。
   - `startTask` 新增可选参数 `large?: boolean`：未传 `--large` 且命中阈值时拒绝启动，打印命中的具体数量、拆片建议以及 `<cli> task start <slug> --large` 放行命令（遵循 `repoCliCommand`，零硬编码命令）。
   - `src/core/flags.ts` 的 `BOOLEAN_FLAGS` 新增 `"large"`；`src/cli.ts` 将 `--large` 接入 `task start` 并同步 `HELP_TEXT`。
3. **测试与仓内运行时同步**（`test/task.test.ts` + `.trellis/bin/`）：
   - 补充单测覆盖：正常小切片 / 极简计划零阻碍、文件数超限拦截、目录树超限拦截、`不动区/留待后续切片` 不误报、`--large` 正常放行。
   - 构建并 `node dist/cli.js init --bin-only` 同步本仓 `.trellis/bin/`。

- **留待后续切片**：编码期 `Stop` / `tlx-verify` 实际文件数爆仓提醒（档位 C，当前不做）。

## 不动区与风险
- **不动区**：不改 `src/hooks/agy.ts`、`AGENTS.md`（严守 `<= 600B`）、`src/core/spec.ts`、`src/core/diff-tests.ts`；不修改 `D:\code\Workspace\JD\Workspace` 的任何业务/任务文件（仅只读/拦截态试跑验手感）。
- **风险与取舍**：
  - 刻意**不卡 `plan.md` 字节数或行数**（实测历史正常计划也在 60–88 行 / 5–12 KB），避免误伤正常说明或倒逼 AI 写更空洞的大切片。
  - 若 AI 故意不列任何路径与目录树、只写一句空话“搭完整个 M0”，静态扫描拦不住——这属于 `tlx-plan` 协作审查职责，不引入重型解析或猫鼠对抗。

## 验证方式
1. `pnpm run check`（`typecheck` + `build` + 全部单测含 `repo-invariants` + `spec check --strict`）全绿。
2. 在 `D:\code\Workspace\JD\Workspace` 下直接用新构建的 `node d:\code\Workspace\TrellisX\dist\cli.js task start m0-backend-foundation` 实测试跑：预期被拦截并清晰报出拟触达文件数与目录树节点数，且 `m0-backend-foundation/task.json` 保持 `planning` 不变。

## 关键文件与接力
- **关键文件**：`src/core/task.ts`、`src/core/flags.ts`、`src/cli.ts`、`src/templates/content.ts`、`.agents/skills/tlx-plan/SKILL.md`、`.agents/skills/tlx-distill/SKILL.md`、`test/task.test.ts`
- **已确认决策**：采用档位 B（模板+Skill 反合理化 + `task start` 轻量 `--large` 软门禁），合并未提交的 `tlx-plan` / `tlx-distill` 改写，并用 JD 仓 `m0-backend-foundation` 试跑验手感。
- **下一步**：用户确认本 `plan.md` 后，执行 `node .trellis/bin/cli.js task start slice-scope-gate` 解锁实施。
