---
covers:
  - src/hooks/**
  - src/core/governance.ts
  - src/core/plan-turn.ts
  - src/core/spec.ts
  - src/core/task.ts
watch: []
---
# 护栏覆盖矩阵与架构取舍（基准：v0.2.0-beta.7）

## 1A–5 覆盖现状与已知边界
| 编号 | 目标风险 | 当前状态 | 落点与已知边界 |
| :--- | :--- | :---: | :--- |
| **1A** | `/swarm` 劫持规划期 | 硬拦 | `src/hooks/agy.ts` `swarm` gate（非 `building` 态禁非只读动作）。 |
| **1B** | 同回合自建自批 | AGY 硬拦 / Codex 未覆 | `src/core/plan-turn.ts` + AGY `PreInvocation` `turnPlanSnapshot`（`[observing]`）；Codex Hook 无该快照。 |
| **2A** | 自助加 `--large` 绕过切片门 | 去诱饵 + 固化标记 | `src/core/task.ts` 与 Skill 清尽 `--large` 引导并固化 `largeSliceApproved`；CLI 参数静默保留。 |
| **2B** | 涂改 `plan.md` / 实际改超标 | 部分覆盖 | AGY 同轮改 `plan.md` 触发快照失效；无事后文件数自动计数，由 `tlx-verify` 看 `git diff` 把关。 |
| **2C** | 静默 `spec ack` 消红 | 双端硬拦 | `src/core/session.ts` + `src/core/spec.ts`：桥接会话（AGY / 任意仓 Codex）对 stale 且文本未改 Spec 原子拒绝；不拦独立人工终端或手动清环境变量。 |
| **3A** | `building` 态擅改治理文件 | 双端硬拦 | `src/core/governance.ts` + AGY/Codex `PreToolUse`：仅放行 `plan.md` 显式 `- **治理变更**：` 白名单（`.ack.json` 与 `task.json` 永不放行）；不拦 shell 重定向与无活跃任务轻改。 |
| **3B** | 连环 One-Shot 推多片 | AGY 间接硬拦 / Codex 靠 Skill | 归档后同轮新建下一片会被 AGY `turnPlanSnapshot` 拦住 `task start`；`tlx-plan` 规定单片完结即止步。 |
| **4** | 验收口径降级 / 弱考卷 | Skill 否决权 + 归档 🟡 核账 | `tlx-verify` 赋予弱考卷 `Blocker` 否决权；`src/core/task.ts` `archiveTask` 对 `building` 任务执行 Fail-Open 🟡 核账（`Stale/Unacked Spec` + 旧测试断言删改），不硬拦。 |
| **5** | Swarm 执行参数静默漂移 | 未做代码硬拦 | 仅 `tlx-plan` 约定写入 `plan.md`；`src/hooks/agy.ts` `swarm` gate 暂未校验 `model` 参数。 |

## 已弃选方案（防重造重型轮子）
- **重型本地审批锁 / 聊天短码 / 桌面确认弹窗**（`0845a78` 已回撤）：~3,400 行锁引擎错防并发威胁而非 Goodhart 自助绕过，短码可被子进程重放，原生弹窗跨端维护成本高。
- **归档硬阻断 `Stale Spec` 与扩展名黑名单启发式**（`873e3e9` 主动砍除）：归档硬阻断会与 2C/3A 及脏工作区形成三方死锁；`isCoreSourceRelPath` + `≥3 文件 0 测试` 易在多语言老仓误报且易被占位测试绕过。

## 留白项与重评触发前提
- **#5 Swarm `model` 校验**：实战再次复现 `swarm(add)` 漏传或漂移模型参数时，在 `src/hooks/agy.ts` `swarm` gate 补参数校验。
- **Codex 1B/3B 同轮快照**：Codex Hook 具备回合快照能力或 Codex 端频繁出现同轮抢跑时再补齐。
- **归档 🟡 警告升红 / 事后规模计数**：实战频繁出现归档警告被无视或隐形大范围扩改时，再按复发证据单点升红。
- **Shell 重定向 / 环境变量清除**：接受为轻量护栏边界，不引入高摩擦 shell AST 解析器。
