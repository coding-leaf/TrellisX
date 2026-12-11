# TrellisX (`tlx`)

> 仓内自包含、零运行时依赖的 AI 编程工程底座：只要仓库初始化过 TrellisX，任何人或任何设备 `git clone` 后无需全局安装 `tlx`，直接用 `node .trellis/bin/cli.js` 即可体验完整命令、Skill、Hook 与任务接力；通过按人隔离的 `user` 目录与索引，实现个人多机同步与多人协作零冲突。

---

## 仓库自带 vs 本机隔离

| 层级 | 文件 / 能力 | 是否进 Git | 作用 |
| :--- | :--- | :---: | :--- |
| **仓内零安装运行时** | `.trellis/bin/`（约 140 KB，零依赖） | ✅ 进 Git | 任何机器 `clone` 后只需 Node >= 20，直接运行 `node .trellis/bin/cli.js <cmd>` |
| **团队红线与契约** | `AGENTS.md`、`.trellis/spec/*.md` + `.ack.json` | ✅ 进 Git | 一屏红线 + 按需路径召回与内容哈希防腐，CI `--strict` 兜底 |
| **按人隔离的任务流** | `.trellis/tasks/<user>/`、`archive/<user>/index.md` | ✅ 进 Git | 跨设备/跨队友接力 `plan.md`；按 `user` 分目录和归档索引，多人并行不撞冲突 |
| **内置 Skill 与 Hook** | `.agents/skills/`、`.agents/hooks.json` | ✅ 进 Git | Hook 与 Skill 统一调用 `node .trellis/bin/cli.js`，克隆仓库后开箱即用 |
| **本机运行态** | `.trellis/.runtime/`（默认 gitignore） | ❌ 留本地 | 会话指针、Hook 计数、本地 `user` 覆盖（`.trellis/.runtime/user`） |

---

## 快速开始

### 1. 首次为仓库接入 TrellisX

```bash
# 安装全局 tlx（仅首次初始化/升级仓内运行时需要；需 Node.js >= 20）
git clone https://github.com/coding-leaf/TrellisX.git
cd TrellisX
pnpm install && pnpm run build
npm link

# 在目标业务仓库一键初始化完整自包含套件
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
node .trellis/bin/cli.js diff-tests --base origin/main --strict
```

> 仅需最简团队底座（`AGENTS.md` + `.trellis/.gitignore`，不嵌入 `.trellis/bin/` 和 `.agents/`）时，可运行 `tlx init --minimal`。  
> 在 Antigravity 中首次拉取含 `.agents/hooks.json` 的仓库后，执行一次 `/hooks` 信任并新开会话即可生效。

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
| `tlx init [--minimal] [--force]` | 默认初始化完整自包含套件（含 `.trellis/bin/`、`.agents/` 与放开 `tasks/`）；`--force` 可同步升级仓内运行时 |
| `tlx user [<name> \| --clear]` | 查看、设置或清除本地开发者标识（写入 `.trellis/.runtime/user`） |
| `tlx task <create\|use\|start\|current\|list\|archive>` | 按 `user` 隔离的任务与 `plan.md` 接力（支持 `--user <name>`、`list --all`） |
| `tlx spec match [paths...] [--base <ref>]` | 按 `covers:` 召回相关 Spec（无 Spec 时 O(1) 早退） |
| `tlx spec check [--base <ref>] [--strict]` | 检查 watched Spec 是否过期；`--strict` 用于 CI 确定性拦截 |
| `tlx spec ack <spec-path> [spec-path...]` | 写入归一化内容哈希到 `.trellis/spec/.ack.json`（提交前即可执行） |
| `tlx diff-tests [--base <ref>] [--strict]` | 基于 `merge-base` 对比工作区，拦截已有测试断言削弱或整文件删除 |
| `tlx hook <pre-invocation\|pre-tool-use\|stop>` | Antigravity Hook 入口（由 `.agents/hooks.json` 自动调用） |

### CI 接入示例（GitHub Actions，无需全局安装）

```yaml
- name: Check specs and test assertions
  run: |
    node .trellis/bin/cli.js spec check --strict
    node .trellis/bin/cli.js diff-tests --base origin/${{ github.base_ref || 'main' }} --strict
```
