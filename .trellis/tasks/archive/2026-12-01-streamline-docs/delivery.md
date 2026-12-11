# Delivery: Streamline TrellisX docs and templates

> 验收角色：独立只读验收（未修改任何源码、测试或业务文档）
> 对应计划：[plan.md](file:///d:/code/Workspace/TrellisX/.trellis/tasks/2026-12-01-streamline-docs/plan.md)

## Spec 标脏摘要（`tlx spec check` & `tlx spec match`）

- `tlx spec match`（无参，git-diff 模式，targets: 13）：`Matched scoped Specs: (none)`
- `tlx spec check`：`Spec Check: all 3 watched spec(s) are up to date.`（另附 `FYI 未关联 Spec 的改动区域（仅供参考）：src/templates/`）
- 结论：3 份核心契约 Spec（`agy-hook-contract.md`、`spec-ack-contract.md`、`task-session-contract.md`）均未修改且保持最新，无需 `tlx-sync-spec`。

## 1. 测试断言审计

- **`tlx diff-tests` 实测输出**：
  ```text
  Test Assertion Diff Audit:
    Modified/deleted existing tests: none
  ```
- **已有测试变更/删除**：无（零测试文件被修改或删除，无任何断言削弱）。
- **新增覆盖**：本次为纯文档/模板文本精简及未引用死导出清理，未新增单测；已通过既有 18 项单测与独立临时目录回归脚本覆盖模板产出、占位符闸门与 Skill 投影一致性。

## 2. 改动与偏离

- **是否偏离 `plan.md`**：**无偏离**。全部修改严格落在 `plan.md` 清单的 7 个文件内：
  - [src/templates/content.ts](file:///d:/code/Workspace/TrellisX/src/templates/content.ts)：精简 `TEMPLATE_WORKFLOW_MD`、`renderPlanTemplate`（保留 `<!-- tlx:template-placeholder -->`）、`CORE_SKILLS["tlx-verify"]`（按方案 A 内联 `delivery.md` 5 节必备结构）、`CORE_SKILLS["tlx-sync-spec"]`，并移除未使用的 `renderDeliveryTemplate` 导出。
  - [README.md](file:///d:/code/Workspace/TrellisX/README.md)：精简核心命令表、合并冷启动门重复说明、MVP-1 路线图压缩为 3 行要点。
  - [.trellis/workflow.md](file:///d:/code/Workspace/TrellisX/.trellis/workflow.md)：与 `TEMPLATE_WORKFLOW_MD` 逐字节同步。
  - [.trellis/skills/tlx-verify/SKILL.md](file:///d:/code/Workspace/TrellisX/.trellis/skills/tlx-verify/SKILL.md) 与 [.trellis/skills/tlx-sync-spec/SKILL.md](file:///d:/code/Workspace/TrellisX/.trellis/skills/tlx-sync-spec/SKILL.md)：与 `CORE_SKILLS` 逐字节同步，并已通过 `tlx skill sync` 投影至 `.agents/skills/` 对应文件。
- **不动区核查**：
  - [AGENTS.md](file:///d:/code/Workspace/TrellisX/AGENTS.md)、`TEMPLATE_AGENTS_MD`、`TEMPLATE_AGY_HOOKS_JSON`：均零改动。
  - 3 份核心契约 Spec、运行时业务代码（`src/core/`、`src/hooks/`、`src/cli.ts`）：均零改动。
  - `.trellis/tasks/archive/` 历史归档：本次 diff 未触及（`git status -uall` 中可见前序任务 `2026-12-01-cold-start-turn-gate` 的未跟踪归档文件，属提交前既有工作区状态）。
- **前后行数与字节变化（基准：`HEAD` `60cdbb3` vs 当前工作区）**：

| 文件 | 行数变化 | 字节变化（LF 归一化） | 说明 |
| :--- | :--- | :--- | :--- |
| `README.md` | 52 → 46（-6） | 4,678 B → 3,002 B（-1,676 B / -35.8%） | 命令表与路线图去冗余 |
| `.trellis/workflow.md` | 37 → 34（-3） | 3,733 B → 2,878 B（-855 B / -22.9%） | 运行期闸门压成 3 条边界 |
| `.trellis/skills/tlx-verify/SKILL.md` | 17 → 22（+5） | 1,226 B → 1,802 B（+576 B / +47.0%） | 方案 A 内联 `delivery.md` 5 节结构 |
| `.trellis/skills/tlx-sync-spec/SKILL.md` | 14 → 14（0） | 1,488 B → 1,263 B（-225 B / -15.1%） | 精简 `covers/watch` 复述 |
| `.agents/skills/tlx-verify/SKILL.md` | 17 → 22（+5） | 1,226 B → 1,802 B（+576 B / +47.0%） | 与 `.trellis/skills` 逐字节一致 |
| `.agents/skills/tlx-sync-spec/SKILL.md` | 14 → 14（0） | 1,488 B → 1,263 B（-225 B / -15.1%） | 与 `.trellis/skills` 逐字节一致 |
| `src/templates/content.ts` | 263 → 233（-30） | 15,419 B → 12,916 B（-2,503 B / -16.2%） | 原始磁盘 CRLF 为 13,149 B（含 233 个 `\r`） |

## 3. 行为验货

| 场景 | 预期 | 实测证据 |
| :--- | :--- | :--- |
| 类型检查、单测与构建（`pnpm run typecheck && pnpm test && pnpm run build`） | 全部通过且产出最新 `dist/` | ✅ `tsc -p tsconfig.test.json --noEmit` 通过；`node --test` 18/18 通过（10,109.9ms）；`tsc` 构建退出码 0（注：首跑时 test 8 偶发 Windows 临时目录 `ENOTEMPTY` 清理抖动，重跑即 18/18 稳定通过） |
| 模板单源与本仓文件一致性 | `dist/templates/content.js` 导出与 `.trellis/workflow.md`、`.trellis/skills/*`、`.agents/skills/*` 一致 | ✅ Node 实测 `TEMPLATE_WORKFLOW_MD`、`CORE_SKILLS["tlx-verify"]`、`CORE_SKILLS["tlx-sync-spec"]` 与本仓 `.trellis/` 及 `.agents/` 对应文件均 `exact=true`、`lfEq=true`（均为 LF）；未改动的 `tlx-plan`/`tlx-distill` 为 `lfEq=true`（磁盘为 Windows 检出 CRLF） |
| `renderPlanTemplate` 占位符门禁 | `renderPlanTemplate("demo")` 保留 `<!-- tlx:template-placeholder -->` | ✅ `dist/templates/content.js` 实测 `renderPlanTemplate("demo").includes("<!-- tlx:template-placeholder -->") === true`，与 `src/core/task.ts` 的 `PLAN_PLACEHOLDER_MARKER` 一致 |
| 死模板导出清理 | 全仓源码/构建产物无 `renderDeliveryTemplate` 残留引用 | ✅ `"renderDeliveryTemplate" in content === false`；`rg -n --no-ignore --hidden --glob '!.git' --glob '!node_modules' "renderDeliveryTemplate" .` 仅命中本次任务 `plan.md` 历史决策说明，源码/测试/`dist/`/`dist-test/` 零残留 |
| Spec 与测试审计 | Spec 全绿且无已有测试削弱 | ✅ `tlx spec check` 3/3 up to date；`tlx diff-tests` 输出 `Modified/deleted existing tests: none` |

- **相邻流程防回归抽查**（在独立 OS 临时目录中调用 `dist/`，未污染工作区）：
  1. **新项目 `initProject` + 技能投影流程**：`initProject(tmp, { force: false })` 产出的 `.trellis/workflow.md` 与本仓 `.trellis/workflow.md` 逐字节一致；`.agents/skills/tlx-verify/SKILL.md` 与 `.agents/skills/tlx-sync-spec/SKILL.md` 均与 `.trellis/skills/*` 逐字节一致。
  2. **`createTask` → 未填 `plan.md` 调 `startTask` 占位符拦截流程**：`createTask` 产出的 `plan.md` 包含 `PLAN_PLACEHOLDER_MARKER`，直接调用 `startTask` 被确定性拦截并抛出 `still contains the untouched template placeholder (<!-- tlx:template-placeholder -->)` 错误，启动闸门未受精简影响。
- **UI 截图核查**：不适用（纯文档与模板文本）。

## 4. 独立分级

- **Blocker**：`0`（无）
- **Nit**：`3`
  1. [plan.md](file:///d:/code/Workspace/TrellisX/.trellis/tasks/2026-12-01-streamline-docs/plan.md#L58) 底部 `Handoff 快照` 仍写 `当前环节：planning`，未随 `tlx task start` 同步刷新（即将归档，属轻量文档时效项）。
  2. Windows `core.autocrlf` 换行差异：`tlx skill sync` 以 LF 写入 `.agents/skills/*/.tlx-managed`，使 4 个 `.tlx-managed` 在 `git status --short` 中标为 `M` 但 `git diff` 为空；且 `src/templates/content.ts` 磁盘为 CRLF、本次修改的 Markdown 为 LF（Git 提交时会按配置归一化，不影响运行）。
  3. 既有单测环境偶发抖动：首次执行 `pnpm test` 时 `test/agy-hook.test.ts` 第 8 条用例在临时目录清理阶段抛出 Windows `ENOTEMPTY`（`rmdirSync`），重跑后 18/18 全绿；与本次改动无关，后续可按需在测试清理处加 `maxRetries`。

## 5. 0.1% 风险自白（必填）

- **没测到的边界**：
  - 未在真实新开 Agent 会话中实际用精简后的 `tlx-verify` / `tlx-sync-spec` Skill 跑完多轮复杂跨模块任务来验证模型遵循度是否因字数压缩出现细微漂移；
  - 未直接对本仓工作区执行 `tlx skill sync`（遵循只读验收约束，改由检查现有 `.agents/skills/` 逐字节一致性 + 隔离临时目录实测 `initProject` 投影与单测第 10 项覆盖）。
- **隐含假设**：
  - 假设不存在外部脚本通过直接 `import { renderDeliveryTemplate } from "trellisx/dist/templates/content.js"` 引用已删除的内部导出；
  - 假设目标项目用户或 AI 通过 `tlx-verify/SKILL.md` 内联的 5 节提纲即可产出结构一致的 `delivery.md`，不再需要单独的模板生成函数。
- **最建议人瞄一眼的 1~2 处**：
  1. [src/templates/content.ts](file:///d:/code/Workspace/TrellisX/src/templates/content.ts#L138-L150) 与 [.trellis/skills/tlx-verify/SKILL.md](file:///d:/code/Workspace/TrellisX/.trellis/skills/tlx-verify/SKILL.md#L16-L22) 中内联的 `delivery.md` 5 节措辞，确认信息密度与后续验收口味完全符合预期；
  2. [README.md](file:///d:/code/Workspace/TrellisX/README.md#L15-L46) 精简后的核心命令表与 3 行 MVP-1 路线图，确认没有删掉你希望保留给外部读者的关键卖点。
