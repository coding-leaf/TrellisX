# Plan: Streamline TrellisX docs and templates

## 给人看（确认后再动工）

### 1. 改动链路图

```mermaid
flowchart LR
    A["模板单源 (修改)"] --> B["本仓流程与内置 Skill 同步 (修改)"]
    B --> C["tlx skill sync 投影至运行目录"]
    D["项目入口 README (修改)"] --> E["无冗余、无死模板引用"]
```

### 2. 决策与变化表

| 场景 / 瓶颈 | 改动前 | 改动后（收益与代价） |
| :--- | :--- | :--- |
| 项目 README 速查 | 命令表塞满内部实现细节；冷启动门机制重复写 2 遍；MVP-1 路线图占 20%+ 篇幅 | 命令表回归“一句话作用”；冷启动门合为单处说明；MVP-1 压成 3 行要点（人眼扫读更快，细节留给源码与 Spec） |
| 工作流规范（面向所有初始化项目） | 末尾“运行期状态注入与隔离”占全文件近 1/3，混入 Hook 内部实现原理 | 压成 3 条极简行为边界（何时拦截、怎么解锁、收尾查什么），减少目标项目 AI 阅读税 |
| 独立验收 `delivery.md` 模板断层 | 验收 Skill 要求“按模板完整填写”，但代码里存在未被调用的死模板，业务项目里找不到模板 | **方案 A**：将 `delivery.md` 5 个必备章节浓缩内联到验收 Skill，删除未使用的死模板函数（消除悬空指引，零额外文件） |
| 规划模板与 Spec 同步 Skill | `plan.md` 模板标题夹带长段教学括号；Spec 同步 Skill 复述 `covers/watch` 细节 | 精简引导语与重复解释，保留全部硬约束（含模板占位符门禁与先删后补红线） |

### 3. 不动区与能力边界、风险与取舍
- **不动区与能力边界**：
  - 不改 [AGENTS.md](file:///d:/code/Workspace/TrellisX/AGENTS.md)（已仅 23 行常驻硬规则）与 `TEMPLATE_AGENTS_MD`、`TEMPLATE_AGY_HOOKS_JSON`；
  - 不改 3 份核心契约 Spec 内容（`agy-hook-contract.md`、`spec-ack-contract.md`、`task-session-contract.md`），不改任何运行时业务逻辑、CLI 参数或 Hook 行为；
  - 不碰 `.trellis/tasks/archive/` 历史归档。
- **取舍/风险**：
  - 删除未使用的 `renderDeliveryTemplate` 导出属于极低风险 API 清理（全仓及测试均无调用方）；若未来需要命令生成 `delivery.md` 骨架，再按需引入（否决了当前“加新子命令/在 start 时预生成空交付单”的方案 B，避免增加无用文件与仪式感）；
  - 精简 `renderPlanTemplate` 时必须保留 `PLAN_PLACEHOLDER_MARKER` 占位标记，防止破坏未填 plan 的启动闸门。

### 4. 验收证据（Proof）
- **命令验证**：
  - `pnpm run typecheck && pnpm test && pnpm run build` — 全部通过，且编译产出最新 `dist/`；
  - `tlx skill sync` — 本仓 `.trellis/skills/*` 干净同步至 `.agents/skills/*`；
  - `tlx spec check && tlx diff-tests` — 3 份受监控 Spec 保持最新、无已有测试断言被削弱或删除；
  - 核对 `README.md`、`.trellis/workflow.md` 及 `src/templates/content.ts` 对应常量内容一致，且无 `renderDeliveryTemplate` 残留引用。
- **视觉/交互验证**：无（纯文档与模板文本）。

---

## 给 AI 看（执行、关联与接力）

### 改动清单与顺序
1. `src/templates/content.ts` — 精简 `TEMPLATE_WORKFLOW_MD`、`renderPlanTemplate`（保留 `PLAN_PLACEHOLDER_MARKER`）、`CORE_SKILLS["tlx-verify"]`（内联 `delivery.md` 5 节必备结构）、`CORE_SKILLS["tlx-sync-spec"]`（去重 `covers/watch` 细节），移除未使用的 `renderDeliveryTemplate` 导出。
2. `README.md` — 精简命令表单元格、合并冷启动门重复说明、将 MVP-1 路线图压缩为 3 行要点。
3. `.trellis/workflow.md` — 与 `TEMPLATE_WORKFLOW_MD` 保持一致。
4. `.trellis/skills/tlx-verify/SKILL.md` 与 `.trellis/skills/tlx-sync-spec/SKILL.md` — 与 `CORE_SKILLS` 保持一致。
5. 运行 `tlx skill sync` 更新 `.agents/skills/tlx-verify/SKILL.md` 与 `.agents/skills/tlx-sync-spec/SKILL.md`。
6. 运行 `pnpm run typecheck && pnpm test && pnpm run build && tlx spec check && tlx diff-tests`，随后由只读验收产出 `delivery.md`。

### 关联 Spec / Skill / Research
- Spec（`tlx spec match` 显式匹配结果）：无命中（`src/templates/content.ts` 与文档不在现有 3 份契约 Spec 的 `covers:` 中；修改不触及 `src/hooks/agy.ts`、`src/core/spec.ts`、`src/core/glob.ts`、`src/core/task.ts`）。
- Skill：`.trellis/skills/tlx-plan/SKILL.md`、`.trellis/skills/tlx-verify/SKILL.md`。
- 调研记录：无。

### Handoff 快照（阶段切换/开新会话前更新，保持精炼）
- **当前环节**：`planning`（待用户确认 `plan.md` 后于下一轮执行 `tlx task start streamline-docs`）
- **已确认决策**：方案 A（`delivery.md` 必备章节内联进 `tlx-verify` 并删除未用的 `renderDeliveryTemplate`）；`README.md` 的 MVP-1 路线图压缩为 3 行；按 TrellisX 标准流程执行。
- **关键文件**：`src/templates/content.ts`、`README.md`、`.trellis/workflow.md`、`.trellis/skills/tlx-verify/SKILL.md`、`.trellis/skills/tlx-sync-spec/SKILL.md`
- **下一步**：用户批准后运行 `tlx task start streamline-docs`，按改动清单实施、构建验证并做独立只读 `tlx-verify`。
