# Plan: Fix hook relative path, force-sync existing hooks, and enforce two-step tlx-plan gates

## 本片目标与改动（仅 1 个可独立验证的最小闭环）

彻底修复 Antigravity Workspace Hook 因相对工作目录偏差导致的静默失效 Bug，补齐 `tlx init --force` 对存量 `trellisx` Hook 的自动升级能力，并在 `tlx-plan` 中以全正向行动指令落盘“双确认门 + 遗留任务/顺序前置对齐”：

1. **修复 `.agents/hooks.json` 命令相对路径并核准宿主 Hook 契约**（`src/templates/content.ts`、`src/hooks/agy.ts`、`.agents/hooks.json`）：
   - 对照 Antigravity 官方 `docs/hooks.md`：Hook 子进程工作目录固定为 `hooks.json` 所在目录（`.agents/` 或 `.agent/`），而非仓根。
   - 在 `src/templates/content.ts` 新增 `HOOK_CLI_CMD = \`node ../${REPO_CLI_REL_PATH}\``（即 `node ../.trellis/bin/cli.js`），用于 `TEMPLATE_AGY_HOOKS_JSON` 的 `PreInvocation` / `PreToolUse` / `Stop` 三条命令（保持 `REPO_CLI_CMD = "node .trellis/bin/cli.js"` 专供仓根 CLI/Skill/提示使用）；同步刷新本仓 `.agents/hooks.json`。
   - 对照 `docs/hooks.md` 补齐 `AgyHookInput` 字段类型声明（`hookEventName`、`invocationNum`、`initialNumSteps`、`stepIdx`、`transcriptPath`、`artifactDirectoryPath`、`modelName`），并确认三事件 stdout 结构与 protojson 严格模式一致。
   - 兼容性加固 `AGY_PRE_TOOL_USE_MATCHER` 与 `classifyTool`：`.*(edit|write|replace|command|bash).*|^(?:.*[:/_])?swarm(?:_manage|_control)?$`（同时命中 `swarm`、`default_api:swarm` 与可能的 `CORTEX_STEP_TYPE_*_SWARM` 去前缀小写形态，如 `manage_swarm` / `cortex_swarm`，且不误拦 `swarm_wait` 或 `mcp_swarm_docs`）。
2. **`tlx init --force` 自动同步存量 `hooks.json` 的 `trellisx` 节点**（`src/core/init.ts`、`README.md`）：
   - 当未显式传 `--hooks` 但传入 `--force` 时，检测仓内是否已存在含 `trellisx` 顶层节点的 `.agents/hooks.json`（或 `.agent/hooks.json`）：
     - 若存在：就地刷新该 `trellisx` 节点为最新命令与 `matcher`（保留用户同文件中的其他自定义 hook，并在 `created` 与 `hooksPath` 如实返回）；
     - 若仓内无 `hooks.json`、或 `hooks.json` 不含 `trellisx` 节点（未启用 TrellisX Hook）：保持默认跨宿主形态不动（`hooksPath: null`）。
   - 同步更新 `README.md` 中 `tlx init --force` 升级说明。
3. **`tlx-plan` 双确认门全正向同源更新**（`src/templates/content.ts` + `.agents/skills/tlx-plan/SKILL.md`）：
   - 用全正向阶段流转句式写明三段边界：① 开局先核查仓内未归档活跃任务与多切片推进顺序并向用户对齐（确认遗留任务复用/清理方式与顺序后再展开首片调研）；② 前置取舍拍板后，仅执行 `task create <slug>` 落盘并展示第一片 `plan.md`（含并行编排参数与默认假设），停留在 `planning` 态等待审阅；③ 待用户对落盘的 `plan.md` 本身给出明确确认后，再执行 `task start <slug>` 进入 `building` 态编码或启动 Swarm 建队与派工（两道确认门分轮独立完成）。
4. **端到端子进程回归测试与全 `D:\code` 同步**（`test/agy-hook.test.ts`、`test/init.test.ts`、`.trellis/bin/`）：
   - `test/init.test.ts`：将旧 `hooks.json` 命令断言等价迁移为 `node ../.trellis/bin/cli.js hook ...`；新增 `--force` 自动刷新存量 `.agents/hooks.json` / `.agent/hooks.json` 的 `trellisx` 节点（且保留自定义 hook、不侵入无 `trellisx` 节点的仓）测试；补充 `tlx-plan` 双确认门与扩展 matcher 正/负例断言。
   - `test/agy-hook.test.ts`：新增真实子进程端到端测试——读取生成的 `.agents/hooks.json` 与 `.agent/hooks.json` 中的原始 `command`，**以 `.agents/` 和 `.agent/` 作为真实 `cwd`** 经 shell 启动子进程，验证 `PreInvocation` 状态注入、`PreToolUse` 拦截 `swarm(add)` 与放行 `swarm(models)`、`Stop` 正常返回，彻底锁死路径回归。
   - 构建并 `node dist/cli.js init --bin-only` 同步 `.trellis/bin/`，全量验证通过、经独立只读 `tlx-verify` 并获批提交归档后，再用最新 `dist/cli.js init --force` 复刷全 `D:\code` 7 个 TrellisX 业务仓（顺带实测自动刷新存量 `hooks.json` 能力）。

- **留待后续切片**：待本片落地并在 Antigravity 执行 `/hooks` 重信任、开启新会话后，在真实宿主对话中观测一次实跑 `swarm` 调用的 `PreToolUse` 拦截与 `<conversationId>.json` 生成（如宿主实传步骤名与预期有差异再做极小增量适配）。

## 不动区与风险
- **不动区**：不改 `AGENTS.md`（保持 `<= 600B`）、不改 `src/core/task.ts` / `src/core/spec.ts` / `src/core/diff-tests.ts` / `src/core/session.ts`、不改动 `D:\code` 中 8 个老版非 TrellisX / 模板仓库；本片提交前不 `git push`。
- **风险与取舍**：
  - `test/init.test.ts` 中 3 行旧 `hooks.json` 命令字符串断言（`node .trellis/bin/cli.js hook ...`）属于缺陷路径，将随契约修复迁移为 `node ../.trellis/bin/cli.js hook ...` 并叠加真实子进程 `cwd=.agents/` 端到端测试，覆盖强度显著增强。
  - 宿主侧升级 `.agents/hooks.json` 后仍需在 Antigravity 执行一次 `/hooks` 重新信任并开新会话生效。

## 验证方式
1. `pnpm run build && node dist/cli.js init --bin-only && pnpm run check`：TypeScript 类型检查、构建、全部单测（含 `.agents/` 与 `.agent/` 真实子进程 `cwd` 端到端测试、`--force` 自动刷新存量 hooks 测试、全部仓内同源不变量）全绿。
2. `node .trellis/bin/cli.js diff-tests`：确认仅有 3 行缺陷路径旧断言等价迁移，无任何覆盖削弱。

## 关键文件与接力
- **关键文件**：`src/templates/content.ts`、`src/hooks/agy.ts`、`src/core/init.ts`、`.agents/hooks.json`、`.agents/skills/tlx-plan/SKILL.md`、`README.md`、`test/agy-hook.test.ts`、`test/init.test.ts`
- **决策与理由**：
  - **Hook 命令改用 `node ../.trellis/bin/cli.js`（相对 `hooks.json` 所在目录）**：弃用全局 `tlx`（破坏仓内零安装自包含）与硬编码绝对路径（破坏进 Git 跨机器协同），直接对齐 Antigravity 官方 `docs/hooks.md`“Hook 进程 cwd 为 `hooks.json` 所在目录”契约；重评前提：若宿主未来支持 `hooks.json` 置于仓根以外更深层级再改相对深度。
  - **`tlx init --force` 仅在检测到已有 `trellisx` 节点时自动刷新 `hooks.json`**：弃用“无条件写入 hooks”或“必须显式 `--hooks`”，既守住跨宿主默认零 Hook 侵入，又防止老仓跑 `tlx init --force` 漏升 Hook 导致静默失配。
  - **`tlx-plan` 拆成“开局对齐 → 取舍拍板后仅落盘呈审 `plan.md` → 确认 `plan.md` 后再 `task start`”**：弃用顺承合并表述，阻断模型把“确认取舍”和“确认计划并动工”合为一轮。
- **下一步**：用户审阅并确认本 `plan.md` 后，执行 `node .trellis/bin/cli.js task start fix-hooks-cwd-and-plan-gates` 进入 `building` 态实施。
