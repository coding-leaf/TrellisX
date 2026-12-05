# TrellisX (`tlx`)

- Verify changes with `pnpm run check` (runs typecheck, tests, build, and spec check).
- Local `tlx` points to `dist/cli.js`; `pnpm test` only builds `dist-test/`, so run `pnpm run build` (or `pnpm run check`) after editing `src/`.
- Keep changes minimal and scoped; do not refactor unrelated files or run `git push`.
