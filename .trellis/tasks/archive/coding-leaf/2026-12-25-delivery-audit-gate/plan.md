# Plan: 交付核账、禁静默 spec ack 与验收底线（Slice 2 · 瘦身版）

## 本片目标与改动
作为护栏收口的 **Slice 2**，以最小确定性改动补齐 **2C（防 Agent 未改 Spec 静默签收）** 与 **2B + 4（`task archive` 确定性核账 + 验收防弱考卷与沉淀时序对齐）**，零弹窗、零新参数、零启发式黑名单、零三方死锁。

- **治理变更**：`.agents/skills/tlx-plan/SKILL.md`, `.agents/skills/tlx-verify/SKILL.md`, `.agents/skills/tlx-distill/SKILL.md`

1. **拦截未改 Spec 的 Agent 静默 `spec ack`（2C）**：
   - 在 `src/core/session.ts` 新增 `resolveBridgedAgentSessionId()`：识别非空且归一化不为 `"default"` 的 Antigravity `TLX_SESSION_ID` 或 Codex `CODEX_THREAD_ID`（不要求已配 Codex Hook，覆盖默认仓 Codex 盲区，不把 `--session` 视为桥接）；注释区分仅用于 `task start` 的 `resolveBridgedAgySessionId()`。
   - 在 `src/core/spec.ts` 为 `ackSpecs(repoRoot, specArgs, options?)` 增加 `requireSpecChanged?: boolean`：先完成全部目标路径校验，再检查每个目标——仅当 `.trellis/spec/.ack.json` 已存在该 Spec、`hashFileNormalized(absPath) === existingAck.specHash`（Spec 文本未改）**且**受监控文件确有变更（`diffFileHashMaps(existingAck.files, currentFiles).length > 0`）时收集并一次性原子拒绝（不写盘，仅陈述事实并要求向用户汇报变更对契约的影响，不提示通过改写 Spec 解锁）；首次建 Spec、已改过 Spec、受监控文件无变动的幂等重 ack 及独立人工终端正常放行。
   - 在 `src/cli.ts` 的 `spec ack` 分支接入 `resolveBridgedAgentSessionId()`，并将 `spec check` 对 `stale` 的 `Action:` 收紧为中性指引（仅外部契约/隐性暗坑变化时更新 Spec，纯重构向用户确认后由开发者在本地终端签收，不输出可直接照抄的 `spec ack` 命令串；保留 `unacked` 引导）。
2. **`task archive` 确定性核账与 `merge-base` 修复（2B + 4 代码层）**：
   - 在 `src/core/git.ts` 使 `getChangedFilesSince` 与 `getMergeBase` 对齐（存在共同祖先时按 `mergeBase..HEAD` 比较，避免跨分支噪音）。
   - 在 `src/core/task.ts` 的 `archiveTask` 移动目录（`fs.renameSync`）**之前**，仅对 `status === "building"` 任务执行轻量 Fail-Open 只读核账（两项核账独立 `try/catch`，绝不因核账异常阻断归档）并返回 `warnings: string[]`（`planning` 草稿跳过核账；`src/cli.ts` 负责打印，并保留现有 `findArchiveSpecTipAreas` 的 `Tip:` 行为）：
     - **Spec 状态核账（含非 git 仓）**：复用 `checkSpecs(repoRoot)` 同时检查 `stale` 与 `unacked`（`missing-ack` / `spec-modified`），任一非空均输出 🟡 警告（不硬阻断，消除与 2C/3A 的三方死锁及脏工作区连坐；文案中若含 CLI 提示须通过 `repoCliCommand(repoRoot)` 注入）；
     - **测试断言改动核账**：先校验 `isGitRepo` 与 `resolveGitCommit`，通过后复用 `filterRiskyModifiedTests(scanTestDiff(repoRoot, resolvedBase))`，若非空输出 🟡 中性事实提醒（提示既有测试断言存在改动/删除、请确认均属契约演进等价迁移，不写“未复核”，不查 session `reviewedTestFingerprints`）；非 git 仓或 `baseCommit` 缺失/不可解析时跳过 diff 并输出 🟡 基线跳过提醒（仍执行上述 `checkSpecs`），不抛错。
3. **验收防弱考卷与沉淀时序对齐（4 技能层，各补 1 句硬口径）**：
   - 同步更新 `src/templates/content.ts` 中的 `CORE_SKILLS`（`tlx-plan`、`tlx-verify`、`tlx-distill`）及本仓 `.agents/skills/tlx-plan/SKILL.md`、`.agents/skills/tlx-verify/SKILL.md`、`.agents/skills/tlx-distill/SKILL.md`（保留 `test/init.test.ts` 全部既有锚点与 LF 逐字节同步）：
     - `tlx-plan`：要求涉及业务流程、状态流转或 UI 交互/接线的改动须写出行为级断言或真实调用链核查（编译与静态扫描仅作前置），无法自动测的端单列为已知未测项；
     - `tlx-verify`：业务/状态/交互接线改动若仅有编译或静态扫描证据（且无既有行为测试覆盖或 `plan.md` 已确认的未测说明），直接判 `Blocker` 打回；收尾只列沉淀候选，经用户确认后于 **`task archive` 之后** 再执行 `tlx-distill` 落盘 `.trellis/spec/`；
     - `tlx-distill`：若当前处于未声明对应治理变更的 `building` 态任务，先完成本片并 `task archive` 后再落盘治理文件。

## 不动区与风险
- 不新增确认弹窗、审批凭据、CLI 新命令/新标志或独立子模块；不引入 `isCoreSourceRelPath` 扩展名黑名单及 `> 12` / `≥3 文件 0 测试` 事后启发式规则；`checkSpecs` 与 `Stop` Hook 的 0-Spec O(1) 短路保持不变；`task start` 保持独用 `resolveBridgedAgySessionId()`；本仓根说明保持 `<= 600 B`，零运行时依赖。
- 已知接受的轻量边界：2C 仅识别桥接会话（`TLX_SESSION_ID` / `CODEX_THREAD_ID`），不拦截人工终端与人为清空环境变量的 shell；`archiveTask` 全作 🟡 客观警告不强拦，且在共享分支 `git pull` / `rebase` 时 `scanTestDiff` 可能包含上游测试改动（因非阻断可接受）。
- **留待后续**：本片通过 `tlx-verify` 并合入 `beta` 后，按用户指令决定是否统一发版打标（`v0.2.0-beta.7`）并批量同步本机 8 个业务老仓。

## 验证方式
- `pnpm run clean && pnpm run build && node dist/cli.js init --bin-only && pnpm run check` 全绿（含 `repo-invariants` 校验 `CORE_SKILLS` 与 `.agents/skills/tlx-*/SKILL.md`、模块无环分层、无硬编码 CLI 提示、`.trellis/bin/` 逐字节同步与根说明长度限制）。
- 补齐/更新单测（`test/spec.test.ts`、`test/task.test.ts`、`test/init.test.ts`，修复已有 `test/spec.test.ts` 多路径 CLI ack 用例并确保新建 CLI 子进程测试显式剥离 `TLX_SESSION_ID` 与 `CODEX_THREAD_ID`、指向 `dist-test/src/cli.js`）：
  - 2C：桥接会话（AGY `TLX_SESSION_ID` 与任意仓 Codex `CODEX_THREAD_ID`）下 stale 且未改 Spec 的 `spec ack` 报错且多路径原子不写 `.trellis/spec/.ack.json`；受监控文件无变动的幂等重 ack、首次建 Spec、已改过 Spec 及独立终端（含显式 `--session`）正常放行；`spec check` 对 `stale` 输出中性引导且不含可直接照抄的 `spec ack` 命令串；
  - 2B + 4：`building` 任务归档输出 `Stale Spec`、`Unacked Spec`（`missing-ack` / `spec-modified`）、测试断言改动（中性文案）、非 git 仓/失效 `baseCommit` 跳过 diff 但仍执行 `checkSpecs`，以及核账异常 Fail-Open 不阻断归档的对应 `warnings`；`planning` 草稿归档跳过核账且零警告；`getChangedFilesSince` 跨分叉分支走 `merge-base` 不带入兄弟分支无关文件。
- 完成后派独立只读子代理执行 `tlx-verify` 验收并汇报，本片完结即止步。

## 关键文件与接力
- **关键文件**：`src/core/session.ts`、`src/core/spec.ts`、`src/core/git.ts`、`src/core/task.ts`、`src/cli.ts`、`src/templates/content.ts`、`.agents/skills/tlx-plan/SKILL.md`、`.agents/skills/tlx-verify/SKILL.md`、`.agents/skills/tlx-distill/SKILL.md`。
- **决策与理由**：① 砍掉 `isCoreSourceRelPath` 扩展名黑名单及 `归档 > 12` / `≥3 文件 0 测试` 两条启发式规则，避免多语言老仓打地鼠维护成本与重构误报（切片规模由 `task start` 卡点，测试真实度由 `tlx-verify` 看真实 diff 把关）；② `archiveTask` 仅保留 `checkSpecs`（`stale` + `unacked`）与 `diff-tests`（删改旧断言）两项确定性 🟡 警告，独立 Fail-Open 隔离防死锁与归档故障；③ `resolveBridgedAgentSessionId` 不门控 `isCodexHooksConfigured` 堵住默认仓 Codex 2C 盲区，且对无监控文件变动的干净 Spec 幂等放行；④ 3 个 Skill 各精简 1 句硬口径，对齐 `tlx-distill` 后置落盘与 `tlx-verify` 弱考卷底线。若后续实战发现归档警告被频繁忽略或确需事后规模审计，再另开切片重评。
- **下一步**：停留在 `planning` 态呈交瘦身版 `plan.md` 等待用户确认，确认后执行 `node .trellis/bin/cli.js task start delivery-audit-gate` 串行实施。
