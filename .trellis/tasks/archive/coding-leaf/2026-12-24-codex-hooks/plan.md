# Plan: codex-hooks

## 本片目标与改动（仅 1 个可独立验证的最小闭环）
- 新增 `tlx init --codex-hooks`，仅在 Codex CLI 跑通同会话状态注入、planning 拒写、building 放行与 Stop 审计。详见[协议及验收清单](research/acceptance.md)。
- **留待后续切片**：Swarm 映射等有稳定事件样本再评估。其他宿主、通用验收 CLI 和桌面端独立认证不在范围内。

## 不动区与风险
- 保持默认初始化、AGY 的 `--hooks` 和零运行时依赖。仅在临时仓库试装，保留用户配置。写入护栏只覆盖直接补丁，Shell 写入不受保护。

## 验证方式
- Antigravity 执行 `pnpm run check`，新增协议、安装和旧行为回归全部通过后执行 `node dist/cli.js init --bin-only` 同步已构建产物。
- Codex 独立复核并按清单真机验收，缺少宿主执行证据的项标未验证。通过后交用户确认归档。

## 关键文件与接力
- **关键文件**：入口 `src/cli.ts`、`src/core/flags.ts`、`src/core/init.ts`，新增 `src/hooks/codex.ts` 和 `src/core/codex-hooks.ts`，复用 `src/hooks/agy.ts`、`src/core/session.ts`，同步 `README.md`、`test/init.test.ts` 和新增 `test/codex-hook.test.ts`。
- **决策与理由**：独立布尔开关兼容旧 CLI。仅提取两端相同的状态、路径和审计规则，协议翻译独立维护。若真机与文档不符，记录版本、脱敏样本和调整依据。
- **下一步**：用户审阅通过后，Antigravity 用 tlx-build 执行 `node .trellis/bin/cli.js task use codex-hooks` 和 `node .trellis/bin/cli.js task start codex-hooks`，先写协议测试。自测后保留 building，交 Codex 做 tlx-verify 和真机验收。
