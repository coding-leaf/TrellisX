# TrellisX (`tlx`)

- 验证：`pnpm run check`；改 `src/` 后构建并 `node dist/cli.js init --bin-only` 同步 `.trellis/bin/`。
- 红线：零运行时依赖（Node >= 20）；`AGENTS.md <= 600B`；校验/契约收口复用，大文件拆独立子模块，改动聚焦本片；`git push` 前先确认。
- 协作：真歧义先问清；完结 3 行说清改动、实测、隐患（无写无）。
- 路由：轻改直改实测；复杂走 `tlx-plan`→`task create/start`(`tlx-build`)→只读 `tlx-verify`→`task archive`；复发走 `tlx-distill`。
