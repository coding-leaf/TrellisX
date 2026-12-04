# TrellisX (`tlx`) — MVP-0

面向新一代强模型（与按量计费友好）的极轻 AI 编程工程底座。目标项目零脚本拷贝，运行逻辑统一收归 `tlx` CLI。

## 快速开始

```bash
# 1. 构建并链接全局 tlx（需 Node.js >= 20；无 pnpm 可改用 npm）
git clone https://github.com/coding-leaf/TrellisX.git
cd TrellisX
pnpm install && pnpm run build
npm link

# 2. 进入业务项目初始化
cd <你的业务项目>
tlx init
```

## 核心命令

| 命令 | 作用 |
| :--- | :--- |
| `tlx init [--force]` | 初始化 `AGENTS.md`、`.trellis/workflow.md`、4 个内置 Skill（直写 `.agents/skills/`）与 `.agents/hooks.json`（老仓兼容原位合并 `.agent/hooks.json`） |
| `tlx task create <slug>` | 创建 `planning` 任务（记录 `baseCommit`）与双层 `plan.md` |
| `tlx task use <slug>` | 在新会话绑定已有活跃任务，实现跨会话 Handoff 接力 |
| `tlx task start [slug]` | 用户确认计划后转为 `building`，解锁业务代码写入 |
| `tlx task current / list` | 查看当前会话活跃任务 / 全仓活跃任务 |
| `tlx task archive [slug]` | 原子归档任务并向 `.trellis/tasks/archive/index.md` 追加 1 行索引 |
| `tlx spec match [paths...]` | 按显式路径（Plan 期）或 `baseCommit` 变更（Build/Verify 期）路由关联与全局 Spec |
| `tlx spec check` | 基于 `watch:`（默认回退 `covers:`）与 `.ack.json` 零 Token 检测标脏 Spec 与未覆盖模块 |
| `tlx spec ack <spec>` | 记录该 Spec 及监控文件的内容指纹到 `.trellis/spec/.ack.json`（提交前即可执行） |
| `tlx diff-tests [--base ref]` | 扫描 `git diff` 中被修改或删除的已有测试断言与整文件删除 |
| `tlx hook <pre-invocation\|pre-tool-use\|stop>` | Antigravity Hook 引擎：无单冷启动门、有单极简注入、`planning` 写锁、防同轮自批与收尾检查 |

## 边界与迁移注意

- **冷启动跨轮门**：无活跃任务时 0 注入；新会话或任务归档后的首轮为只读对齐窗口（禁止改写非 `.trellis/` 仓库代码，第 2 轮起自动解锁；首句 `!go` 当轮直通，`TLX_COLD_START_GATE=0` 可关闭）。
- **最小通用默认集**：内核仅内置跨语言通用约定（测试文件模式、常见忽略目录），不堆砌框架特例。
- **迁移旧版 Hook**：修改 `.agents/hooks.json`（或老仓 `.agent/hooks.json` 迁至 `.agents/hooks.json`）后，**务必运行 `/hooks` 重新信任并按需新开会话**；切勿在旧会话未刷新前直接删除 `.agent/` 目录，以免旧缓存 Hook `cwd` 失效。

## MVP-1 路线图

- **个人 Skill 库（`~/.tlx/skills/`）**：支持 `tlx skill add / enable / disable / rm / export`，实现跨项目复用与 0 残留拔插。
- **平台物理隔离（`platform:`）**：通用 Skill 投影到 `.agents/skills/`，平台专属 Skill 仅投影到对应私有目录，零串味。
- **多平台与升级**：补齐 CodeBuddy / Claude / Codex 轻量 Hook、`tlx upgrade-core`（仅刷新内置 Skill，不动 `AGENTS.md`）与项目级配置覆盖。
