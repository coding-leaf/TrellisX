# TrellisX (`tlx`)

> 面向新一代强模型（与按量计费友好）的极轻 AI 编程工程底座。目标项目零脚本拷贝，运行逻辑统一收归 `tlx` CLI。

CLI 与 Task / Spec 能力完全平台无关，可在任意仓库使用；当前运行期生命周期 Hook 深度适配 **Antigravity**。

---

## 为什么是 TrellisX

- **零运行时依赖 & 0 空闲 Token 税**：`package.json` 零外部依赖，仅用 Node.js 内置模块，Hook 毫秒级冷启动；无活跃任务时 0 状态注入，有活跃任务仅注入 1–2 行，子代理 / Swarm 保持零注入豁免。
- **3 态极简闭环**：持久化任务只有 `planning → building → archived` 三态，阶段切换与长对话接力依靠 `plan.md` 底部 **Handoff 快照** + `tlx task use <slug>`，不靠上下文压缩赌运气。
- **确定性硬闸门，而非堆长提示词**：用 Hook 在工具执行前守住底线——首轮冷启动只读门、`planning` 白名单写锁、防同轮自批、子代理禁改任务状态、以及 O(1) 快路径 `Stop` 审计（标脏 Spec 与测试断言削弱）。
- **Spec 路由与标脏分离 + 四层沉淀**：Spec 用 `covers:` 做改前确定性召回，用 `watch:` + `.ack.json` 做零 Token 内容指纹防腐；复用经验严格按「确定性防线 → 模块 Spec → `AGENTS.md` → 项目 Skill」四层分流，防止规则库越写越胖。

---

## 工作流闭环与运行机制

```mermaid
flowchart LR
    U["新会话 / 归档后首轮"] --> G["冷启动只读门（第 2 轮解锁 / !go 直通）"]
    G -- "单文件轻量小改" --> Q["下轮直接修改 + 跑验收命令"]
    G -- "标准任务: tlx task create" --> P["planning: tlx-plan + spec match -> plan.md"]
    P -- "下轮确认 + tlx task start" --> B["building: 按计划实现 -> 只读 tlx-verify"]
    B -- "spec check / diff-tests" --> W["Wrap: 按需 sync-spec / distill -> archive"]
    W --> A["archived（1 行索引 + 复位冷启动门）"]
```

### 4 个内置核心 Skill（`tlx init` 直写 `.agents/skills/`）
- **`tlx-plan`**：先查代码并跑 `tlx spec match <paths...>` 召回契约；存在关键分歧时只抛 2–4 个带推荐项的决策点，禁止抢先落盘 `plan.md`。
- **`tlx-verify`**：优先在独立只读上下文核查 `git diff`、`tlx diff-tests`、Proof 命令与相邻回归，输出含 0.1% 风险自白的 `delivery.md`。
- **`tlx-sync-spec`**：手术刀式增量同步标脏 Spec；纯重构/注释/测试调整可直接 `tlx spec ack` 刷新指纹。
- **`tlx-distill`**：仅在重复踩坑或用户纠偏时触发，按四层优先级分流并“先减后增”。

### 运行期 Hook 闸门（Antigravity）
- **冷启动跨轮门**：无活跃任务且新会话/归档后首轮禁止改写非 `.trellis/` 仓内代码（第 2 轮起自动解锁；首句 `!go` 当轮直通，不影响 `planning` 锁）；同轮指纹升级不误增轮次。
- **规划写锁 & 防绕过**：`planning` 期间主会话仅放行 `<task>/**`，子代理/Swarm 仅放行 `<task>/research/**`；锁定期统一拦截文件写（含 `create`/`delete`/`patch` 及缺路径写）、高置信度写 Shell、`run_workflow` 与 `share`/`branch` 隔离工作区；禁止同轮自批 `tlx task start`，且任意阶段禁止子代理执行 `tlx task create|use|start|archive`。
- **O(1) 收尾审计（Stop Hook）**：纯问答、子代理、未改业务代码或 `planning` 阶段直接返回 `{}`；仅在实际改过非 `.trellis/` 代码后检查标脏 Spec 与测试断言削弱，同状态每会话最多提醒 1 次。

### `tlx init` 落盘结构
```text
<你的业务项目>/
├── AGENTS.md                   # 验收命令、真实暗坑与协同红线
├── .agents/
│   ├── hooks.json              # Antigravity 生命周期 Hook（老仓兼容原位合并 .agent/hooks.json）
│   └── skills/tlx-*/SKILL.md   # 4 个内置核心 Skill
└── .trellis/
    ├── .gitignore              # 忽略 .runtime/ 运行期会话与去重状态
    ├── workflow.md             # 3 态工作流说明
    ├── spec/                   # 路径绑定 Spec（covers:/watch:）与 .ack.json
    └── tasks/                  # 活跃任务与 archive/index.md（按需纳入或忽略版本控制）
```

---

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

> 初始化或升级 `.agents/hooks.json` 后，在 Antigravity 中执行 `/hooks` 重新信任并开启新会话，Hook 即刻生效。

---

## 核心命令

| 命令 | 作用 |
| :--- | :--- |
| `tlx init [--force]` | 初始化 `AGENTS.md`、`.trellis/workflow.md`、4 个内置 Skill 与 `.agents/hooks.json`（老仓原位合并 `.agent/hooks.json`） |
| `tlx task create <slug> [--title "..."]` | 创建 `planning` 任务（记录 `baseCommit`）与双层 `plan.md` |
| `tlx task use <slug>` | 在新会话绑定已有活跃任务，实现跨会话 Handoff 接力 |
| `tlx task start [slug]` | 用户确认计划后转为 `building`，解锁业务代码写入 |
| `tlx task current / list` | 查看当前会话活跃任务 / 全仓活跃任务 |
| `tlx task archive [slug]` | 原子归档任务，向 `.trellis/tasks/archive/index.md` 追加 1 行索引并复位冷启动门 |
| `tlx spec match [paths...] [--base ref]` | 按显式路径（Plan 期）或 `baseCommit` 变更（Build/Verify 期）路由关联与全局 Spec |
| `tlx spec check [--base ref]` | 基于 `watch:`（默认回退 `covers:`）与 `.ack.json` 零 Token 检测标脏 Spec 与未覆盖模块 |
| `tlx spec ack <spec-path>` | 记录 Spec 及监控文件的内容指纹到 `.trellis/spec/.ack.json`（提交前即可执行） |
| `tlx diff-tests [--base ref]` | 扫描 `git diff` 中被修改或删除的已有测试断言与整文件删除 |
| `tlx hook <pre-invocation\|pre-tool-use\|stop>` | Antigravity Hook 入口（由 `.agents/hooks.json` 自动调用） |

---

## 环境变量与运维注意

| 环境变量 | 说明 |
| :--- | :--- |
| `TLX_COLD_START_GATE` | 设为 `0` / `false` / `off` 可关闭无活跃任务的首轮冷启动只读门（默认开启） |
| `TLX_DISABLE_HOOKS` | 设为 `1` 可全局禁用所有 `tlx hook`（兼容 `TRELLIS_DISABLE_HOOKS=1`） |
| `TLX_SESSION_ID` | 显式指定任务会话 ID；在 Antigravity 中由 `PreToolUse` Hook 自动桥接 |
| `TRELLIS_AGY_BRAIN_DIR` | 自定义 Antigravity `transcript.jsonl` 所在的 brain 根目录（默认 `~/.gemini/antigravity/brain`） |

- **最小通用默认集**：内核仅内置跨语言通用约定（测试文件模式、常见忽略目录），不堆砌框架特例。
- **Hook 迁移与重载**：修改 `.agents/hooks.json`（或将老仓 `.agent/hooks.json` 迁至 `.agents/hooks.json`）后，**务必运行 `/hooks` 重新信任并新开会话**；切勿在旧会话未刷新前直接删除 `.agent/` 目录，以免旧缓存 Hook `cwd` 失效。
- **本地开发更新**：本机通过 `npm link` 链接到 `dist/cli.js` 时，修改 `src/` 后须执行 `pnpm run build` 才会更新全局 `tlx`。

---

## 路线图

- **个人 Skill 库（`~/.tlx/skills/`）**：支持 `tlx skill add / enable / disable / rm / export`，实现跨项目复用与 0 残留拔插。
- **平台物理隔离（`platform:`）**：通用 Skill 投影到 `.agents/skills/`，平台专属 Skill 仅投影到对应私有目录，零串味。
- **多平台与升级**：补齐 CodeBuddy / Claude / Codex 轻量 Hook、`tlx upgrade-core`（仅刷新内置 Skill，不动 `AGENTS.md`）与项目级配置覆盖。
