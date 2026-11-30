# TrellisX (`tlx`) — MVP-0

面向新一代强模型（与按量计费模型友好）的极轻 AI 编程工程底座。目标项目零脚本拷贝，运行逻辑统一收归 `tlx` CLI。

## 快速开始

```powershell
# 1. 在本仓库构建并链接全局 tlx 命令
cd d:\code\Workspace\TrellisX
pnpm install
pnpm run build
npm link

# 2. 进入任意业务项目初始化
cd <你的业务项目>
tlx init
```

## 核心命令（MVP-0）

| 命令 | 作用 |
| :--- | :--- |
| `tlx init [--force]` | 初始化 1 屏 `AGENTS.md`、极简 `.trellis/workflow.md`、4 个内置 Skill、AGY Hook 并投影到 `.agents/skills/` & `.agent/skills/` |
| `tlx task create <slug>` | 创建 `planning` 状态任务与双层视觉 `plan.md` |
| `tlx task start [slug]` | 用户批准后将状态翻转为 `building`，解锁业务代码写入 |
| `tlx task current / list` | 查看当前会话活跃任务 / 全部活跃任务 |
| `tlx task archive [slug]` | 归档任务并向 `.trellis/tasks/archive/index.md` 追加 1 行索引 |
| `tlx spec match [paths...]` | Plan 期显式传路径、Build/Verify 期无参自动读 `git diff` 反向路由 Spec，并附全局横切 Spec 列表 |
| `tlx spec check` | 基于各 Spec 上次提交与 git 追踪的 `.trellis/spec/.ack.json`（兼容 rebase/squash）做零 Token 标脏 + 未覆盖区域提示 |
| `tlx spec ack <spec>` | 确认某 Spec 无需改动并记录当前 `HEAD` 到 `.trellis/spec/.ack.json` |
| `tlx diff-tests [--base ref]` | 确定性扫描 `git diff` 中被修改或删除的已有测试断言 |
| `tlx skill sync` | 将 `.trellis/skills/*` 安全投影到 `.agents/skills/` 与 `.agent/skills/`（仅清理带 `.tlx-managed` 标记的旧投影） |
| `tlx hook <pre-invocation\|pre-tool-use>` | Antigravity Hook 引擎：无任务 0 注入、有任务 1~2 行状态、planning 白名单写保护、防同轮自批、子代理/Swarm 免误伤 |

## 防腐蚀铁律与迁移注意

- **内核零技术栈硬编码**：`tlx` 内核只依赖 Git 与文件系统的客观事实（例如未覆盖区域直接按父目录去重），绝不为特定语言/框架打目录启发式补丁；项目特有约定留在项目自身的 `Spec` / `Skill` / `AGENTS.md` 中。
- **从旧版 Trellis 迁移 Hook**：切换 `.agent/hooks.json` 或删除旧 Hook 脚本后，**务必新开一个 Agent 会话**，避免当前活跃会话继续调用已缓存的旧 Hook。

## MVP-1 路线图（实跑验证手感后再动，防遗忘备忘）

1. **个人 Skill 库（`~/.tlx/skills/`）与自由插拔**：
   - 本机默认目录 `~/.tlx/skills/` 存放你跨项目复用的个人 Skill（如 `tlx-audit` 全仓分桶体检、各种技术栈排坑 Skill），未来只需 `git init` 即可跨电脑同步；
   - `tlx skill add / enable / disable / rm / export`：项目 A 总结出的好 Skill 一键 `export` 存进个人库，项目 B 一键 `add` 插上，老拐杖随时 `disable` 拔掉（0 Token 残留）。
2. **平台物理隔离路由（`platform:` 字段 + `--platform` 预制包）**：
   - 无 `platform:` 的通用 Skill 只投影到 `.agents/skills/`（全平台共享）；
   - 带 `platform: agy` / `platform: codebuddy` 的平台预制 Skill（如 AGY Swarm 授权）只投影到对应私有目录（`.agent/skills/`、`.codebuddy/skills/`），零串味、零额外 Token 税。
3. **跨环境与多平台完善**：
   - 补齐 CodeBuddy / Claude / Codex 轻量 Hook 适配；
   - `tlx upgrade-core`（只刷新内置 Skill，绝不覆盖用户定制的 `AGENTS.md`）+ 未装 `tlx` 环境的降级提示。
