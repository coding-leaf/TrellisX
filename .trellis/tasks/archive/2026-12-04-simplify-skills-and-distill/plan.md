# Plan: Remove .trellis/skills layer, default .agents/hooks.json, and refine distillation

## 给人看（确认后再动工）

### 1. 改动链路图

```mermaid
flowchart LR
    Init["tlx init [--force]"] --> Skills[".agents/skills/tlx-*/SKILL.md (直写, 去中间层)"]
    Init --> HooksCheck{"已存在 .agent/hooks.json 且无 .agents/hooks.json ?"}
    HooksCheck -- 否（默认/新仓） --> Plural[".agents/hooks.json (合并/写入)"]
    HooksCheck -- 是（老仓兼容） --> Legacy[".agent/hooks.json (原位合并, 不建双份)"]
    Plural --> Tip["提示 /hooks 重新信任 + 新开会话"]
    Legacy --> Tip
```

### 2. 决策与变化表

| 场景 / 瓶颈 | 改动前 | 改动后（收益与代价） |
| :--- | :--- | :--- |
| 内置 Skill 落盘与管理 | 先写 `.trellis/skills/*`，再通过 `skill-sync` 1→1 拷贝到 `.agents/skills/*` 并生成 `.tlx-managed`（仓库存双份文件且易生换行噪音） | `tlx init` 直接写入 `.agents/skills/tlx-*/SKILL.md`（存在则跳过，`--force` 覆盖）；彻底移除 `.trellis/skills/`、`tlx skill sync` 与 `.tlx-managed`。收益：单一真相源、零漂移；代价：无内置 `_disabled` 同步器，停用 Skill 直接按开放标准移出 `.agents/skills/`。 |
| Hooks 文件单复数分裂 | `tlx init` 固定写单数 `.agent/hooks.json`，与复数 `.agents/skills/` 割裂 | 新仓默认写复数 `.agents/hooks.json`；若老仓已存在 `.agent/hooks.json` 且无 `.agents/hooks.json`，原位合并避免双份触发；若两者并存则合并 `.agents/hooks.json` 并发出整合警告。变更后 CLI 提醒在宿主中执行 `/hooks` 重新信任并新开会话。本仓同步将 `.agent/hooks.json` 迁移至 `.agents/hooks.json`。 |
| 项目经验分流规则 | `tlx-distill` 将“本地暗坑”塞进 Skill、Spec 仅记冷契约，导致强绑代码路径的踩坑失去路由与自动标脏 | 确立四层分流：**确定性代码防线 → Spec（契约 + 模块局部暗坑，按路径路由并随代码标脏）→ `AGENTS.md`（极简跨仓全局红线）→ Skill（跨模块/动词型动作套路）**；同步更新模板与本仓 `tlx-distill`、`.trellis/spec/README.md`。 |

### 3. 不动区、风险与取舍
- **不动区与边界**：
  - 不做 `.claude/skills/` 兼容层，不做多宿主 Hook 抽象；
  - 不触碰 `src/hooks/agy.ts`、`src/hooks/shell.ts`、`src/hooks/agy-runtime.ts`、`src/hooks/agy-transcript.ts`、`src/core/task.ts`、`src/core/session.ts`、`src/core/spec.ts`、`src/core/diff-tests.ts`；
  - `README.md` 底部 `MVP-1 路线图` 保留不动，避免扩大文档改动面。
- **风险与取舍**：
  - **破坏性 CLI 变更**：移除 `tlx skill sync` 子命令（已有调用方若运行会报 `Unknown command "skill"`），符合当前 MVP-0 纯减法拍板。
  - **测试文件替换**：原 `test/skill-sync.test.ts` 的 `syncSkills` 用例随模块删除而移除，改为独立的 `test/init.test.ts` 完整覆盖新 `initProject` 行为（直写 `.agents/skills/`、保护手工同名 Skill、默认 `.agents/hooks.json`、老仓 `.agent/hooks.json` 原位合并、双份警告、畸形 JSON 警告与 `--force` 修复）；`tlx diff-tests` 会如实报告该测试文件替换，在 `delivery.md` 中显式说明。
  - **本仓 Hook 迁移生效前提**：本仓 `.agent/hooks.json` 迁至 `.agents/hooks.json` 后，当前运行中的 AGY 会话可能仍缓存旧路径，归档后需执行 `/hooks` 重新信任并新开会话。

### 4. 验收证据（Proof）
- **命令验证**：
  - `pnpm run typecheck` — 0 错误
  - `pnpm run build` — 成功产出 `dist/`（更新全局链接的 `tlx`）
  - `pnpm test` — 全部单测通过（含新增 `test/init.test.ts` 与既有 `test/agy-hook.test.ts` 等全绿）
  - `tlx spec check && tlx diff-tests` — 所有 watched Spec 均 up to date；测试差异仅包含计划内的 `test/skill-sync.test.ts` → `test/init.test.ts` 替换
  - 额外核验：`rg -n "skill-sync|skill sync|\.trellis/skills|\.tlx-managed" src/ test/ .agents/ .trellis/spec/ README.md AGENTS.md` 零残留命中
- **视觉/交互验证**：无（纯 CLI / 模板 / 文档改动）。

---

## 给 AI 看（执行、关联与接力）

### 改动清单与顺序
1. **移除中间层模块**：删除 `src/core/skill-sync.ts`。
2. **`src/core/init.ts`**：
   - 移除 `syncSkills` 导入与调用；`InitResult` 移除 `syncedSkills` / `skippedManualSkills`，新增 `hooksPath: string`。
   - 内置 `CORE_SKILLS` 直接通过 `writeIfMissingOrForce` 写入 `.agents/skills/${skillName}/SKILL.md`（默认保护已有文件，`--force` 覆盖）。
   - 解析 hooks 路径：默认 `.agents/hooks.json`；若 `.agents/hooks.json` 不存在且 `.agent/hooks.json` 存在则原位合并 `.agent/hooks.json`；若两者同时存在则合并 `.agents/hooks.json` 并追加 `warnings` 提示合并清理。
3. **`src/cli.ts`**：
   - 移除 `syncSkills` 导入、`HELP_TEXT` 中的 `tlx skill sync`、以及 `cmd === "skill"` 分支。
   - 更新 `tlx init` 输出：移除 `Synced skills` 行；当 `res.created.includes(res.hooksPath)` 时输出提示（变更了 `${res.hooksPath}`，请运行 `/hooks` 重新信任并新开会话）。
4. **`src/templates/content.ts`**：
   - 更新 `CORE_SKILLS["tlx-distill"]` 为四层分流（确定性代码防线 → Spec 契约与模块局部暗坑 → `AGENTS.md` 极简全局红线 → `.agents/skills/<name>/` 跨模块动作套路），移除 `.trellis/skills/` 与 `tlx skill sync` 引用。
   - 更新 `TEMPLATE_SPEC_README`：补充说明 Spec 同时承载模块级局部暗坑与不变量（`## 暗坑与约束`），随 `watch:` 自动防腐。
5. **本仓资产与文档同步（与模板保持单一真相）**：
   - 删除本仓 `.trellis/skills/` 目录及 `.agents/skills/*/.tlx-managed`（4 个标记文件）。
   - 迁移本仓 `.agent/hooks.json` → `.agents/hooks.json`（删除空 `.agent/` 目录）。
   - 同步更新本仓 `.agents/skills/tlx-distill/SKILL.md`、`.trellis/spec/README.md`、`AGENTS.md`（更新 `.agents/hooks.json` 路径引用）、`README.md`（更新 `tlx init` 说明、删 `tlx skill sync` 行、更新 Hook 迁移与 `/hooks` 提醒）。
   - 同步 1 行注释/契约：`src/hooks/agy-guard.ts` 顶部注释与 `.trellis/spec/agy-hook-contract.md` 第 8 行（`.agents/hooks.json`，兼容老仓 `.agent/hooks.json`），随后执行 `tlx spec ack .trellis/spec/agy-hook-contract.md`。
6. **测试覆盖**：
   - 删除 `test/skill-sync.test.ts`，新增 `test/init.test.ts`，覆盖：
     1. 新仓 `initProject` 直写 4 个内置 Skill 到 `.agents/skills/`，不创建 `.trellis/skills/`、`.tlx-managed`、`.agent/`，并默认创建 `.agents/hooks.json`；
     2. 默认保留已存在的同名手工 Skill 与手工其他 Skill，仅 `--force` 覆写内置 Skill；
     3. 老仓仅存在 `.agent/hooks.json` 时原位合并，不新建 `.agents/hooks.json`；
     4. 同时存在 `.agents/hooks.json` 与 `.agent/hooks.json` 时合并前者并输出冲突警告；
     5. 既有 hooks.json 为畸形 JSON 时明确警告并在 `--force` 时修复。

### 关联 Spec / Skill / Research
- Spec（`tlx spec match` 命中）：`.trellis/spec/agy-hook-contract.md`（由 `src/hooks/agy-guard.ts` 命中）
- Skill：`.agents/skills/tlx-plan/SKILL.md`、`.agents/skills/tlx-verify/SKILL.md`、`.agents/skills/tlx-sync-spec/SKILL.md`

### Handoff 快照
- **当前环节**：`planning`（已落盘 `plan.md`，等待用户下轮确认）
- **已确认决策**：砍 `.trellis/skills/` 与 `skill-sync`；不做 `.claude/skills/` 或多宿主 Hook 抽象；默认 `.agents/hooks.json` 且老仓原位合并；确立四层经验分流并同步 `tlx-distill` 与 `spec/README.md`。
- **关键文件**：`src/core/init.ts`、`src/core/skill-sync.ts`、`src/cli.ts`、`src/templates/content.ts`、`test/skill-sync.test.ts`、`.trellis/spec/README.md`、`.agents/skills/tlx-distill/SKILL.md`、`.agent/hooks.json`
- **下一步**：用户批准后运行 `tlx task start simplify-skills-and-distill` 进入 `building` 实施。
