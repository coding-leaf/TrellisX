export const AGY_PRE_TOOL_USE_MATCHER = ".*(edit|write|replace|command|bash|swarm|subagent).*";

export const TEMPLATE_AGENTS_MD = `# <项目名称>

> 一句话说明项目定位与核心技术栈。

## 验收命令（改完代码必跑）

- 构建：\`<例如 pnpm build / mvn compile>\`
- 测试：\`<例如 pnpm test>\`
- 检查：\`<例如 pnpm lint>\`
- Spec 与测试审计：\`tlx spec check && tlx diff-tests\`

## 本项目真实暗坑（看代码推不出来的硬规则）

- \`<示例：src/gen/ 为自动生成代码，严禁手改>\`
- \`<示例：所有共享类型只允许定义在 src/types/index.ts>\`

## 协同约定

- 改动代码或派发子代理/Swarm 前，先运行 \`tlx spec match <拟改动路径...>\` 获取关联 Spec，并将命中的最小路径直接提供给执行者。
- 贴合周边代码的风格、命名与注释密度，不顺手重构无关文件。
- 未经明确确认，不执行 \`git push\`、发版或修改线上资源。
- 涉及多文件修改、复杂排错或有方案取舍的任务，遵循 \`.trellis/workflow.md\`。
`;

export const TEMPLATE_WORKFLOW_MD = `# TrellisX Workflow

> 核心纪律：**先对齐再动代码 · 证据先于宣称 · 阶段切换靠 Handoff 不靠压缩 · 规则只写一次。**

## 任务分级

- **轻量改动**（单文件、意图明确、无取舍）：直接修改 → 跑 \`AGENTS.md\` 验收命令 → 简短汇报，无需建任务。
- **标准任务**（跨模块、复杂 Bug、有方案取舍、或用户要求）：运行 \`tlx task create <slug>\` 创建 \`.trellis/tasks/<date>-<slug>/\`（初始持久化状态 \`planning\`），进入下方闭环。

## 持久化状态机（仅 3 态）

\`\`\`text
planning ──(用户下轮明确确认 + tlx task start)──▶ building (含只读 Verify 环节) ──(验收通过 + 提交)──▶ archived
\`\`\`

### 1. Plan（\`status: planning\`，只读对齐）
- 调用 \`tlx-plan\`：查代码并通过 \`tlx spec match <paths...>\` 检索相关 Spec，产出 \`plan.md\`。
- 复杂排错或深层调用链分析可按需落盘同目录 \`research/*.md\`，\`plan.md\` 中只保留 1 行结论与链接。
- **硬闸门**：用户未在**下一轮消息**明确确认 \`plan.md\` 并执行 \`tlx task start <slug>\` 翻转为 \`building\` 前，Hook 拦截业务代码写入（仅白名单放行 \`.trellis/tasks/<active-task>/**\`）。

### 2. Build & Verify（\`status: building\`，实现与独立验收循环）
- 按 \`plan.md\` 实施；若实现偏离原计划，同步更新 \`plan.md\`。
- **修 Bug 规范**：先写复现失败测试并确认复现，再修业务代码；**不要削弱或删除已有测试断言来凑绿灯**（验收期由 \`tlx diff-tests\` 确定性审计）。
- 阶段切换或对话变长时，更新 \`plan.md\` 底部 **Handoff 快照**，开新会话后运行 \`tlx task use <slug>\` 绑定接力，避免中途压缩失真。
- 实现完成后调用 \`tlx-verify\`（优先独立只读子代理/全新上下文，**只读不改代码**）产出 \`delivery.md\`。
- **回流与熔断**：若 \`delivery.md\` 存在 **Blocker**，回到实现修复后重验；**连续 2~3 轮未通过或出现设计分歧时，立即停止并上报人类决策**。

### 3. Wrap（知识保鲜 + 归档）
- 按需触发知识保鲜：
  - \`tlx spec check\` 发现标脏 Spec → 调用 \`tlx-sync-spec\`（支持提交前直接 \`tlx spec ack\`，连同业务代码一笔提交）；
  - 同类错误出现第二次或沉淀出复用套路 → 调用 \`tlx-distill\`。
- 用户确认交付单并提交业务代码后，执行 \`tlx task archive <slug>\`（自动向 \`.trellis/tasks/archive/index.md\` 追加 1 行检索索引，不写长日记）。

## 运行期状态注入与隔离
- **无活跃任务（冷启动跨轮门）**：0 注入；新会话首轮或任务归档后的首轮为只读对齐窗口（禁止改写非 \`.trellis/\` 仓库代码，子代理与高置信度终端写命令同步受限；有进行中任务时自动提示 \`tlx task use <slug>\` 自解锁），第 2 轮起自动解锁自由修改。首句前缀 \`!go\` 可当轮直通，环境变量 \`TLX_COLD_START_GATE=0\` 可关闭。
- **存在活跃任务（仅主会话）**：已绑定会话按 \`sessionId\` 注入 **1~2 行极简状态行**；未绑定新会话每会话仅轻提示 1 行活跃任务清单（不加锁），按需 \`tlx task use <slug>\` 接力；子代理/Swarm 免受主会话状态注入干扰（但父会话处于 \`planning\` 或冷启动锁定期时继承写锁）。
- **收尾兜底（\`Stop\` Hook，O(1) 快路径）**：仅当本会话（或其派发的子代理/Swarm）实际修改过非 \`.trellis/\` 仓库代码、非 \`planning\` 阶段且正常空闲结束时，检查标脏 Spec 与已有测试断言削弱；按 \`(sessionId, fingerprint)\` 去重每状态最多提醒 1 次，纯问答/只读审计 0 成本直接放行。
`;

export function renderPlanTemplate(title: string): string {
  return `# Plan: ${title}

<!-- tlx:template-placeholder -->

## 给人看（确认后再动工）

### 1. 改动链路图（涉及多模块联动或状态流转时画，保持精简可读；单点局部改动可省）

\`\`\`mermaid
flowchart LR
    A["触发入口"] --> B["核心处理 (修改)"]
    B --> C["输出结果"]
\`\`\`

### 2. 决策与变化表（功能任务写用户/业务感知变化；架构/性能任务写现存瓶颈 → 收益与代价。锁名、参数、函数名与文件路径统一放下半部“给 AI 看”）

| 场景 / 瓶颈 | 改动前 | 改动后（收益与代价） |
| :--- | :--- | :--- |
| <核心场景或瓶颈> | <旧行为或现存隐患> | <新行为、预期收益与代价> |
| <关键边界> | <旧行为> | <新行为> |

### 3. 不动区与能力边界、风险与取舍
- **不动区与能力边界**：<明确不会触碰的模块/既有行为、不可逆边界，以及刻意不管的范围>
- **取舍/风险**：<潜在破坏点、被否决的备选方案及原因；无则写“无”>

### 4. 验收证据（Proof）
- **命令验证**：\`<精确命令及预期结果>\`
- **视觉/交互验证**：\`<涉及 UI 时注明需对比的截图或页面流程；纯后端写“无”>\`

---

## 给 AI 看（执行、关联与接力）

### 改动清单与顺序
1. \`<path/to/fileA>\` — <改动目的>

### 关联 Spec / Skill / Research
- Spec（\`tlx spec match <paths...>\` 命中 + 必要的全局横切 Spec）：\`<路径>\`
- Skill：\`<路径或“无”>\`
- 调研记录（按需）：\`<research/xxx.md 或“无”>\`

### Handoff 快照（阶段切换/开新会话前更新，保持精炼）
- **当前环节**：\`planning\`
- **已确认决策**：<核心结论>
- **关键文件**：<精确路径>
- **下一步**：<新会话启动后的第一件事（如 \`tlx task use <slug>\`）>
`;
}

export function renderDeliveryTemplate(title: string): string {
  return `# Delivery: ${title}

## 0. 测试断言变更审计（由 \`tlx diff-tests\` 扫描 + 人工核查）
- **已有测试被修改/删除**：\`<无 / 逐条列出被改或被删的测试文件与断言变化原因>\`
- **新增测试覆盖**：\`<新增的测试文件或用例摘要>\`

## 1. 实际改动与偏离说明
<!-- 涉及多模块链路时附精简 Mermaid 图并粗体标出偏离项；局部改动可省略图示 -->
- **偏离原计划**：\`<无 / 说明偏离原因，并确认已同步更新 plan.md>\`

## 2. 行为验货结果

| 场景 | 预期结果 | 实测证据 |
| :--- | :--- | :--- |
| <场景> | <来自 plan.md> | ✅ \`<命令输出摘要 / 截图路径>\` |

- **相邻流程防回归抽查**：<核查了哪 1~2 个最近邻流程，结论如何>
- **UI 截图对比**（如适用）：\`<截图路径与视觉核查结论>\`

## 3. 独立核查分级
- **Blocker（破坏行为 / 安全与数据风险 / 违背计划 / 擅自削弱测试 / 计划约定的验证或 UI 截图未执行）**：\`<无，或列出文件与根因>\`
- **Nit（风格或小优化，精简折叠，跳过 CI 已查项与生成目录）**：\`<简洁列出或写“无”>\`

## 4. 0.1% 风险自白（必填，仅填客观无法测的残余风险，禁止写“一切完美”，禁止把跳过的必做验证或 UI 截图移入此处）
- **没测到的边界**：<例如：未测弱网超时 / 未连真实第三方回调>
- **隐含假设**：<例如：假设上游字段非空>
- **最建议你瞄一眼的地方**：\`<1~2 个最值得人类扫一眼的文件或逻辑点>\`
`;
}

export const CORE_SKILLS: Record<string, string> = {
  "tlx-plan": `---
name: tlx-plan
description: 启动标准任务、拆解需求、或在修改多文件代码前对齐方案时使用。
---

# 任务规划与行为对齐

1. **先查证据再问人**：先查代码、测试，并传参运行 \`tlx spec match <拟改动路径...>\` 检索关联与全局横切 Spec；代码能回答的事实不反问用户。复杂排查落盘同目录 \`research/*.md\`。
2. **有分歧先对齐，禁抢先落盘**：若存在产品意图、边界范围或方案取舍未决，**本轮禁止填完 \`plan.md\`**——集中列出当前 2~4 个核心决策点（附基于源码的推荐选项与代价；若含多个可独立验收功能块一并建议拆单），直接停下等用户拍板。
3. **意图清晰再落盘 \`plan.md\`**：仅当关键分歧已清零（或原始意图本身无歧义）时，按 \`plan.md\` 模板填写上下两层（填写后删除占位标记），并自检：会破坏什么？哪步风险最高？是否过度设计？
4. **停在闸门**：展示 \`plan.md\` 上半部并结束本轮等待确认；收到下一轮明确批准后，再执行 \`tlx task start <slug>\` 解锁编码。
`,

  "tlx-verify": `---
name: tlx-verify
description: 实现完成后进行独立只读质量验收、输出交付单与风险排查时使用。
---

# 独立只读验收（严禁修改代码）

> 优先在全新上下文/只读子代理中执行，摆脱作者视角。**只核查与汇报，严禁修改业务或测试文件。**

1. **范围与测试审计**：核对 \`plan.md\` 与 \`git diff\`，运行 \`tlx diff-tests\` 检查已有测试断言是否被削弱或删除，核查有无越界修改无关文件。
2. **自动路由并核对 Spec**：无参运行 \`tlx spec match\`（叠加相关项目 Skill 指引），按需核对命中的与全局横切 \`.trellis/spec/\` 契约。
3. **实跑一手证据 + 相邻回归**：
   - 运行 \`plan.md\` 的 Proof 命令与 \`AGENTS.md\` 验收命令，贴真实输出；
   - 抽查 **1~2 个最近相邻流程**，防改 A 坏 B；
   - 涉及 UI/图表时，必须渲染并直接查看截图核对布局与截断。
4. **输出 \`delivery.md\`**：按模板完整填写（特别是测试断言审计与 0.1% 风险自白），并附上 \`tlx spec check\` 标脏摘要。
5. **熔断**：若发现 Blocker，交回 Build 修复后重验；同一问题连续 2~3 轮未解决时立即上报人类介入。
`,

  "tlx-distill": `---
name: tlx-distill
description: 同类错误出现第二次、用户明确纠正模型、或沉淀出可复用模块套路时使用。
---

# 经验总结与三向分流（防规则膨胀）

仅针对**重复踩坑（Two-strike）**、**用户明确纠正**或**高频易错的外部 SDK / 内部流程**触发；一次性普通改动无需总结。

## 强制三向分流（按优先级）

1. **确定性防线（最高优先，0 上下文成本）**：能落成 Linter、单元测试、严格脚本参数或 Hook 拦截的，直接落地为代码，不写文档。
2. **项目稳定事实（Spec）**：属于对外契约、数据结构、模块边界变化的，转交 \`tlx-sync-spec\`。
3. **项目级可拔插 Skill（\`.trellis/skills/<name>/\`）**：属于操作套路、本地暗坑或跨 Spec 导航的，优先增量更新已有同类 Skill，无归属时新建并运行 \`tlx skill sync\` 投影。

## 精简红线
- \`SKILL.md\` 保持短小精悍，长细节拆入同目录 \`references/\` 按需加载；严禁抄写目录树与完整函数签名。
- **先减后增**：每次更新必须顺手清理该 Skill 中已过时或新模型已不再犯的旧条目。
`,

  "tlx-sync-spec": `---
name: tlx-sync-spec
description: 当 tlx spec check 提示 Spec 标脏、存在未覆盖新模块，或用户要求同步清理过时 Spec 时使用。
---

# Spec 手术刀增量同步

1. **获取标脏清单**：运行 \`tlx spec check\` 获取疑似过期 Spec 及变更文件清单（同时留意“未关联 Spec 的新模块”提示）。
2. **过滤无效变动**：若改动仅为内部重构、注释、typo 或测试调整，**不改 Spec**，执行 \`tlx spec ack <spec>\` 更新内容指纹即可（可连同业务代码一笔提交）。
3. **先删后补与防膨胀**：
   - 仅针对模块职责、对外契约、数据结构、命令或暗坑变化做最小增量修改——先删矛盾旧句，再补新事实，禁止复制源码或套用冗长模板；若 \`plan.md\` 存在影响后续开发的关键取舍，顺手提议将 2~3 行结论记入对应 Spec 的 \`## 关键决策\`。
   - **单域小档红线**：新增或扩充契约时按业务域独立成篇，严禁把跨模块场景持续追加到同一份巨石 \`quality-guidelines.md\` 中。
   - **路由与标脏分离**：核对 \`covers:\`（改前路由）与可选 \`watch:\`（改后标脏）——消费面广的规范配 \`watch: [...]\` 仅锚定核心定义者/配置文件（或 \`watch: []\` 仅路由不标脏），避免把静态资源、普通单测或全目录 \`src/**\` 纳入标脏引发告警疲劳。
4. **确认落盘**：只展示具体 diff，用户确认后写入并按需更新 ack 记录。
`,
};

export const TEMPLATE_SPEC_README = `# Spec 参考字典

本目录存放项目稳定事实、对外契约与模块边界（只记“是什么”，不写流程说教）。

- **路由锚点（\`covers:\`）**：在 Spec 顶部添加 YAML frontmatter \`covers:\`，供 \`tlx spec match\` 改前路由与 \`unmappedAreas\` 覆盖检查。
- **标脏锚点（可选 \`watch:\`）**：供 \`tlx spec check\` / \`tlx spec ack\` 追踪内容哈希；省略时默认沿用 \`covers:\`；当规范面向大量消费方（如全栈守则）时，可配 \`watch: [...]\` 仅锚定核心定义者/配置文件，或配 \`watch: []\` 声明仅路由不标脏，避免 \`src/**\` 告警疲劳。
- **全局横切 Spec**：如 \`logging.md\`、\`error-handling.md\` 可省略 \`covers:\`，不会触发误报标脏，并会在 \`tlx spec match\` 末尾自动列出供按需自取。
`;

export const TEMPLATE_TRELLIS_GITIGNORE = `.runtime/
`;

export const TEMPLATE_AGY_HOOKS_JSON =
  JSON.stringify(
    {
      trellisx: {
        PreInvocation: [
          {
            type: "command",
            command: "tlx hook pre-invocation",
            timeout: 10,
          },
        ],
        PreToolUse: [
          {
            matcher: AGY_PRE_TOOL_USE_MATCHER,
            hooks: [
              {
                type: "command",
                command: "tlx hook pre-tool-use",
                timeout: 10,
              },
            ],
          },
        ],
        Stop: [
          {
            type: "command",
            command: "tlx hook stop",
            timeout: 10,
          },
        ],
      },
    },
    null,
    2,
  ) + "\n";
