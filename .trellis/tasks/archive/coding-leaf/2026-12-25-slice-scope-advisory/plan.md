# 切片按独立验收目标划分，文件数量仅提示

## 本片目标与改动
- 一片交付一个可以单独判断成败的结果。先写明预期行为、验收方法和通过条件。若两个结果能分别交付和验收，即使只改同一文件也应拆片。同一结果所需的跨层改动、调用方和测试应一起完成。同一规则下可统一验收的批量修复可合在一片。
- 复用 analyzePlanScope 的去重、排除和两项计数。核心文件路径或目录树条目任一超过 12 时，通过其余校验后正常进入 building。首次启动由核心返回临时提示，CLI 向 stderr 合并输出一次，列出超出项的数量和阈值，提醒核对能否独立验收。stdout 成功输出与退出码保持不变。
- 同步计划模板、内置与仓内 tlx-plan、CLI 帮助和治理矩阵 2A/2B。移除按数量拆片、要求额外批准的指引。由规划和评审判断验收边界，CLI 不做语义评分。
- **留待后续切片**：本片通过验收后再收尾接力记录、发布 beta.8、回业务仓。挂起与 Auto 另议，本片不提交发布、不推送。

## 不动区与风险
- 保留计划占位检查、AGY 跨轮快照、治理白名单、用户确认与归档流程。旧 --large 参数继续接受，仅按原逻辑记录首次 largeSliceApproved，不影响提示或其他检查。重入 building 不重复提示、不重写快照。
- 计数仍可能包含正文引用，提示只描述计划提及的范围，不声称是实际改动。若误报频繁，再评估缩小统计范围。无需新增依赖、持久化字段或迁移历史任务。

## 验证方式
- 先用新断言复现旧拦截。分别测 12 项静默、13 个核心路径、13 个目录条目、两项同时超限。核对 CLI 退出码 0、提示次数与内容、持久化 building 和会话状态。保留测试文件和排除段落豁免。独立 CLI 用例清除两个宿主会话变量。
- 验证有无 --large 的首次快照与重入、同轮拒绝和跨轮通过、未填写模板仍拒绝。验证初始化生成的计划模板和 Skill 与仓内规则一致。用跨层单目标、单文件双目标两例人工复核指引。
- 构建同步执行 `pnpm run build` 后执行 `node dist/cli.js init --bin-only`。按仓库流程审查 diff-tests 和两份匹配 Spec，独立 tlx-verify 运行 `pnpm run check`，预期全绿。

## 关键文件与接力
- **关键文件**：`src/core/task.ts`、`src/cli.ts`、`src/templates/content.ts`、`test/task.test.ts`、`test/agy-hook.test.ts`、`test/init.test.ts`，及对应生成的 .trellis/bin 运行文件。
- **治理变更**：`.agents/skills/tlx-plan/SKILL.md`、`.trellis/spec/guardrails-matrix.md`
- **关联 Spec**：另核对 `.trellis/spec/session-bridging.md`，沿用现有桥接与测试隔离规则，无需改文。
- **决策与理由**：保留 12 作为提示阈值，避免调整数字后仍会强制截断同一目标。沿用旧参数与快照保证脚本兼容。若未来移除旧参数，单独审查兼容性。
- **下一步**：用户审阅确认后执行 `node .trellis/bin/cli.js task start slice-scope-advisory`，按 tlx-build 实施。
