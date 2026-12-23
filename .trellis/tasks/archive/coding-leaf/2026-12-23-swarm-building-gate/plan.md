# Plan: Swarm building-phase gate and tlx-plan alignment

## 本片目标与改动（仅 1 个可独立验证的最小闭环）

为 TrellisX 补齐针对 `/swarm` 提前建队与派工的双层防线（跨宿主正向提示词 + 可选 AGY 极薄 Hook 硬门禁），守住“先对齐 `plan.md` 经用户确认并 `task start` 进入 `building` 态，再启动 Swarm 建队与派工”的闭环边界：

1. **全正向 `tlx-plan` 提示词同源更新**（`src/templates/content.ts` + `.agents/skills/tlx-plan/SKILL.md`）：
   - 保留当前工作区已有的“先派只读调研子代理探路”未提交优化，在其基础上增量补充：
   - 规划期收到用户的取舍拍板、`/swarm` 指令或子代理模型偏好时，将其作为并行编排参数记录进第一片 `plan.md`（划定边界正交的文件组、共享契约与指定模型），按顺序完成 `task create` → 展示 `plan.md` → 用户确认 `plan.md` → `task start` 进入 `building` 态后，再启动 Swarm 建队与编码子代理派工；
   - 明确单片完结节奏：本片完成 `tlx-verify` 验收后即汇总结果交由用户确认与 `task archive`，后续切片通过新一轮 `task create` 与 `plan.md` 开启独立闭环。
2. **AGY 极薄 Hook `swarm` 白名单门禁**（`src/hooks/agy.ts`、`src/templates/content.ts`、`.agents/hooks.json`、`README.md`）：
   - 核对宿主 `swarm` 工具实际 `action` 枚举为 `["status", "models", "add", "model", "kill", "title"]`。
   - 更新 `AGY_PRE_TOOL_USE_MATCHER` 为 `".*(edit|write|replace|command|bash).*|^(?:.*[:/])?swarm$"`（精确命中 `swarm` 及带前缀形式如 `default_api:swarm`，避免误匹配含 `swarm` 子串的无关工具），同步更新本仓 `.agents/hooks.json`。
   - `classifyTool` 新增 `"swarm"` 分类（匹配 `name === "swarm"` 或 `/(?:^|[:/])swarm$/`）。
   - `handlePreToolUse` 处理 `"swarm"` 时：
     - 仅当当前会话绑定的活跃任务 `status === "building"` 时全部动作放行；
     - 非 `building` 态（无活跃任务或 `status === "planning"` 等）仅白名单放行只读查询与清理动作 `status`、`models`、`kill`（大小写不敏感）；
     - 其余建队/派工/驱动动作（如 `add`、`title`、`model`、`init` 及缺省/未知 `action`）统一返回 `deny`，`reason` 使用 `${repoCliCommand(repoRoot)}` 动态拼接正向指引：
       - 无活跃任务：`[tlx swarm gate] 请先执行 \`<cli> task create <slug>\` 将 Swarm 分工与模型配置写入 plan.md 呈交用户确认，待批准并运行 \`<cli> task start <slug>\` 进入 building 态后再启动 swarm（源码摸底请使用只读调研子代理）。`
       - `planning` 态：`[tlx swarm gate] 当前任务 "<slug>" 处于 planning 态。请先将 Swarm 分工与模型配置写入 <relDir>/plan.md 呈交用户确认，待批准并运行 \`<cli> task start <slug>\` 进入 building 态后再启动 swarm（源码摸底请使用只读调研子代理）。`
   - 同步更新 `README.md` 中“可选极薄 Antigravity Hook”一句描述，明确包含未进 `building` 态时的 `swarm` 建队/派工护栏。
3. **测试与同源/构建产物同步**（`test/agy-hook.test.ts`、`test/init.test.ts`、`.trellis/bin/`）：
   - `test/agy-hook.test.ts`：将旧 `planning` 态放行 `swarm(add)` 用例等价迁移为白名单只读/清理放行，并新增完整 4 组 Swarm 门禁测试——无任务拦截（`add`/`title`/`model`/`init`/缺省 action）、`planning` 态拦截（带当前 slug/路径正向提示）、`building` 态全动作放行、非 `building` 态只读/清理白名单（`status`/`models`/`kill`）放行及带前缀 `default_api:swarm` / 大小写容错。
   - `test/init.test.ts`：补充 `tlx-plan` 新正向条款与 `AGY_PRE_TOOL_USE_MATCHER` 覆盖 `swarm` / 不误匹配无关工具的断言。
   - 执行 `pnpm run build && node dist/cli.js init --bin-only` 同步 `.trellis/bin/`。

- **留待后续切片**：无（本片为完整单一闭环）。

## 不动区与风险
- **不动区**：不改 `AGENTS.md`（保持 `<= 600B`）、不新增 `SessionState` 持久化字段、不恢复冷启动首轮锁或 Shell AST 解析、不改动 `src/core/task.ts` / `src/core/spec.ts` / `src/core/diff-tests.ts`；保留工作区已有的 `tlx-plan` 未提交改动。
- **风险与生效前提**：
  - `.agents/hooks.json` 的 `PreToolUse.matcher` 变更后，宿主侧（本仓及目标业务仓升级后）需在 Antigravity 执行 `/hooks` 重新信任并新开会话生效。
  - `test/agy-hook.test.ts` 中原有 `planning` 态放行 `swarm(add)` 单行断言将随本次契约演进迁移，验收时通过 `node .trellis/bin/cli.js diff-tests` 逐行核对覆盖强度只增不减。

## 验证方式
1. `pnpm run build && node dist/cli.js init --bin-only && pnpm run check`：TypeScript 类型检查、构建、全量单测（含 `test/agy-hook.test.ts`、`test/init.test.ts` 与 `test/repo-invariants.test.ts` 的 `.agents/hooks.json` / `.agents/skills/` / `.trellis/bin/` / 禁硬编码 CLI 断言）全绿。
2. `node .trellis/bin/cli.js diff-tests`：核查仅旧 `swarm(add)` 放行断言做契约演进迁移，无任何测试覆盖强度削弱。

## 关键文件与接力
- **关键文件**：`src/hooks/agy.ts`、`src/templates/content.ts`、`.agents/skills/tlx-plan/SKILL.md`、`.agents/hooks.json`、`README.md`、`test/agy-hook.test.ts`、`test/init.test.ts`
- **决策与理由**：
  - **Hook 门禁选“必须绑定 `building` 任务才放行 Swarm 建队/派工”（选项 A）**：弃用“仅 `planning` 态拦截”，因事故发生在第 2 轮尚未 `task create` 的无单真空期，且轻量单文件改动不会启动 Swarm，零日常摩擦；重评前提：若未来需要高频不走 TrellisX 任务直接启动临时写代码 Swarm，再考虑开放独立开关。
  - **建单时机保持“取舍拍板后再 `task create`”**：弃用“首轮先建占位 task”，避免需求未成形留下空壳任务目录，由选项 A + 正向 `tlx-plan` 封堵真空期。
  - **白名单仅放行宿主实际枚举中的只读/清理动作 `status` / `models` / `kill`**：弃用黑名单，防止宿主新增建队/派工类动作（如 `init`）绕过；重评前提：若宿主后续新增其他只读/清理枚举值（如 `stop`/`remove`）再按需增补白名单。
- **下一步**：用户确认本 `plan.md` 后，执行 `node .trellis/bin/cli.js task start swarm-building-gate` 解锁编码并按序落地实现。
