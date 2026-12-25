---
covers:
  - src/core/session.ts
  - src/cli.ts
  - test/**/*.test.ts
watch: []
---
# 宿主桥接边界与 CLI 测试隔离

- **触发**：在 `src/cli.ts` 接入桥接会话检测 → **做法**：`task start` 独用 `resolveBridgedAgySessionId()`，跨宿主行为门禁（如 `spec ack` 2C）用 `resolveBridgedAgentSessionId()` → **原因**：Codex hooks 不记录 `turnPlanSnapshot`（混用会锁死 Codex `task start`），而 2C 不写 session 文件无需门控 `.codex/hooks.json`（若未来 Codex 支持 turn snapshot 再重评合并）。
- **触发**：在 `test/*.test.ts` 起子进程测独立终端 CLI（`task start` / `spec ack`）→ **做法**：显式 `delete env.TLX_SESSION_ID` 与 `delete env.CODEX_THREAD_ID` → **原因**：在 AGY/Codex 会话中运行 `pnpm test` 时子进程会继承宿主桥接环境变量，导致独立终端用例误触发门禁。
