# agy-hook-authorization 实施交付与自验记录

本片已打通增强任务在 Antigravity 下从送审展示冻结方案到聊天单行批准的链路，并提供可独立加载的 Agent Plugins 1.1.0 最小插件样例。用户已决定按现状归档，以下独立验收结论优先于实施自验记录。

## 归档结论

用户知悉以下两项复现结果和双端真人未测范围后决定归档。两项均未修复。

- B1 缺少 hook_event_name 时，只要会话、任务与短码等其余条件匹配，仍可批准。原自验关于非 UserPromptSubmit 事件的结论不覆盖缺失字段。
- B2 在 Hook 解析当前任务之后、获取锁之前切换到另一任务，原任务仍可能获批。复现中批准没有转给新任务。
- Codex 隔离复验首轮 78/79，临时会话目录清理出现 ENOTEMPTY，重跑 79/79。App 和 CLI TUI 真人流程未验证。非交互宿主结果来自实施方记录。
- 归档同步迁移两处测试样例路径，保留原断言。未启动下一片。

## 改动摘要与模块边界

- [src/core/session.ts](../../../../../src/core/session.ts)：新增 `resolveCliSessionWithSource`、`isValidAgySession`、`isValidAgySessionId`、`isSessionBoundToTask`，区分 `explicit` / `tlx_env` / `codex_env` / `default` 会话来源，拒绝缺失会话、默认会话（`default`）与 Codex 会话参与 Antigravity 聊天批准，同时保持既有 `resolveCliSession` 返回结构兼容。
- [src/core/approval-fs.ts](../../../../../src/core/approval-fs.ts) & [src/core/approval-store.ts](../../../../../src/core/approval-store.ts)：在 `.trellis/.runtime/approvals/<taskId>/challenge.json` 落盘待审短码绑定（`repoKey`、`sessionId`、`taskId`、`taskRelDir`、`revisionId`、`planSha256`、`code`、`issuedAt`），使用 31 字符无歧义字母表（去除 `0/1/I/L/O`）生成 4 位短码，提供闭环 Schema 校验、符号链接阻断与跨活跃任务短码冲突扫描。
- [src/core/approval.ts](../../../../../src/core/approval.ts) & [src/core/task.ts](../../../../../src/core/task.ts)：
  - `submitTaskReview` 在既有任务锁内完成短码签发：同会话同版重示复用、另一会话重审同版复用快照并强制换码撤回旧会话提示、改稿重审撤销旧码、已批准版本不再发码、冲突自动重摇并在耗尽时拒绝写入。
  - 抽取 `approveTaskRevisionInLock` 复用全部快照与正文摘要核验，新增 `approveTaskRevisionByChallenge` 在同一任务排他锁内复核展示绑定（仓库、会话、任务、版本、摘要、短码与磁盘碰撞）并提交批准、记录 `approvedSourceSessionId`、清理 `challenge.json`；并发换码后旧请求不得提交，重复提交不增加授权，批准后保持 `planning`。
- [src/hooks/agy-approval.ts](../../../../../src/hooks/agy-approval.ts) & [src/hooks/agy.ts](../../../../../src/hooks/agy.ts)：
  - 新增 `detectAgyApprovalPlugin`（仅扫描工作区 `.agents/plugins` 等目录，拒绝符号链接，识别缺失 / `disabled: true` / `TLX_DISABLE_HOOKS=1` / 损坏配置，不读改用户全局配置）。
  - 新增 `handleUserPromptSubmit` 并接入 `runAgyHook("user-prompt-submit", ...)`：普通对话 O(1) 返回 `{}`；仅接受同仓同会话、当前绑定任务匹配的独立单行 `批准 <4位短码>`；引用与问句不批准且不阻断问答（通过 `additional_context` 提醒未批准）；附带指令、残缺/错码、旧码、错仓、错会话、切任务、冲突、改稿失效等返回 `decision: "deny"` 与可执行恢复提示，**全程不记录聊天原文、不回显有效短码**；原生 `PreInvocation` 与非 `UserPromptSubmit` 事件绝不触发批准。
- [src/cli.ts](../../../../../src/cli.ts)：增强模式 `task review` 在同一份输出中提供冻结正文、快照路径与可复制批准行；仅向已绑定当前任务且插件就绪的有效 Antigravity 会话出码；缺失/默认/Codex/未绑定会话或插件缺失停用时给出可执行恢复提示；`basic` 模式与已批准版本保持原行为。
- 最小便携插件样例：[plugin-sample/trellisx-agy-approval/](plugin-sample/trellisx-agy-approval/README.md)（`plugin.json`、`hooks.json`、`scripts/user-prompt-submit.mjs`、`README.md`），经 `agy plugin validate --strict --json` 校验 0 error / 0 warning，且不复用已停用探针。
- 运行时同步：已执行 `pnpm build && node dist/cli.js init --bin-only` 同步 `.trellis/bin/`（含新增 `.trellis/bin/hooks/agy-approval.js`）。

## 自动化验证结果

| 验证项 | 命令 / 位置 | 结果 |
|---|---|---|
| 类型检查 + 构建 + 全量单测 + Spec 严格检查 | `pnpm run check` | **PASS**（79/79 通过，0 失败；`Spec Check: no specs configured.`） |
| 便携插件 1.1.0 严格校验 | `agy plugin validate .trellis/tasks/archive/coding-leaf/2026-12-24-agy-hook-authorization/plugin-sample/trellisx-agy-approval --strict --json` | **PASS**（`agentPluginsSpec: true`, `hooks: 1`, 0 error / 0 warning） |
| 测试断言差异审计 | `node .trellis/bin/cli.js diff-tests` | 仅修改 `test/agy-hook.test.ts` 顶部 2 行 import 并新增 3 组端到端测试；`test/approval.test.ts` 新增 2 组核心与并发测试，零削弱既有断言 |

自动化覆盖清单：
- [test/agy-hook.test.ts](../../../../../test/agy-hook.test.ts)（新增 3 组测试）：同版重示复用、普通对话 `{}` 放行、问句/引用不批准且不阻断、附带指令/残缺/错码/旧码拒绝且不记录原文/不泄漏有效码、精确批准记录来源会话并保持 `planning`、已批准版本不再发码且重复提交不增授权、换会话 `task use` + `task start` 一次消费与二次拒绝、单纯 `task use` 不转移批准资格、跨会话重审复用快照并换码撤旧提示、改稿失效与重审、切任务隔离、同名归档重建隔离、错仓与跨仓复制 `challenge.json` 拒绝、缺失/默认/Codex/未绑定会话拒绝、插件停用/`TLX_DISABLE_HOOKS=1`/损坏配置/畸形 JSON、原生 `PreInvocation` 重放无效、便携插件包装脚本子进程端到端。
- [test/approval.test.ts](../../../../../test/approval.test.ts)（新增 2 组测试）：短码碰撞重摇、碰撞耗尽拒绝落盘、磁盘人为碰撞双方拒批、`basic` 模式零回归、以及多进程在真实任务锁竞争下的“跨会话换码 vs 迟到旧会话提交”并发拦截测试。

## 隔离仓真实宿主实测证据（脱敏）

环境：Windows 11 + Node + Antigravity CLI `1.6.4`，均在独立临时 git 仓（`%TEMP%/tlx-agy-live-*`、`%TEMP%/tlx-agy-handoff-*`）手动加载样例插件，实测后即删除临时仓，零修改 `~/.gemini/config/` 与主仓插件目录。

1. **会话对齐 + 问句/子代理/复述 + 新进程代批无效 + 同会话批准闭环**（`sessHash=cc0ac7b10c`, `revId=rev_0001_2ed46be000531318`）：
   - `agy plugin validate --strict --json`：`agentPluginsSpec=true, hooks=1`。
   - 真实 `agy -p` 会话执行 `task create` → 写 `plan.md` → `task review`：`PreToolUse` 自动桥接会话 ID，生成 4 位短码，送审输出包含完整批准行，`state.json` 为 `pending`。
   - 同会话 `agy -r <sid>` 发送含批准行的问句并要求调用只读 `research` 子代理及正文复述：`exit=0`，盘面 `statusStillPending=true`、`challengeStillExists=true`。
   - 新进程 `agy -p "批准 <CODE>"`（新会话代批尝试）：`exit=1`，`blockedByHook=true`（`permission_denied: message blocked by a UserPromptSubmit hook`），盘面 `statusStillPending=true`。
   - 同会话 `agy -r <sid> -p "批准 <CODE>"`：`UserPromptSubmit` 批准成功（`approvedSourceMatchesPresented=true`、`challengeCleared=true`），模型收到 `additional_context` 后在同一轮完成一次 `task start` 消费；后续跨会话再次 `task start` 被拒绝（`start1Exit=1, start2Exit=1`）。
2. **同会话批准保持 `planning` + 跨会话接力开工一次**（`sessHash=7f491f71ac`）：
   - 同会话 `agy -r <sid> -p "批准 <CODE>"` 后（模型未立刻开工）：`revStatus="approved"`、`approvedSourceMatchesPresented=true`、`taskStatusStillPlanning=true`、`challengeCleared=true`。
   - 另一会话 `handoff-sess-2` 执行 `task use`（`exit=0`）→ 首次 `task start`（`exit=0`, `taskStatus="building"`, `consumedBy="handoff-sess-2"`）→ 二次 `task start`（`exit=1`）。

## 未测项与残余风险（单列）

- **未测项（需真人交互实测，未假定通过）**：
  1. **Antigravity 桌面 App GUI 真人交互实测**：隔离仓手动复制 `plugin-sample/trellisx-agy-approval/` 至 `.agents/plugins/` 并开启 `.agents/hooks.json` 后，真人打开 App 会话核对送审输出、先发问句保持待审、再发完整批准行获批、新开会话接手开工。
  2. **Antigravity CLI TUI 真人交互实测**：隔离仓内运行交互式 `agy` TUI，真人键盘依次执行上述正反例流程。
- **残余边界与风险**（与 `plan.md` 一致）：
  - 本实现依赖工作区已受信任、宿主开启 Agent Plugins 1.1.0 特性标志、以及 `.agents/hooks.json` 会话桥接生效；若 Hook 缺失/异常或插件停用，状态机保持 Fail-Closed（停在 `planning` 拒绝开工），但未接入命令/写入拦截的直接文件改写仍留待后续切片处理。
  - 短码防常见误操作、串会话与版本歧义，无法排除同权限同会话脚本伪造或直接篡改本地状态文件。
