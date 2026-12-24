# swarm-plan-gate 交付与观察标记（暂定有效）

> 状态：**暂定有效 / 实战观察中**（已同步 `.trellis/bin/` 至 `D:\code\Workspace\AndroidProjectEND\workspace` 投入日常观察；本仓按 `[observing]` 提交归档，暂不视为已完成全套真人复杂压测）。

## 已实证
- **核心改动**：新增 `src/core/plan-turn.ts`，更新 `src/core/session.ts`、`src/core/task.ts`、`src/cli.ts`、`src/hooks/agy.ts` 及 `.trellis/bin/`；收紧 `[tlx swarm gate]` 拒绝文案（不提供 `task start`），并对经 `TLX_SESSION_ID` 桥接的 `task start` 实施轮初 `(taskInstanceId, plan.md SHA-256)` 核验（覆盖新建、改稿、`--large`、`--session` 覆盖、子代理唤醒旧输入重放、跨会话与同名重建隔离）。
- **自动化验证**：`pnpm run clean && pnpm run build && node dist/cli.js init --bin-only && pnpm run check` 全绿（59/59 单测通过，0 失败，`spec check --strict` 通过）。
- **独立只读验收（`tlx-verify`）**：**`PASS_WITH_NITS`（0 Blocker）**；确认 `dist/` 与 `.trellis/bin/` 逐字节一致、聊天原文零落盘、既有测试 6 处改动均为等价契约迁移或环境隔离、`AGENTS.md` 560 B 且零运行时依赖。
- **Desktop 宿主冒烟**：本会话（Desktop 2.43.1）已实证 `PreInvocation` 写入 64 位 `lastUserInputHash`、与全局 `rtk` 共存下 `TLX_SESSION_ID` 桥接生效，且 `AndroidProjectEND/workspace` 同步后 `hook pre-tool-use` 冒烟返回新版 `[tlx swarm gate]`。

## 待实战观察项（未假定完全闭环）
1. **Desktop 复杂 `/swarm` 真实压测**：在 `AndroidProjectEND/workspace` 日常开发中观察 `/swarm` 劫持压力下，同轮启动拦截、子代理回信不解锁、改稿重审与聊天确认后正常建队的实际效果。
2. **交互式 CLI TUI 兼容性**：待日常 CLI 会话顺手验证。
3. **非阻塞 Nit**：畸形 `turnPlanSnapshot`/占位清零/同轮 `task use` 切换未单列专项断言；`handlePreInvocation` 存在少量重复读盘。

## 重评触发条件
- 实战中再次出现同轮跳过 `plan.md` 审阅启动 `task start` / `swarm`、子代理回信误解锁、或连续相同回复频繁误拦时，立即按现象回看重评。
