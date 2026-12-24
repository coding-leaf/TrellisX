# task-authorization 实施交付与复验索引

本片已交付送审快照（`task review`）、内部批准接口（`approveTaskRevision`）和一次性开工校验（`startTask`）。用户已确认本片收尾。

## 独立复验与归档结论

- **PASS，保留一项非阻塞风险。** 隔离副本运行 `pnpm run check` 通过 74/74 项测试。独立复验确认存活进程持锁时竞争方被拒绝、提交前复核能发现此前的改稿、矛盾消费记录被拒绝。跨会话接手时，CLI 指向获批快照。
- **已复现，未修复。** 首次重命名 `task.json` 遇到模拟的 `EBUSY` 后，在 10 ms 重试等待期间改写 `plan.md`，第二次重命名成功，任务进入 building 并消费批准。重试未重新校验工作计划。此情形限定了[验收清单](research/acceptance.md)第 10 项的覆盖范围。
- **接受理由。** 工作计划可能与获批内容不同，原批准仍只覆盖冻结快照。本片主要防误操作和常规流程绕行。若实际使用中出现此类并发冲突，优先在每次重命名尝试前复核。
- **后续接力。** 下一步先讨论宿主如何把真实批准绑定到用户看到的具体快照。本次许可仅覆盖第二片收尾，未启动后续任务。

## 模块职责划分

- `src/core/approval-fs.ts`：文件系统安全原语、符号链接/目录联接链路拦截、单描述符一致性文件读取（`lstat` + `open` + `fstat` inode 核对）、无回退原子暂存重命名（`stageAtomicFile`）与按任务排他锁（存活进程永不误回收 + 提交前锁令牌栅栏 `assertHeld`）。
- `src/core/approval-store.ts`：策略识别（Fail-Closed）、任务与版本标识校验、换行归一化 SHA-256、`task.json` 与 `state.json` 各状态闭环跨字段不变量校验、版本快照摘要核验。
- `src/core/approval.ts`：送审、内部批准、一次性开工提交及只读五态检视状态流转编排，对外统一导出契约供 `src/core/task.ts` 与 `src/cli.ts` 复用。

## 策略识别、排他提交顺序、外部写入边界与异常恢复

- **策略识别（Fail-Closed）**：`readAuthorizationPolicy` 以 `fs.lstatSync` 读取 `.trellis/policy.json`。仅 `ENOENT` 判为“尚未安装”（`basic`）；非普通文件、符号链接/目录联接、读取异常、JSON 解析失败或字段不匹配（非 `{ "version": 1, "authorization": "required" | "basic" }`）一律抛 `AuthorizationError`（`POLICY_READ_ERROR` / `POLICY_INVALID`）。任务一经在增强策略下创建或送审即在 `task.json` 持久化 `authorizationRequired: true`，后续即使删除 `.runtime/approvals/` 或 `.trellis/policy.json` 也不会降级回基础流程。
- **排他锁与存活持有者保护**：`review`、`approveTaskRevision` 与 `startTask` 通过 `.trellis/.runtime/approvals/locks/<taskId>.lock`（`fs.openSync(..., "wx")`）互斥。`tryEvictStaleLock` 仅在锁持有者 PID 经 `process.kill(pid, 0)` 确认为已终止（`ESRCH`）或锁内容因写盘中断损坏时回收；**只要持锁 PID 仍存活，无论锁龄多长均绝不强制清理**，并在最终落盘前执行 `lock.assertHeld()` 校验本进程锁令牌仍在盘上，杜绝双进程同时持锁双消费。
- **跨字段闭环校验**：对 `state.json` 与 `task.json` 实施全状态字段约束——`pending` 禁止携带任何批准/失效/消费时间戳或会话；`approved` 必须含 `approvedAt` 且 `supersededAt`/`consumedAt`/`consumedBySessionId` 全为 `null`；`superseded` 禁止含消费字段；`consumed` 必须与顶层 `consumedRevisionId` 及 `currentRevisionId` 双向唯一对应；非当前历史版本必须全为 `superseded` 且序号严格递增；`planning` 态 `task.json` 禁止已含 `startedAt`/`archivedAt`/`consumedApproval`，且批准开工时 `task.json.lastReviewRevisionId` 必须非空并与 `currentRevisionId` 一致。任何矛盾记录一律按 `CORRUPTED_RECORD` / `IDENTITY_MISMATCH` 拒绝。
- **单点提交前一致性复核与外部写入非原子边界**：
  - `authorizeAndCommitTaskStart` 在完成快照核验、范围门禁（`--large` 仅作用于旧范围检查）及双端 `.tmp` 预写之后、执行 `renameSync(task.json.tmp, task.json)` 紧前，再次校验锁令牌持有权、重读 `task.json` 原文未变且重算 `plan.md` SHA-256 仍与获批版本一致；若期间 `plan.md` 被替换则立即清理 `.tmp` 并以 `REVISION_INVALIDATED` 中止提交。
  - **外部非协作写入边界说明**：由于本地文件系统对 `plan.md` 与 `task.json` 两个独立普通文件不提供跨文件内核事务隔离，不遵守 `.lock` 协议的外部编辑器或同权限进程仍可能在 `renameSync` 系统调用同一瞬或提交后改写工作区 `plan.md`。为此，`task.json` 在提交瞬间固化不可变的 `consumedApproval`（`revisionId`、`planSha256`、`snapshotRelPath`），且增强模式下 `task start`、`task use`、`task current` 均明确输出**已批准快照路径作为实施范围的权威依据**（注明工作区 `plan.md` 仅供可变实施笔记使用），防止模型仅读取可变 `plan.md` 导致范围漂移。
- **异常退出恢复**：
  - 锁持有进程崩溃退出后，后续调用通过 `ESRCH` 自动清理陈旧 `.lock`，不会永久卡死。
  - 送审或开工提交前写入失败：临时文件自动清理，不留半写 JSON、半份批准或错误 `building`，恢复后可直接重试。
  - `task.json` 已提交后会话绑定写入失败：开工与批准消费已生效，重复 `task start` 拒绝二次流转，恢复后执行 `task use <slug>` 即可完成会话接力而不重开工。

## 14 项验收清单与 3 项复验回归测试对应关系

测试文件：`test/approval.test.ts`（全部采用独立临时仓、真实 `.trellis/bin/cli.js` 子进程及固定预期文本“只改登录页”/“增加支付入口”与独立计算的 SHA-256 校验）。

| 编号 | 对应测试名（`test/approval.test.ts`） | 关键可复核证据摘要 |
|---|---|---|
| 01 | `case 01: enhanced project blocks invalid plans from review and blocks unreviewed valid plans from start (CLI & core)` | 模板占位、空白、缺失 `plan.md` 均拒绝 `review`/`start`；填好未送审直接 `start` 在 CLI 与核心均以 `NOT_REVIEWED` 拒绝，保持 `planning`。 |
| 02 | `case 02: review outputs full plan and openable snapshot, duplicate review reuses revision, and current/use/review never approve` | `task review` 输出完整计划与可直接读取的快照绝对路径；同内容二次送审复用同一 `revisionId` 与快照且仍为 `pending`；`current`/`use`/`review` 后 `start` 仍以 `PENDING_APPROVAL` 拒绝。 |
| 03 | `case 03: valid approval + duplicate approve/review idempotency + cross-session handoff start once + repeat start rejection` | **跨会话成功**：`sess-alpha` 送审并获批（重复批准/重复送审不生成第二份可用授权），`sess-beta` 执行 `task use` + `task start` 一次成功进入 `building` 并记录 `consumedApproval`；甲乙再次 `start` 均以 `ALREADY_STARTED` 拒绝，`startedAt`/`consumedAt` 不变。 |
| 04 | `case 04: pre-approval and post-approval edits invalidate request/approval; CRLF/LF conversion succeeds while space/body edits block` | 批准前改稿使旧送审请求拒绝获批且不自动替换目标；批准后改稿（含单空格差异与正文变更）以 `REVISION_INVALIDATED` 拒绝开工；纯 `CRLF`/`LF` 转换正常获批并开工。 |
| 05 | `case 05: re-review preserves old snapshot, invalidates previous version & late approvals, and reverting content does not resurrect old revision` | **旧版拒绝**：从“只改登录页”改稿重送“增加支付入口”生成独立新快照，原快照内容不变并提示前版失效；迟到的旧版批准以 `REVISION_SUPERSEDED` 拒绝；改回原内容重送生成第三版 `pending`，不复活首版或其旧批准。 |
| 06 | `case 06: cross-task, cross-owner same-slug isolation, resolution parity (current/slug/owner-slug/dir), and same-day archive+recreate new identity` | 当前会话、`slug`、`owner/slug`、相对/绝对任务目录解析规则一致且禁止跨 owner 回退；A 的批准无法用于 B 或 `bob/task-a`；归档（含已批准未开工即归档）后同日同名重建分配新 `taskId`，旧批准作废。 |
| 07 | `case 07: missing/corrupted approval records, snapshots, ID/digest swaps, policy read errors, distinct diagnostics, and traversal safety` | 移除/破坏 `state.json` 或快照、置换 `taskId`/`revisionId`/摘要、删除策略文件后的粘性校验、策略损坏/非普通文件均各自拒绝且不降级；缺失、损坏与正常待审提示可区分；`../` 越界 ID 与目录联接（junction）均被拦截，仓外哨兵文件零写入。 |
| 08 | `case 08: no bypass via --large, --session, --user, forged flags, public approve CLI, env vars, disabled hooks, or direct core startTask` | `--large`、`--session`、`--user`、伪造 `--approve`/`--skip-approval`/`--force`、`task approve`、关闭或删除 Hook 配置及核心直接调用均无法绕过授权。 |
| 09 | `case 09: oversized approved plan still hits slice scope gate without consuming approval, then succeeds with --large` | 超 12 个核心路径的获批计划不带 `--large` 启动被范围门禁拦截且保留 `approved` 未消费状态；随后带 `--large` 启动成功消费一次并进入 `building`。 |
| 10 | `case 10: multi-process concurrent start race, concurrent re-review vs old approve, and edit-vs-start race` | **多进程并发**：屏障同步双独立进程同时 `task start` 严格一成（退出码 `0`）一败（退出码 `1`）；并发改稿重送与旧版迟到批准竞争、已批改稿后并发重送与启动竞争均只保留新版待审、无双消费或半写/残留临时文件。 |
| 11 | `case 11: injected write failures on review save, start commit, post-commit session bind, and stale lock recovery` | **故障注入与恢复**：送审写盘 `ENOSPC`、开工提交 `task.json` 重命名 `EIO`、提交后会话绑定 `EIO` 及死进程遗留 `.lock` 均按预期回滚或通过 `task use` 恢复接力，无永久卡死或半份批准。 |
| 12 | `case 12: post-start plan debugging edits preserve original approved snapshot, and task current is strictly read-only` | `building` 阶段在 `plan.md` 增补调试记录不影响原获批快照；换会话执行 `task current` 前后核对字节与 `mtimeMs` 完全零改动，`startedAt` 稳定。 |
| 13 | `case 13: basic project requires zero extra steps; legacy planning backfills identity on review and existing building hands off in enhanced mode` | 基础项目沿用 `create -> use -> start -> archive`；增强策略下旧 `planning` 拒绝直启、首次 `review` 自动补 `taskId` 后走完批准开工；既有 `building` 可直接 `use`/`current`/`archive`，不重置状态、不追溯批准。 |
| 14 | `case 14: CLI help discovers review, create/use/current distinguish all 5 states without inducing skip, and installed repo CLI works end-to-end` | `--help` 可发现 `review`；基础模式与增强模式提示各自准确且不诱导自批或跳步；安装后仓内 `.trellis/bin/cli.js` 的 `task current` 清晰区分五态并走通送审与开工正反例。 |
| B1 | `blocker 01 regression: live lock holder exceeding 30s age is never evicted and never allows double approval consumption` | 存活持锁进程在未提交前锁龄超 60 秒时，第二独立 CLI 进程绝不清理活锁、以锁超时非零退出，仅持锁方完成唯一一次消费。 |
| B2 | `blocker 02 regression: replacing plan.md between initial validation and final task.json commit aborts start, and CLI points to approved snapshot as authoritative scope` | 在初始校验与 `task.json.tmp` 预写完成之后、最终提交重命名之前替换 `plan.md`，`startTask` 以 `REVISION_INVALIDATED` 中止且不消耗批准；恢复后 `start`/`use`/`current` 均显式指引以已批准快照路径作为权威实施范围。 |
| B3 | `blocker 03 regression: contradictory cross-field approval and task records (e.g. status=approved with consumedAt) are strictly rejected` | 覆盖 `status=approved` 伴随 `consumedAt`/`consumedBySessionId`/`supersededAt`、`pending` 伴随 `approvedAt`/`consumedAt`、非当前历史版本残留 `approved`、`consumedRevisionId` 与版本状态失配、`snapshotRelPath` 串指及 `task.json` `planning` 伴随 `startedAt` 等矛盾记录，CLI 与核心均拒绝开工且 `task current` 诊断为 `corrupted_record`。 |

## 本片边界与已知限制（非覆盖项说明）

- 按计划边界，本片未接入 AGY / Codex 正式宿主输入拦截与展示绑定、未加安装期策略开关、未改写既有 `--large` 计数规则与归档门禁。
- 测试夹具通过内部 `approveTaskRevision` 模拟宿主提交批准，仅验证核心状态机、摘要绑定、并发互斥与故障恢复；**不能证明真实人类审阅过快照、不能防范同权限进程直接篡改本地磁盘文件，也不提供跨设备授权证明**。
