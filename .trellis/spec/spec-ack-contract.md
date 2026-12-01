---
covers:
  - src/core/spec.ts
  - src/core/glob.ts
---
# Spec 路由与 `.ack.json` 契约

## Frontmatter 解耦契约（`covers:` vs `watch:` vs `ignore:`）
- `covers:` 负责 `tlx spec match` 改前路由与 `checkSpecs()` 中的 `unmappedAreas` 覆盖检查。
- `watch:`（可选）负责 `tlx spec check`、`tlx spec ack` 与 `.ack.json` 哈希追踪：
  - 未声明 `watch:`（`undefined`）时默认沿用 `covers:`（100% 向后兼容）；
  - 声明 `watch: [...]` 时仅对匹配 `watch:`（且未被 `ignore:` 排除）的核心定义者文件算哈希标脏；
  - 声明 `watch: []` 时归类为 `routeOnlySpecs`，参与路由与覆盖统计，但不参与标脏，且 `tlx spec ack` 拒绝为其写入 `.ack.json`。
- `ackSpec()` 写入 `.ack.json` 时自动清理已删除或已转为非 watch 的孤儿条目。

## `.trellis/spec/.ack.json` 存储语义（Git 追踪）
- 每个 watched Spec 条目记录 `{ specHash, files: { "<posixRelPath>": "<sha256-32>" } }`，按 key 排序。
- 哈希前对文本文件统一执行 `\r\n` → `\n` 归一化（含 NUL 字节的二进制文件直接哈希原缓冲），防止跨平台 CRLF 误报。
- Git 仓库下通过 `git -c core.quotePath=false ls-files --cached --others --exclude-standard` 枚举文件，严格遵循 `.gitignore`。
- **失效回退**：当 Spec 本体内容变化（`currentSpecHash !== ack.specHash`）或尚无 ack 条目时，自动作废旧 ack 并回退比较 `git log -1 -- <spec>` 至当前工作区，防止“改了 Spec 却永久标脏”。

## Glob 支持语法子集
- 支持 `*`、`**`、`?`、字符类 `[...]`（非法 `[` 退化为字面量不抛错）以及花括号展开 `{a,b}`（上限 64 路）。
- `patternIntersectsTarget` 对目录目标做段级 DP 前缀交集匹配（确保 `src/**/*.ts` 命中 `src/api/`）；`isTargetIgnored` 仅在整目录被 `ignore` 规则完全排除时跳过目录目标。
