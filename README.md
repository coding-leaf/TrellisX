# TrellisX (`tlx`)

> 跨宿主、仓内自包含、零运行时依赖的 AI 编程工程底座：只要仓库初始化过 TrellisX，任何人或任何设备 `git clone` 后无需全局安装 `tlx`，直接用 `node .trellis/bin/cli.js` 即可体验完整任务流、Skill、测试断言防削弱审计与可选 Spec 防腐；通过按人隔离的 `user` 目录与索引，实现个人多机同步与多人协作零冲突。

---

## 设计边界与工作流

TrellisX 刻意**收束边界**，把重心放在能随前沿模型一起增值的确定性底座，而不做与模型对抗的猫鼠游戏：

- **默认跨宿主、零 Hook 侵入**：用 `AGENTS.md`（含 3 行工作流硬路由，不维护独立 `workflow.md`）+ `.agents/skills/`（`tlx-plan` / `tlx-build` / `tlx-verify` / `tlx-distill` / `tlx-ui`）+ CLI 阶段下一步指引串联工作流，适配 Claude Code / Codex / Cursor / Antigravity / CI。
  - **轻量改动**：直接修改 → 跑验收命令 → 简短汇报。
  - **复杂任务**：`tlx-plan` 对齐并 `task create` → 确认后 `task start` 按 `tlx-build` 编码 → 独立只读 `tlx-verify`（`diff-tests` / 可选 `spec check`）→ 提交后 `task archive`。
  - **重复踩坑 / 纠偏**：`tlx-distill` 沉淀（确定性测试/Linter 优先，不写冗余文档）。
- **可选极薄 Antigravity Hook（`--hooks`）**：只防糊涂误操作（`PreInvocation` 1 行状态/接力提示、显式 `planning` 期直观文件写护栏、未进 `building` 态时的 `swarm` 建队/派工白名单护栏、简单 `TLX_SESSION_ID` 透传、`Stop` 轻量收尾审计），**明确不做** Shell AST 反绕过解析、不做无任务冷启动首轮锁、不偷读宿主私有日志。
- **可选极薄 Codex CLI Hook（`--codex-hooks`）**：写入/合并 `.codex/hooks.json`（`UserPromptSubmit` 同会话状态注入、`PreToolUse` 针对 `apply_patch` 的 `planning` 写护栏、`Stop` 收尾审计），可与 `--hooks` 分别或同时安装；CLI 在已启用 Codex Hook 的仓内按 `--session` → `TLX_SESSION_ID` → `CODEX_THREAD_ID` 解析会话（若环境映射不可用，请显式传入 `--session <id>`）。
- **可选零开销 Spec**：能写成测试/Linter 的约束优先进代码；仅对看源码推不出的外部契约或路径暗坑启用 `.trellis/spec/`，无 Spec 时 O(1) 早退。

---

## 仓库自带 vs 本机隔离

| 层级 | 文件 / 能力 | 是否进 Git | 作用 |
| :--- | :--- | :---: | :--- |
| **仓内零安装运行时** | `.trellis/bin/`（约 110 KB，零依赖） | ✅ 进 Git | 任何机器 `clone` 后只需 Node >= 20，直接运行 `node .trellis/bin/cli.js <cmd>` |
| **红线路由与可选 Spec** | `AGENTS.md`、可选 `.trellis/spec/*.md` + `.ack.json` | ✅ 进 Git | 一屏红线含 3 行工作流路由；`spec` 为零开销可选能力（无 Spec 时 O(1) 早退，有 Spec 时按路径召回并由 CI `--strict` 防腐） |
| **按人隔离的任务流** | `.trellis/tasks/<user>/`、`archive/<user>/index.md` | ✅ 进 Git | 跨设备/跨队友接力 `plan.md`；`create/use/start` 自带阶段下一步指引，按 `user` 分目录和归档索引零冲突 |
| **内置 Skill 与可选 Hook** | `.agents/skills/`（默认）、`.agents/hooks.json`（`--hooks` 可选） | ✅ 进 Git | 默认跨宿主无 Hook 侵入；Antigravity 用户可按需 `tlx init --hooks` 启用极薄防糊涂 Hook |
| **本机运行态** | `.trellis/.runtime/`（默认 gitignore） | ❌ 留本地 | 会话指针、本地 `user` 覆盖（`.trellis/.runtime/user`）与可选 Hook 去重状态 |

---

## 快速开始

### 1. 首次为仓库接入 TrellisX

```bash
# 安装全局 tlx（仅首次初始化/升级仓内运行时需要；需 Node.js >= 20）
git clone https://github.com/coding-leaf/TrellisX.git
cd TrellisX
pnpm install && pnpm run build
npm link

# 默认：跨宿主通用自包含套件（不含 .agents/hooks.json）
cd <你的业务项目>
tlx init
```

提交生成的 `AGENTS.md`、`.trellis/`（自动忽略 `.runtime/`）和 `.agents/` 后，**任何新电脑或队友拉取仓库后都不再需要安装全局 `tlx`**：

```bash
# 拉取仓库即可直接使用全部命令（零全局安装、零身份配置）
node .trellis/bin/cli.js user
node .trellis/bin/cli.js task create fix-auth --title "修复鉴权超时"
node .trellis/bin/cli.js task list
node .trellis/bin/cli.js spec check --strict
node .trellis/bin/cli.js diff-tests --base origin/main
```

### 2. 初始化档位与无痛升级

- **默认跨宿主套件**：`tlx init` —— 写入 `AGENTS.md`（含 3 行工作流路由）、`.trellis/.gitignore`、`.trellis/bin/`、`.trellis/tasks/` 与 `.agents/skills/tlx-{plan,build,verify,distill}/SKILL.md`，**默认不写入 `.agents/hooks.json`**。
- **可选极薄 Antigravity Hook**：`tlx init --hooks` —— 在默认套件基础上写入/合并 `.agents/hooks.json`（老仓 `.agent/hooks.json` 会就地合并，不重复生成）。首次拉取或更新 Hook 后，在 Antigravity 中执行一次 `/hooks` 信任并新开会话即可生效。
- **可选极薄 Codex CLI Hook**：`tlx init --codex-hooks` —— 在默认套件基础上写入/合并 `.codex/hooks.json`（与 `--minimal`、`--bin-only` 互斥，可与 `--hooks` 同时或分别安装；损坏 JSON 或结构冲突会报错并保留原文件）。首次拉取或更新后，在可信项目中执行 `/hooks` 审阅信任变更并新开 Codex 会话；若宿主未提供 `CODEX_THREAD_ID` 映射，请显式传入 `--session <id>`。
- **只升级仓内运行时**：`tlx init --bin-only` —— 仅强制刷新 `.trellis/bin/` 并清理孤儿 `.js`，绝不触碰已定制的 `AGENTS.md`、Skill 与 Hook。
- **从老版 TrellisX 完整升级**：`tlx init --force`（或首次启用 Hook 用 `tlx init --hooks --force`）—— 刷新 `.trellis/bin/`、`.trellis/.gitignore` 与内置 Skill；若仓内已存在含 `trellisx` 节点的 `.agents/hooks.json` / `.agent/hooks.json` 会一并就地刷新，**永不覆盖已有的 `AGENTS.md`**。
- **极简模式**：`tlx init --minimal` —— 仅写入 `AGENTS.md` 与 `.trellis/.gitignore`（不嵌入 `.trellis/bin/` 与 `.agents/`）。

---

## 多人协同：`user` 标识

- **零配置自动识别**：按优先级解析 `--user` → `TLX_USER` → `.trellis/.runtime/user` → `git config user.name` → `git config user.email` 前缀 → 系统用户名 → `default`。
- **本地覆写**：随时运行 `node .trellis/bin/cli.js user <name>` 写入 `.trellis/.runtime/user`（不进 Git），`--clear` 清除覆写。
- **按人隔离防冲突**：
  - 活跃任务落盘在 `.trellis/tasks/<user>/<YYYY-MM-DD>-<slug>/`，`task.json` 记录 `owner`；不同成员可同时创建同名 slug。
  - `task list` 默认只展示自己的任务；加 `--all` 查看全队，加 `--user <name>` 查看指定成员。
  - 接力队友任务直接运行 `task use <owner>/<slug>`（全仓唯一 slug 也可直接 `task use <slug>`）。
  - 归档写入 `.trellis/tasks/archive/<owner>/index.md`，多人并行归档零合并冲突。

---

## 核心命令

（仓内均可用 `node .trellis/bin/cli.js` 替代 `tlx`）

| 命令 | 作用 |
| :--- | :--- |
| `tlx init [--hooks] [--codex-hooks] [--bin-only] [--minimal] [--force]` | 默认初始化跨宿主自包含套件（无 Hook）；`--hooks` 启用极薄 AGY Hook；`--codex-hooks` 启用极薄 Codex CLI Hook；`--bin-only` 仅同步 `.trellis/bin/`；`--minimal` 仅写红线与 gitignore |
| `tlx user [<name> \| --clear]` | 查看、设置或清除本地开发者标识（写入 `.trellis/.runtime/user`） |
| `tlx task <create\|use\|start\|current\|list\|archive>` | 按 `user` 隔离的任务与 `plan.md` 接力（各阶段输出下一步指引，支持 `--user <name>`、`list --all`） |
| `tlx spec match [paths...] [--base <ref>]` | 可选路径绑定 Spec 召回（按 `covers:` 匹配；无 Spec 时 O(1) 零开销早退） |
| `tlx spec check [--base <ref>] [--strict]` | 可选 watched Spec 过期检查；`--strict` 用于 CI 确定性拦截（无 Spec 时 O(1) 通过） |
| `tlx spec ack <spec-path> [spec-path...]` | 写入归一化内容哈希到 `.trellis/spec/.ack.json`（提交前即可执行） |
| `tlx diff-tests [--base <ref>] [--strict]` | 基于 `merge-base` 对比工作区，输出既有测试改动审计报告，核对契约演进等价迁移与断言覆盖强度（`--strict` 适用于测试冻结期硬拦截） |
| `tlx hook <pre-invocation\|pre-tool-use\|stop\|codex>` | 可选极薄 Antigravity / Codex CLI Hook 入口（分别由 `.agents/hooks.json` 与 `.codex/hooks.json` 调用） |

### CI 接入示例（GitHub Actions，无需全局安装）

```yaml
- name: Check specs and audit test diffs
  run: |
    node .trellis/bin/cli.js spec check --strict
    # 默认输出既有测试改动审计报告（测试冻结期可追加 --strict 启用硬拦截）
    node .trellis/bin/cli.js diff-tests --base origin/${{ github.base_ref || 'main' }}
```
