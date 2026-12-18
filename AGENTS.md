# TrellisX (`tlx`)

- 验证：`pnpm run check`；改 `src/` 后构建并 `node dist/cli.js init --bin-only` 同步 `.trellis/bin/`。
- 红线：零运行时依赖（Node >= 20 内置）；`AGENTS.md <= 600B`；最小改动不顺手重构，不 `git push`。
- 协作：真歧义先大白话问清；改完开头用 3 行大白话说清改了什么、怎么实测，无隐患写无。
- 路由：
  - 轻改：直改 → 实测 → 汇报。
  - 复杂：`tlx-plan` → `task create/start`(`tlx-build`) → 只读 `tlx-verify` → `task archive`。
  - 复发/纠偏：`tlx-distill`。
