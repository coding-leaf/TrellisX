# Approval-Probe 隔离探针与复现套件

> **已停用，仅保留历史记录。** 同名 Hook 可能被误删，快照文件符号链接可能导致越界写入。修复并复验前不要执行下列命令。参见[归档风险记录](../../delivery.md)。

本目录保存 `approval-probe` 的零依赖隔离探针模板与控制脚本，不接触 TrellisX 正式源码、仓库 `.agents/hooks.json` 或 `~/.gemini/config/`。

## 历史实验命令（已停用）

```powershell
# 1. 在 %TEMP%\tlx-approval-probe-ws 初始化干净隔离实验仓（仅接受 OS 临时目录下 tlx-approval-probe-* 空白或已归属目录）
node .trellis/tasks/coding-leaf/2026-12-24-approval-probe/research/probe-kit/probectl.mjs init baseline

# 2. 在已归属隔离仓内切换阶段（baseline | native | portable | both）
node "$env:TEMP\tlx-approval-probe-ws\probe\probectl.mjs" phase native
node "$env:TEMP\tlx-approval-probe-ws\probe\probectl.mjs" phase portable
node "$env:TEMP\tlx-approval-probe-ws\probe\probectl.mjs" phase both
node "$env:TEMP\tlx-approval-probe-ws\probe\probectl.mjs" phase baseline

# 3. 查看实时脱敏事件与标记文件状态
node "$env:TEMP\tlx-approval-probe-ws\probe\probectl.mjs" status
```

## 安全与设计要点
- **目录保护的范围**：已移除递归删除，检查临时目录边界、工作区归属及部分链接路径。快照文件本身仍存在上述例外。
- **细粒度阶段清理**：切换阶段时仅增删 `.agents/hooks.json` 内的 `"tlx-probe-native"` 键（保留同文件其他 Hook 配置），以及仅卸载带 `io.trellisx.approvalProbe` 归属元数据的 `.agents/plugins/tlx-probe-portable/`（保留其他插件与 `.agents/` 其他子目录）。
- **无预过滤与严格脱敏**：原样记录各生命周期事件脱敏元数据，不预过滤问句、引用或子代理反例；不保存真实路径、原始 UUID、完整提示词或凭据。
