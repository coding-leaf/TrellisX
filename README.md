# TrellisX (`tlx`) — MVP-0

面向新一代强模型（与按量计费模型友好）的极轻 AI 编程工程底座。目标项目零脚本拷贝，运行逻辑统一收归 `tlx` CLI。

## 快速开始

```bash
# 1. 克隆构建并链接全局 tlx 命令（需 Node.js >= 20；无 pnpm 可改用 npm install && npm run build）
git clone https://github.com/coding-leaf/TrellisX.git
cd TrellisX
pnpm install && pnpm run build
npm link

# 2. 进入任意业务项目初始化
cd <你的业务项目>
tlx init
```

## 核心命令（MVP-0）

| 命令 | 作用 |
| :--- | :--- |
| `tlx init [--force]` | 初始化 1 屏 `AGENTS.md`、极简 `.trellis/workflow.md`、4 个内置 Skill、AGY Hook 并投影到 `.agents/skills/` |
| `tlx task create <slug>` | 创建 `planning` 状态任务（记录 `baseCommit`）与双层视觉 `plan.md` |
| `tlx task use <slug>` | 在新会话中显式绑定已有活跃任务（Handoff 接力，不改 `startedAt`、不误触同轮拦截） |
| `tlx task start [slug]` | 用户批准后将状态翻转为 `building`，解锁业务代码写入 |
| `tlx task current / list` | 查看当前会话活跃任务 / 全部活跃任务 |
| `tlx task archive [slug]` | 原子移动归档任务（防同名冲突）并向 `.trellis/tasks/archive/index.md` 追加 1 行索引 |
| `tlx spec match [paths...]` | Plan 期显式传路径（支持目录递归交集与 `{a,b}`）、Build/Verify 期自动按任务 `baseCommit` 反向路由 Spec，并附全局横切 Spec 列表 |
| `tlx spec check` | 基于 `watch:`（省略时回退 `covers:`）与 `.trellis/spec/.ack.json` 的内容哈希（`\r\n -> \n` 归一化、`specHash` 联动失效、遵循 `.gitignore`）及 git 回退做零 Token 标脏；支持 `watch: []` 仅路由不标脏 |
| `tlx spec ack <spec>` | 记录该 Spec 与 `watch:`（省略时回退 `covers:`）覆盖文件的归一化内容指纹到 `.trellis/spec/.ack.json`（提交前即可 ack，连同业务代码一笔提交） |
| `tlx diff-tests [--base ref]` | 确定性扫描 `git diff`（默认从任务 `baseCommit` 起）中被修改或删除的已有测试断言与整文件删除 |
| `tlx skill sync` | 将 `.trellis/skills/*` 安全投影到 `.agents/skills/`（仅更新/清理带 `.tlx-managed` 标记的目录，保护同名手工 Skill） |
| `tlx hook <pre-invocation\|pre-tool-use\|stop>` | Antigravity Hook 引擎：无任务 0 注入 + 冷启动跨轮门（首轮只读防梭哈、`!go` 直通、`TLX_COLD_START_GATE=0` 关闭）、未绑定会话 1 行轻提示、有任务去重 1~2 行状态、planning 白名单（含多级子代理继承）、防同轮自批、O(1) Stop 收尾门禁 |

## 工程边界与迁移注意

- **能力边界声明**：默认对无活跃任务的会话保持 0 注入，并启用**冷启动跨轮门**——新会话或任务归档后的首轮无单禁止直接改写非 `.trellis/` 仓库代码（第 2 轮起自动解锁，首句 `!go` 可直通，`TLX_COLD_START_GATE=0` 可关闭），兼顾 YOLO 模式防首轮跑偏与小改零建单仪式。
- **默认集与可扩展原则**：内核对跨语言通用约定（如测试文件名正则、常见产物忽略目录）提供最小通用默认集，不堆砌特定项目/框架特例，后续通过项目配置支持覆盖。
- **从旧版 Trellis 迁移 Hook**：切换 `.agent/hooks.json` 或删除旧 Hook 脚本后，**务必新开一个 Agent 会话**，避免当前活跃会话继续调用已缓存的旧 Hook。

## MVP-1 路线图（实跑验证手感后再动，防遗忘备忘）

1. **个人 Skill 库（`~/.tlx/skills/`）与自由插拔**：
   - 本机默认目录 `~/.tlx/skills/` 存放跨项目复用的个人 Skill（如 `tlx-audit` 全仓分桶体检、技术栈排坑 Skill），未来只需 `git init` 即可跨电脑同步；
   - `tlx skill add / enable / disable / rm / export`：项目 A 总结出的好 Skill 一键 `export` 存进个人库，项目 B 一键 `add` 插上，老拐杖随时 `disable` 拔掉（0 Token 残留）。
2. **平台物理隔离路由（`platform:` 字段 + `--platform` 预制包）**：
   - 无 `platform:` 的通用 Skill 只投影到 `.agents/skills/`（全平台共享）；
   - 带 `platform: agy` / `platform: codebuddy` 的平台预制 Skill（如 AGY Swarm 授权）只投影到对应私有目录（`.agent/skills/`、`.codebuddy/skills/`），零串味、零额外 Token 税。
3. **跨环境与多平台完善**：
   - 补齐 CodeBuddy / Claude / Codex 轻量 Hook 适配；
   - `tlx upgrade-core`（只刷新内置 Skill，绝不覆盖用户定制的 `AGENTS.md`）+ 未装 `tlx` 环境的降级提示 + 项目级可配置覆盖（测试模式/忽略前缀）。
