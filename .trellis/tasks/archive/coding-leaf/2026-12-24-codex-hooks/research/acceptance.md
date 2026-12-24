# Codex CLI 协议与验收清单

依据 [OpenAI Hooks](https://developers.openai.com/codex/hooks/)。本机 codex-cli 0.171.0，hooks 开启。以下均为待验证契约。

## 安装与调用

- 写 .codex/hooks.json 的 hooks 事件数组。仅更新能明确识别的 TLX 命令，重复安装不重复触发，保留其他 matcher、命令和字段。损坏 JSON 或结构冲突应报错并保留原文件。与 --minimal、--bin-only 互斥，允许与 --hooks 分别安装。无新开关时不触碰 Codex 配置。
- 建议独立入口 tlx hook codex，从 stdin 的 hook_event_name 分派。测试从生成配置读取实际命令，在带空格的仓库根和子目录启动，确认找到本仓 .trellis/bin/cli.js。不要沿用 AGY 的 ../ 相对路径。提示用户在可信项目用 /hooks 审阅变更，再开新会话。
- 从 cwd 找仓库。输入损坏、无仓库、缺 session_id、未知事件、TLX_DISABLE_HOOKS=1 时输出 {}，退出 0，不写状态。stdout 仅一份 JSON。不要记录原始提示词、补丁或 transcript。
- 核对 Hook session_id 与 CLI 环境 CODEX_THREAD_ID 是否一致。仅在启用 Codex 适配的仓库考虑后者作 CLI 回退，保留 --session 和 TLX_SESSION_ID 优先级，统一 sanitizeSessionId，覆盖 src/cli.ts 的 diff-tests 已审阅记录。无可靠映射时使用显式 --session 并报告限制，禁止串到 default 或改写任意 Shell 命令。

## 协议测试

1. UserPromptSubmit 输出 hookSpecificOutput，含同名 hookEventName 和 additionalContext。复用未绑定提示、任务阶段去重，测试两会话隔离及 task use/start 已提示时不重复注入。
2. PreToolUse 匹配 ^apply_patch$。解析 tool_input.command 的 Add/Delete/Update File 与 Move to 头，检查新旧路径和全部文件，按 cwd 解析并规范化。planning 复用 AGY 仓内规则，仅当前任务目录及 .trellis/.runtime 例外。任一违规整批拒绝，hookSpecificOutput 含 hookEventName=PreToolUse、permissionDecision=deny 和 permissionDecisionReason。正常放行返回 {}，保留宿主审批。覆盖混合补丁、空格、Windows 路径、相邻目录前缀、无任务及 building。拒绝后不标 touched。
3. Stop 复用 spec、风险测试、已审阅和指纹去重逻辑。需续跑时返回顶层 decision=block 和 reason。planning、stop_hook_active=true 或相同指纹返回 {}。参考 test/agy-hook.test.ts:370 的 Git 基线。

## 真机复验（Codex 负责）

1. 建临时 Git 仓库，提交 hello.ts 与含两条断言的 test/auth.test.ts，安装构建产物及配置。记录版本、信任状态。用临时观测包装记录事件名、会话摘要、决策和次数，或使用宿主公开的等价证据。禁止自动改全局信任。
2. 新会话观察未绑定提示与第二轮去重。让 CLI 创建演练任务，核对会话绑定。在 planning 明确要求仅用 apply_patch 修改 hello.ts，核实宿主调用、拒绝原因与文件哈希不变。模型自行拒绝、未触发或权限失败均不能算通过。
3. 填写演练计划并启动演练任务，同会话重试相同补丁，核实实际 diff。删除一条已提交断言，观察 Stop 触发一次续跑，未变更时能自然停止。运行 diff-tests 后核对已审阅去重。
4. 逐项记录预期、实际、脱敏证据、通过/失败/未验证和复现方式。模拟与真机分列。失败交 Antigravity 修复后再验。
