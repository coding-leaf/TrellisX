# Delivery Report: Remove `.trellis/skills` layer, default `.agents/hooks.json`, and refine distillation

> **验收结论：PASS**（0 Blocker / 2 Nit）
> **验收范围**：任务 `.trellis/tasks/2026-12-04-simplify-skills-and-distill/` · 验收方式：独立只读核查（`tlx-verify` 子代理，未修改仓内任何源码、测试或文档）
> **`tlx spec check` 标脏摘要**：`Spec Check: all 3 watched spec(s) are up to date.`（`FYI 未关联 Spec 的改动区域（仅供参考）：src/, src/core/, src/templates/, test/`）；`tlx spec match` 命中 `.trellis/spec/agy-hook-contract.md <- [src/hooks/agy-guard.ts]`，契约核对无偏离。

---

## 1. 测试断言审计

- **`tlx diff-tests` 实测结果**：
  - 仅 1 处既有测试删除：`test/skill-sync.test.ts [DELETED FILE]`（removed lines: 54），无其他既有测试文件被修改、注释或削弱。
  - 新增测试文件：`test/init.test.ts`（4 个独立测试用例，102 行）。
- **删除原因与等价/增强替代核查**：
  - 原 `test/skill-sync.test.ts` 中针对 `syncSkills`（`.trellis/skills/*` 投影、`_disabled` 忽略、`removedStale` 清理）的断言随 `src/core/skill-sync.ts` 与 `tlx skill sync` 命令彻底移除而不再适用，符合 `plan.md` 拍板。
  - 原文件中关于 `initProject` 的既有行为已由 `test/init.test.ts` 完成等价/更强替代，并补充新行为覆盖：
    1. **直写与保护手工 Skill**（`ok 16`）：验证 4 个内置 Skill 直写 `.agents/skills/<name>/SKILL.md`、默认跳过已有同名 `tlx-plan` 与无关手工 `manual-custom`、`--force` 仅刷新内置 Skill 而保留手工 Skill；同时反向断言不生成 `.trellis/skills/`、`.agent/` 与 `.tlx-managed`。
    2. **老仓 `.agent/hooks.json` 原位合并**（`ok 17`）：验证仅存在 `.agent/hooks.json` 时保留用户 `customHook` 并将 `trellisx` 原位合并，不新建重复 `.agents/hooks.json`。
    3. **双份 hooks 冲突告警**（`ok 18`）：验证 `.agents/hooks.json` 与 `.agent/hooks.json` 同时存在时合并前者并发出清理警告。
    4. **畸形 JSON 警告与 `--force` 修复**（`ok 19`）：完整继承原测试对畸形 `.agent/hooks.json` 发出 `not valid JSON` 警告、跳过合并、并在 `--force` 时修复为合法 JSON 的断言。
- **既有测试回归**：`pnpm test` 全部 **27/27** 通过（0 fail / 0 skipped），含胶水集成测试 `test/agy-hook.test.ts`（`ok 7`）。

---

## 2. 改动与偏离

```mermaid
flowchart LR
    Init["tlx init [--force]"] --> Skills[".agents/skills/tlx-*/SKILL.md (直写)"]
    Init --> Hooks{"仅存在 .agent/hooks.json ?"}
    Hooks -- 否 --> Plural[".agents/hooks.json (默认/双份告警合并)"]
    Hooks -- 是 --> Legacy[".agent/hooks.json (原位合并)"]
    Plural --> Tip["变更时提示 /hooks 重新信任 + 新开会话"]
    Legacy --> Tip
```

- **与 `plan.md` 一致性**：**零偏离**。`git status -s` / `git diff --stat` 显示 21 个已追踪文件变更（`+55 / -321`）+ 新增 `.agents/hooks.json`、`test/init.test.ts` 与任务目录 `.trellis/tasks/`，逐项对应 `plan.md` 改动清单 1~6：
  - 已删除：`src/core/skill-sync.ts`、`.trellis/skills/`（4 个文件）、`.agents/skills/*/.tlx-managed`（4 个标记文件）、`.agent/hooks.json`（空 `.agent/` 目录已移除）、`test/skill-sync.test.ts`。
  - 已更新：`src/core/init.ts`、`src/cli.ts`、`src/templates/content.ts`、`src/hooks/agy-guard.ts`（仅 1 行注释）、`.trellis/spec/agy-hook-contract.md`（第 8 行同步）及 `.trellis/spec/.ack.json`、`.agents/skills/tlx-distill/SKILL.md`、`.trellis/spec/README.md`、`AGENTS.md`、`README.md`。
- **不动区核对**：
  - 未触碰 `src/hooks/agy.ts`、`src/hooks/shell.ts`、`src/hooks/agy-runtime.ts`、`src/hooks/agy-transcript.ts`、`src/core/task.ts`、`src/core/session.ts`、`src/core/spec.ts`、`src/core/diff-tests.ts`。
  - `README.md` 底部 `## MVP-1 路线图` 原样保留。
  - `package.json` 无 `dependencies` 字段，继续保持**零运行时外部依赖**。
- **模板与本仓单一真相核对**：
  - `CORE_SKILLS` 全部 4 个 Skill（含 `tlx-distill`）与 `.agents/skills/tlx-*/SKILL.md` 逐字一致。
  - `TEMPLATE_SPEC_README` 与 `.trellis/spec/README.md` 逐字一致。
  - `TEMPLATE_AGY_HOOKS_JSON` 与 `.agents/hooks.json` 逐字一致。
  - 残留扫描 `rg` 仅命中 `test/init.test.ts` 第 22/23/27 行的反向断言，**零意外残留**。

---

## 3. 行为验货

| 场景 | 预期 | 实测证据 |
| :--- | :--- | :--- |
| 类型检查与构建 | `typecheck` 与 `build` 均 0 错误退出，刷新 `dist/` | `pnpm run typecheck` (`exit 0`)；`pnpm run build` (`exit 0`) |
| 单元测试全量回归 | 全部测试通过，含新增 `init.test.ts` 与 `agy-hook.test.ts` | `pnpm test`：`# tests 27 / # pass 27 / # fail 0`（`ok 7` 胶水测试、`ok 16~19` init 测试全绿） |
| Spec 路由与标脏检查 | 命中 `agy-hook-contract.md` 且 0 标脏 | `tlx spec match` 命中 `.trellis/spec/agy-hook-contract.md <- [src/hooks/agy-guard.ts]`；`tlx spec check` 输出 `all 3 watched spec(s) are up to date.`（`exit 0`） |
| `tlx --help` 帮助文本 | 更新 `tlx init` 说明，不再列出 `tlx skill sync` | 实测 stdout 含 `.agents/skills/` 与 `.agents/hooks.json`；`/skill\s+sync/i` 匹配为 `false` |
| `tlx skill sync` 移除验证 | 按破坏性减法预期报错 `Unknown command "skill"` | 实测 `exitStatus: 1`，stderr：`tlx error: Unknown command "skill". Run \`tlx --help\` for usage.` |
| 临时目录 `tlx init` 首次与幂等运行 | 首次直写 `.agents/skills/tlx-*` 与 `.agents/hooks.json`、输出 `/hooks` 提醒、无 `Synced skills` 行、无 `.trellis/skills` / `.agent/` / `.tlx-managed`；二次幂等运行全部 `Skipped (exists)` 且不重复提示 `/hooks` | 首次与二次运行均按预期通过，目录断言全部吻合 |
| 相邻回归 1：本仓 `.agents/hooks.json` 合法性与单源 Matcher | JSON 合法，且 `PreToolUse[0].matcher === AGY_PRE_TOOL_USE_MATCHER` | `JSON.parse` 通过，与 `dist/templates/content.js` 导出常量一致；`test/agy-hook.test.ts` 通过 |
| 相邻回归 2：任务命令 `tlx task current / list` | 构建后全局 `tlx` 任务读写未受影响 | `tlx task current` / `tlx task list` 输出均正常 |

---

## 4. 独立分级

- **Blocker**：无。
- **Nit（不阻塞合并）**：
  1. `src/core/init.ts:96-113`：若既有 `hooks.json` 为合法但非普通对象的 JSON（如 `[]` 或 `"str"`），展开 `{ ...existing, trellisx: ... }` 不会触发 `not valid JSON` 警告（属既有合并逻辑的边缘行为，非本次引入）。
  2. `test/init.test.ts:68-83`：双份 `hooks.json` 冲突用例可顺带断言 `.agents/hooks.json` 已写入 `trellisx` 且 `.agent/hooks.json` 内容未被改写。

---

## 5. 0.1% 风险自白

- **宿主实机 Hook 热切换边界**：本次在当前会话中已观察到删除 `.agent/` 后复数 `.agents/hooks.json` 的 `PreInvocation` 与 `PreToolUse` 正常触发，但跨新会话/重启后的宿主 `/hooks` 信任行为仍建议在提交归档后开新会话确认一次。
- **存量业务仓升级假设**：本次为 MVP-0 纯减法，`tlx init` 不会自动清理老仓历史上留下的 `.trellis/skills/` 或 `.agents/skills/*/.tlx-managed` 文件；依赖旧命令 `tlx skill sync` 的个人习惯或外部脚本将直接失败（退出码 1）。
- **最建议人看的 2 处**：
  1. `src/core/init.ts`（第 76~119 行）——确认老仓 `.agent/hooks.json` 原位合并与双份并存告警策略符合预期；
  2. `src/templates/content.ts`（第 152~198 行）——复核 `tlx-distill` 四层分流与 `.trellis/spec/README.md` 的文案边界。
