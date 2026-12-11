# TrellisX (`tlx`)

- 验证用 `pnpm run check`（类型、测试、构建与 `spec check --strict`）；改 `src/` 后须构建，并用 `node dist/cli.js init --force` 同步 `.trellis/bin/`。
- 零运行时依赖（仅 Node >= 20 内置模块）；`AGENTS.md` 保持 `<= 600` 字节。
- 最小改动，不顺手重构无关文件，不执行 `git push`。
- 有真实歧义先用大白话问清；改完开头用 3 行大白话说清改了什么、怎么实测的，无隐患写无。
