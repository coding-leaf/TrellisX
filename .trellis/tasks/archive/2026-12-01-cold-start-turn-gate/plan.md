# Plan: 冷启动跨轮门与 tlx-plan 防抢跑

## 给人看（确认后再动工）

### 1. 改动链路图

```mermaid
flowchart LR
    U["新会话 / 归档后首轮需求"] --> G{"无活跃任务 且<br/>首轮只读窗口?"}
    G -- "是（含子代理与明显写命令）" --> B["改第 0 行代码前拦截<br/>(列出可接力任务 / 引导对齐或建单)"]
    G -- "首句带 !go 或环境变量关闭" --> F["当轮直接放行"]
    B --> N["下轮用户确认 / 建单 / 认领旧任务"]
    N -- "轻量小改（回一句“好”）" --> F2["第 2 轮起无单自由写（0 建单仪式）"]
    N -- "标准任务（tlx task create）" --> P["现有 planning -> building -> archive 闭环"]
    N -- "接力旧单（tlx task use）" --> P
    P -- "归档任务" --> R["复位为下一轮起重新锁首轮"]
```

### 2. 决策与变化表

| 场景 / 瓶颈 | 改动前 | 改动后（收益与代价） |
| :--- | :--- | :--- |
| **全放开权限（YOLO）新会话首轮直接梭哈** | 无活跃任务时工具写入全绿灯，AI 常在未对齐前直接改穿多文件 | 首轮（归档后亦同）无活跃任务时为**只读对齐窗口**：允许读代码、查 Spec、建单、认领旧单，但尝试写任何非 `.trellis/` 仓内文件前当场拦截；第 2 轮起自动解锁，**0 半截脏树、0 空闲 Token 税** |
| **AI 派子代理 / Swarm 或用终端命令绕过首轮锁** | 仅 `planning` 阶段锁子代理，无单时子代理与终端改文件均无拦截 | 首轮锁定期同步向**各级子代理/Swarm** 传播写锁（并拦截开独立写工作区的 `share`/`branch` Swarm），同时在终端拦截高置信度就地改文件命令并在拒信中明禁绕过 |
| **新开窗口接力进行中任务（`building`）** | 需靠系统提示或人工提醒先认领任务 | 首轮拦截时若检测到仓内存在进行中任务，直接在拒信中列出 slug 并提示先执行认领命令即可当轮自解锁，不白卡用户一轮 |
| **极轻快改需要一轮直通 / 关闭门禁** | 无门禁 | 首句以 `!go` 开头可当轮直通，或通过环境变量 `TLX_COLD_START_GATE=0` 全局关闭；代价是正常无 `!go` 的首轮小改多 1 句确认（约 2 秒） |
| **进 `tlx-plan` 后有歧义却抢先写死 `plan.md`** | 规则把“抛决策”与“落盘 `plan.md`”写成顺承步骤，AI 易脑补填满计划 | 明确规定：**存在关键歧义或方案分歧未决时，本轮仅抛 2~4 个带源码证据与推荐项的问题，禁止抢先落盘 `plan.md`**；意图明确时才首轮直出 |

### 3. 不动区与能力边界、风险与取舍
- **不动区与能力边界**：
  - 不新增任何 CLI 命令，不把 `tlx-grill` 塞进默认 4 Skill（保持 AGY 原生 `/grill-me` 与未来 MVP-1 `~/.tlx/skills/` 可拔插边界）。
  - 既有 `planning` 阶段白名单锁、防同轮自批、`Stop` Hook O(1) 快路径与去重行为保持不变；第 1 轮纯问答消耗完后，第 2 轮直接动手视为已有上下文对齐，不再引入复杂语义猜测。
  - 终端写命令拦截仅覆盖高置信度模式（防 AI 被拒后顺手绕过），不追求重型 Shell AST 解析。
- **取舍/风险**：
  - 终端拦截正则若过宽可能误杀只读诊断命令（如带 `2>&1`、`>/dev/null` 或写 `.trellis/` 的命令）——通过精确白名单/负向过滤 + 正反单测覆盖控制风险。
  - 现有 Stop Hook 单测中有在未触发首轮流程时直接模拟编辑的用例，需将其推进至已解锁轮次（不削弱任何 Stop 断言）。

### 4. 验收证据（Proof）
- **命令验证**：
  - `pnpm run typecheck && pnpm run build && pnpm test` 全部通过（含新增冷启动跨轮门全场景单测：首轮拦截、第 2 轮自动解锁、`!go` 与环境变量豁免、子代理/Swarm 继承与 `share`/`branch` 拦截、接力 `building` 任务自解锁提示、归档复位到 `turnSeq + 1`、高置信度 Shell 写命令拦截与只读命令放行）。
  - `tlx skill sync && tlx spec check && tlx diff-tests` 全绿（Spec 同步更新并在提交前 `ack`，无已有测试断言被削弱）。
- **视觉/交互验证**：无（纯 CLI / Hook 引擎改动）。

---

## 给 AI 看（执行、关联与接力）

### 改动清单与顺序
1. `src/core/task.ts` — `SessionState` 新增 `freeCycleStartTurn: number`（默认 `1`，兼容旧 session JSON 读取）；`archiveTask()` 清理关联会话指针时复位 `sess.freeCycleStartTurn = Math.max(1, sess.turnSeq + 1)`。
2. `src/hooks/agy.ts` — 实现冷启动跨轮门：
   - 新增开关判定 `isColdStartGateEnabled()`（默认开，`TLX_COLD_START_GATE=0|false|off` 关）与行首 `!go` 判定 `isColdStartBypassInput()`；
   - `handlePreInvocation`：在更新 `turnSeq` 后，若命中 `!go` 则将 `freeCycleStartTurn` 压至 `Math.min(sess.freeCycleStartTurn, sess.turnSeq - 1)` 立即放行本轮；
   - `isColdStartLocked(sess)`：`!active && sess.turnSeq <= sess.freeCycleStartTurn`；
   - `handlePreToolUse`：
     - 子代理/Swarm 分支：当父会话无活跃任务且处于冷启动锁定时，拦截仓内非 `.trellis/` 文件写工具及明显 Shell 写命令（且不传播 `touched`）；
     - 主会话 `swarm(action="add")`：无活跃任务且冷启动锁定时，若 `workspace` 为 `share` 或 `branch` 直接 `deny`；
     - 主会话文件写工具：无活跃任务且冷启动锁定时，拦截仓内非 `.trellis/` 文件（放行 `.trellis/**` 与仓外路径），拒信明确禁止用命令/脚本绕过，并在仓内存在 `building` 任务时附带 `tlx task use <slug>` 自解锁提示；
     - 主会话 Shell 命令工具：无活跃任务且冷启动锁定时，对高置信度就地写命令（`sed -i` / `perl -i` / `git apply|merge|cherry-pick` / `patch` / `Set-Content|Add-Content|Out-File` / 非 `/dev/null` 且非 `.trellis/` 的 `>`/`>>` 重定向，放行 `2>&1` 等 fd 重定向与 `tlx` 只读/建单/认领命令）返回 `deny`。
3. `src/templates/content.ts` + `.trellis/skills/tlx-plan/SKILL.md` + `tlx skill sync` — 微调 `tlx-plan` 第 2~3 条：存在未决分歧时本轮只抛 2~4 个带源码证据与推荐项的决策点，禁止抢先落盘 `plan.md`；同步更新 `.trellis/workflow.md`（及 `TEMPLATE_WORKFLOW_MD`）与 `README.md` 能力边界描述。
4. `.trellis/spec/task-session-contract.md` + `.trellis/spec/agy-hook-contract.md` — 同步更新契约文档，记录 `freeCycleStartTurn` 语义、冷启动跨轮门、子代理继承、`!go` 与 `TLX_COLD_START_GATE` 开关、及轻量 Shell 拦截边界。
5. `test/task.test.ts` + `test/agy-hook.test.ts` — 补全 `archiveTask` 复位 `freeCycleStartTurn` 断言与冷启动跨轮门全套集成测试，调整原 Stop 测试中未进轮次直接编辑的夹具前提（保留全部既有断言）。
6. 构建与验收：`pnpm run typecheck && pnpm run build && pnpm test && tlx skill sync && tlx spec check && tlx diff-tests`。

### 关联 Spec / Skill / Research
- Spec（`tlx spec match` 命中）：
  - `.trellis/spec/agy-hook-contract.md`
  - `.trellis/spec/task-session-contract.md`
- Skill：`.trellis/skills/tlx-plan/SKILL.md`
- 调研记录：无

### Handoff 快照（阶段切换/开新会话前更新，保持精炼）
- **当前环节**：`planning`（已落盘 `plan.md`，等待用户下一轮确认）
- **已确认决策**：采用“冷启动跨轮门 + 4 个防翻车补丁（含 `share`/`branch` Swarm 拦截）+ `tlx-plan` 有分歧禁抢写”，不内置 `tlx-grill`
- **关键文件**：`src/core/task.ts`、`src/hooks/agy.ts`、`src/templates/content.ts`、`test/agy-hook.test.ts`、`test/task.test.ts`
- **下一步**：用户确认后运行 `tlx task start cold-start-turn-gate` 解锁实施
