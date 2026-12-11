# Delivery: 冷启动跨轮门与 tlx-plan 防抢跑

## 0. 测试断言变更审计（由 `tlx diff-tests` 扫描 + 人工核查）
- **已有测试被修改/删除**：`test/agy-hook.test.ts`（removed lines: 1，仅为 `import` 列表新增 `archiveTask, readSessionState`；Stop 测试仅新增 2 行 `!go` 夹具初始化，**0 条已有断言被删改**）；`test/task.test.ts`（removed lines: 1，仅为注释行扩展，**0 条已有断言被删改**）。
- **新增测试覆盖**：
  - `test/agy-hook.test.ts`：新增完整 `Cold-Start Turn Gate` 集成测试（首轮拦截与不误标 `touched`、第 2 轮自动解锁、子代理/Swarm 继承锁与 `share`/`branch` 拦截、接力 `building` 任务自解锁提示、`archiveTask` 复位 `turnSeq + 1`、高置信度 Shell 写命令拦截（含 `sed -i''`/`-i.bak` 与子目录 `cwd` 相对重定向）及只读命令零误杀、`!go` 与 `TLX_COLD_START_GATE=0` 豁免且 `!go` 绝不绕过 `planning` 锁）。
  - `test/task.test.ts`：新增 `freeCycleStartTurn` 默认值与 `archiveTask` 复位为 `turnSeq + 1` 的断言。

## 1. 实际改动与偏离说明
- **偏离原计划**：`无核心偏离`；实现与审核期间顺手补齐 3 处紧贴本任务的健壮性加固：
  1. `src/hooks/agy.ts`：`isGitMutationCommand` 改为按命令分段首词匹配，消除 `rg -n "git apply"` 误标 `touched` 的历史隐患；
  2. `src/hooks/agy.ts`：`sed -i` / `perl -i` 支持紧贴引号/点号后缀（`sed -i''`、`sed -i.bak`、`perl -i.bak`）；
  3. `src/hooks/agy.ts`：文件目标与重定向相对路径统一按 `data.cwd || repoRoot` 解析，防深层子目录 `../` 相对重定向误判为仓外。

## 2. 行为验货结果

| 场景 | 预期结果 | 实测证据 |
| :--- | :--- | :--- |
| 类型检查与编译构建 | 0 错误并刷新全局链接目标 `dist/cli.js` | ✅ `pnpm run typecheck && pnpm run build` exit 0 |
| 全量单元测试（含新增冷启动与归档复位用例） | 全部通过，无回归 | ✅ `pnpm test` — 18 / 18 pass（0 fail） |
| Skill 投影同步 | `.trellis/skills/tlx-plan/SKILL.md` 同步至 `.agents/skills/` | ✅ `tlx skill sync` — Synced 4 skill(s) |
| Spec 保鲜与测试断言审计 | 受影响 Spec 已同步更新并 `ack`，无断言削弱 | ✅ `tlx spec check` — all 3 watched spec(s) are up to date；`tlx diff-tests` 逐行核查确认 0 断言削弱 |

- **相邻流程防回归抽查**：由独立只读子代理（`research` 沙盒）抽查了 `planning` 阶段白名单与防同轮自批、`Stop` Hook O(1) 快路径与 `touched` 传播、`useTask` Handoff 与 `unboundHintShown`，全部通过无回归。
- **UI 截图对比**（如适用）：无（纯 CLI / Hook 引擎改动）。

## 3. 独立核查分级
- **Blocker**：`无`
- **Nit**：`tlx skill sync` 刷新了 `.agents/skills/*/.tlx-managed` 文件 stat，提交前留意 `git status` 范围即可（`sed -i''`/`-i.bak` 项已在复跑前顺手修复）。

## 4. 0.1% 风险自白
- **没测到的边界**：Windows 双引号内末尾反斜杠（如 `echo "a\" > src/auth.ts`）会被 POSIX `\"` 转义规则吞掉引号；不带 `-Path` 且前置带参数 flag 的 PowerShell 写命令（如 `Set-Content -Encoding utf8 .trellis/notes.md "ok"`）会保守拦截；`cp`/`mv`/脚本文件执行（如 `node script.js`）按约定不纳入轻量 Shell 拦截，依赖拒信约束配合。
- **隐含假设**：`!go` 逃生阀依赖 Antigravity 宿主在 `PreInvocation` 传入 `lastUserInput`（且 `!go` 位于句首并与后续内容以空白分隔）。
- **最建议你瞄一眼的地方**：
  1. [src/hooks/agy.ts](file:///d:/code/Workspace/TrellisX/src/hooks/agy.ts#L323-L480)（`splitShellSegments` + `detectObviousShellFileWrite` 高置信度 Shell 写命令判定）
  2. [src/hooks/agy.ts](file:///d:/code/Workspace/TrellisX/src/hooks/agy.ts#L817-L1020)（主会话与子代理冷启动锁继承及 `building` 接力提示）
