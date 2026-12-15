# Plan: 新增精炼 tlx-build Skill 与编码前触发闭环

## 本片目标与改动（仅 1 个可独立验证的最小闭环）
按路线 B 为 TrellisX 补齐“CLI/Hook 纯指路 + 可定制/可 `--force` 升级的精炼 `tlx-build` + 规划切片止步与验收反假测试闭环”，零新命令、零 CLI/Hook Prompt 硬编码：

1. **新增内置 `tlx-build` Skill（`src/templates/content.ts` `CORE_SKILLS` + 本仓 `.agents/skills/tlx-build/SKILL.md`）**：
   - `description` 严格收窄为：`执行 task start 后的切片编码实现时使用（单文件配置/文案/常规轻改无需加载）。`
   - 3 条精炼正文（10 行）：① KISS/非必要不抽象、严禁顺手连撸后续切片、0→1 先纵向贯通 vs 缺陷/明确契约先 Red→Green；② 源码与计划不符先回写 `plan.md` 决策与理由、仅当 `plan.md` 划清互不重叠文件组与共享契约时才派子代理分片编码（主代理统一集成验证）；③ 真实组件 + 独立手算字面量/固定 Fixture 断言（不削弱旧断言），收尾实跑快速门禁与真实运行态闭环后交 `tlx-verify`。
2. **CLI 与可选 Hook 仅加 1 个纯指针词（`src/cli.ts`、`src/hooks/agy.ts`）**：
   - `task start`、`task use`（`building` 态）及 `PreInvocation`（`building` 态）将 `Next: implement per .../plan.md -> read-only tlx-verify` 更新为 `Next: implement per .../plan.md (tlx-build) -> read-only tlx-verify`，不引入 `content.ts` 依赖、不增加 `PreInvocation` 行数。
3. **联动收紧模板、Skill 与文档（`src/templates/content.ts`、本仓 `.agents/skills/tlx-{plan,verify}/SKILL.md`、`AGENTS.md`、`README.md`）**：
   - `tlx-plan` 第 3 条补清“本片完结即止步验收、不顺手连撸后续切片；`--large` 或多模块并行时标明互不重叠文件组与共享契约”。
   - `tlx-verify` 第 2 条将“顺看测试桩是否只喂了规整数据”升级为“顺查测试是否只喂了规整数据、过度 Mock 内部依赖或用实现自证期望”。
   - `TEMPLATE_AGENTS_MD`：复杂路由补 `按 tlx-build 编码`，协同约定补 `KISS/非必要不抽象`；本仓 `AGENTS.md` 同步路由并严守 `<= 600B`；`README.md` 同步 4 个内置 Skill 说明。
4. **单测同步与仓内运行时同步（`test/init.test.ts`、`test/agy-hook.test.ts`、`.trellis/bin/`）**：
   - 更新 `test/init.test.ts` 校验 `tlx-build` 生成/`--force` 刷新、`Next: ... (tlx-build)` 指针及 `tlx-plan`/`tlx-verify`/`TEMPLATE_AGENTS_MD` 新内容；更新 `test/agy-hook.test.ts` 校验 `PreInvocation` building 态包含 `(tlx-build)`。
   - 构建并运行 `node dist/cli.js init --bin-only` 同步 `.trellis/bin/`。
- **留待后续切片**：无

## 不动区与风险
- **不动区**：`src/core/init.ts`（已动态遍历 `CORE_SKILLS` 无需改动）、`src/core/task.ts`、`src/core/spec.ts`、`src/core/diff-tests.ts`、`src/core/session.ts`、`.agents/hooks.json`、`tlx-distill` 均不动；`cli.ts` 与 `agy.ts` 保持零 `content.ts` import。
- **风险与已知 `diff-tests` 预期项**：
  - `test/init.test.ts` 第 100、110 行需将既有正则从 `implement per .*\/plan\.md ->` 收紧为 `implement per .*\/plan\.md \(tlx-build\) ->`（属于预期契约升级而非削弱，验收时对照 `diff-tests` 核实）。
  - 本仓 `AGENTS.md` 现为 581B（上限 600B），修改后须实测字节数 `<= 600`。

## 验证方式
- `pnpm run build && node dist/cli.js init --bin-only && pnpm run check` 全绿（含 `AGENTS.md <= 600B` 与 `.trellis/bin/` 同步等全部仓内不变量）。
- `node .trellis/bin/cli.js diff-tests` 确认仅 `test/init.test.ts` 计划内的 2 行 `Next:` 指针升级与新增断言，零既有断言削弱。
- 独立只读子代理执行 `tlx-verify` 验收通过后归档。

## 关键文件与接力
- **关键文件**：`src/templates/content.ts`、`src/cli.ts`、`src/hooks/agy.ts`、`.agents/skills/tlx-build/SKILL.md`、`.agents/skills/tlx-plan/SKILL.md`、`.agents/skills/tlx-verify/SKILL.md`、`AGENTS.md`、`README.md`、`test/init.test.ts`、`test/agy-hook.test.ts`
- **决策与理由**：
  - 采用“路线 B：独立精炼 `tlx-build` + CLI/Hook 仅放 `(tlx-build)` 纯指针”，弃选“把 387 字符 `Build cues:` 硬编码进 `cli.ts`/`agy.ts`”（后者会破坏底座与文本指引分层、`PreInvocation` 按 `lastUserInput` 每轮刷屏且剥夺业务仓 `--bin-only` 定制权），也弃选“把编码原则塞进 `plan.md` 模板”（弱化跨宿主编码前关键词触发）。若后续跨多端实测（含 `pi` 等宿主）发现模型即使看到 `(tlx-build)` 指针也极少加载该 Skill 或净收益为负，再重评回退或精简。
  - 保留 `AGENTS.md` 永不覆写契约：老仓通过 `tlx init --force` 获取 `tlx-build` 与更新后的 `tlx-plan`/`tlx-verify`，不触碰用户自有 `AGENTS.md`。
- **下一步**：用户确认本 `plan.md` 与下方 `tlx-build` 正文草稿后，执行 `node .trellis/bin/cli.js task start tlx-build-skill` 解锁实施。
