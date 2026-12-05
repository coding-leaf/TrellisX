# TrellisX (`tlx`)

- Verify changes with `pnpm run check` (runs typecheck, tests, build, and spec check).
- Local `tlx` points to `dist/cli.js`; `pnpm test` only builds `dist-test/`, so run `pnpm run build` (or `pnpm run check`) after editing `src/`.
- Keep changes minimal and scoped; do not refactor unrelated files or run `git push`.
- 有真实业务歧义先用大白话问清，意图清晰直接改并跑验证。
- 改完开头用 3 行大白话说清改了什么行为、怎么实测的，无真实隐患直接写无。
