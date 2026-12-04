import { AGY_PRE_TOOL_USE_MATCHER } from "../hooks/agy-guard.js";

export { AGY_PRE_TOOL_USE_MATCHER };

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
- **标准任务**（跨模块、复杂 Bug、有方案取舍、或用户要求）：运行 \`tlx task create <slug>\` 创建 \`.trellis/tasks/<date>-<slug>/\`（初始状态 \`planning\`），进入下方闭环。

## 持久化状态机（仅 3 态）

\`\`\`text
planning ──(用户下轮确认 + tlx task start)──▶ building (含只读 Verify) ──(验收通过 + 提交)──▶ archived
\`\`\`

### 1. Plan（\`status: planning\`，只读对齐）
- 调用 \`tlx-plan\`：查代码并运行 \`tlx spec match <paths...>\` 检索关联 Spec，产出 \`plan.md\`；复杂排查按需落盘同目录 \`research/*.md\`。
- **硬闸门**：用户未在**下一轮消息**明确确认 \`plan.md\` 并执行 \`tlx task start <slug>\` 前，Hook 拦截业务代码写入（仅放行 \`.trellis/tasks/<active-task>/**\`）。

### 2. Build & Verify（\`status: building\`，实现与独立验收）
- 按 \`plan.md\` 实施；偏离原计划时同步更新 \`plan.md\`。
- **修 Bug 规范**：先写复现失败测试并确认复现，再修代码；**禁止削弱或删除已有测试断言凑绿灯**（由 \`tlx diff-tests\` 审计）。
- 阶段切换或对话变长时，更新 \`plan.md\` 底部 **Handoff 快照**，新会话用 \`tlx task use <slug>\` 接力。
- 编码完成后、进入验收前，先运行 \`tlx spec check\`：若存在标脏 Spec，直接按 \`tlx-sync-spec\` 随代码增量同步（纯重构/注释/测试调整执行 \`tlx spec ack\`），避免只读验收阶段再返工。
- 随后调用 \`tlx-verify\`（优先独立只读子代理，**只读不改代码**）核验实现与 Spec 一致性并产出 \`delivery.md\`；存在 **Blocker** 时回流修复重验，**连续 2~3 轮未过或出现设计分歧立即上报人类**。

### 3. Wrap（沉淀与归档）
- 同类错误出现第二次或沉淀出复用套路 → \`tlx-distill\`；
- 用户确认交付单并提交代码后，运行 \`tlx task archive <slug>\`（自动追加 1 行归档索引，不写长日记）。

## 运行期闸门与提醒
- **无活跃任务（冷启动门）**：0 状态注入；新会话或任务归档后的首轮为只读对齐窗口（禁止改写非 \`.trellis/\` 仓库代码，第 2 轮起自动解锁；首句 \`!go\` 当轮直通，\`TLX_COLD_START_GATE=0\` 可关闭）。
- **存在活跃任务**：已绑定主会话仅注入 1~2 行状态；未绑定新会话每会话轻提示 1 行活跃任务清单（按需 \`tlx task use <slug>\` 接力）；子代理/Swarm 免受状态注入干扰，但继承父会话写锁。
- **收尾提醒（Stop Hook）**：仅当本会话实际改过非 \`.trellis/\` 代码且非 \`planning\` 正常结束时，检查标脏 Spec 与已有测试断言削弱，同状态最多提醒 1 次。
`;

export function renderPlanTemplate(title: string): string {
  return `# Plan: ${title}

<!-- tlx:template-placeholder -->

## 给人看（确认后再动工）

### 1. 改动链路图（多模块联动时画，局部改动可省）

\`\`\`mermaid
flowchart LR
    A["触发入口"] --> B["核心处理 (修改)"]
    B --> C["输出结果"]
\`\`\`

### 2. 决策与变化表（写行为/瓶颈变化与代价；函数名、参数与路径放下半部）

| 场景 / 瓶颈 | 改动前 | 改动后（收益与代价） |
| :--- | :--- | :--- |
| <核心场景或瓶颈> | <旧行为或隐患> | <新行为、收益与代价> |
| <关键边界> | <旧行为> | <新行为> |

### 3. 不动区、风险与取舍
- **不动区与边界**：<不触碰的模块/既有行为与刻意不管的范围>
- **风险与取舍**：<潜在破坏点、否决方案及原因；无则写“无”>

### 4. 验收证据（Proof）
- **命令验证**：\`<精确命令及预期结果>\`
- **视觉/交互验证**：\`<涉及 UI 时注明截图或页面流程；纯后端写“无”>\`

---

## 给 AI 看（执行、关联与接力）

### 改动清单与顺序
1. \`<path/to/fileA>\` — <改动目的>

### 关联 Spec / Skill / Research
- Spec（\`tlx spec match <paths...>\` 命中 + 必要全局 Spec）：\`<路径>\`
- Skill / Research（按需）：\`<路径或“无”>\`

### Handoff 快照（阶段切换/开新会话前更新）
- **当前环节**：\`planning\`
- **已确认决策**：<核心结论>
- **关键文件**：<精确路径>
- **下一步**：<新会话第一件事（如 \`tlx task use <slug>\`）>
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
2. **核对 Spec 契约与标脏清零**：无参运行 \`tlx spec match\` 与 \`tlx spec check\`（叠加相关项目 Skill 指引），核对代码与命中/全局 \`.trellis/spec/\` 契约是否一致，确认 Build 阶段已完成必要 Spec 同步或 \`ack\`（若对外契约已变但 Spec 未同步，记为 \`Blocker\`）。
3. **实跑一手证据 + 相邻回归**：
   - 运行 \`plan.md\` 的 Proof 命令与 \`AGENTS.md\` 验收命令，贴真实输出；
   - 抽查 **1~2 个最近相邻流程**，防改 A 坏 B；
   - 涉及 UI/图表时，必须渲染并直接查看截图核对布局与截断。
4. **输出 \`delivery.md\`**（包含以下 5 节并附 \`tlx spec check\` 结果）：
   - **测试断言审计**：\`tlx diff-tests\` 结果（已有测试变更/删除原因）与新增覆盖；
   - **改动与偏离**：是否偏离 \`plan.md\` 及同步情况（多模块可附简图）；
   - **行为验货**：\`场景 | 预期 | 实测证据\` 表、1~2 个相邻流程防回归与 UI 截图核查（如适用）；
   - **独立分级**：\`Blocker\`（破坏行为/风险/违背计划/擅自删断言/跳过约定验证）与 \`Nit\`；
   - **0.1% 风险自白（必填）**：仅写客观无法测的残余边界、隐含假设与最建议人看的 1~2 处（禁写“一切完美”，禁把跳过验证移入此处）。
5. **熔断**：发现 Blocker 交回 Build 修复后重验；同一问题连续 2~3 轮未解决时立即上报人类介入。
`,

  "tlx-distill": `---
name: tlx-distill
description: 同类错误出现第二次、用户明确纠正模型、或沉淀出可复用跨模块套路时使用。
---

# 经验总结与四层分流（防规则膨胀）

仅针对**重复踩坑（Two-strike）**、**用户明确纠正**或**高频易错的跨模块流程 / 外部 SDK** 触发；一次性普通改动无需总结。

## 强制四层分流（按优先级，从硬到软）

1. **确定性防线（最高优先，0 上下文成本）**：能落成 Linter、单元测试、严格脚本参数或 Hook 拦截的，直接落地为代码，不写文档。
2. **Spec 契约与模块局部暗坑（\`.trellis/spec/\`）**：绑定具体代码路径的契约变化、不变量或局部踩坑（改这片代码才需要知道、随代码演化会过期），转交 \`tlx-sync-spec\` 记入对应 Spec 的 \`## 暗坑与约束\`，靠 \`covers:\` 确定性召回、\`watch:\` 自动防腐。
3. **极简全局红线（\`AGENTS.md\`）**：仅跨整个仓库、几乎每次开发或验收都绕不开且看代码推不出来的硬规则（严格控量，建议 ≤ 5~8 条）。
4. **动作型项目 Skill（\`.agents/skills/<name>/\`）**：不绑定单一目录、按意图触发的跨模块多步作业流 / SOP / 外部 SDK 排障手册（可附 \`scripts/\`、\`references/\`），优先增量更新已有同类 Skill，无归属时新建。

## 精简红线
- \`SKILL.md\` 保持短小精悍，长细节拆入同目录 \`references/\` 按需加载；严禁抄写目录树与完整函数签名。
- **先减后增**：每次更新必须顺手清理该文档/Skill 中已过时或新模型已不再犯的旧条目。
`,

  "tlx-sync-spec": `---
name: tlx-sync-spec
description: 当 tlx spec check 提示 Spec 标脏、存在未覆盖新模块，或用户要求同步清理过时 Spec 时使用。
---

# Spec 手术刀增量同步

1. **获取标脏清单**：运行 \`tlx spec check\` 获取疑似过期 Spec 及变更文件清单（同时留意“未关联 Spec 的新模块”提示）。
2. **过滤无效变动**：若改动仅为内部重构、注释、typo 或测试调整，**不改 Spec**，执行 \`tlx spec ack <spec>\` 更新指纹即可（可随代码一笔提交）。
3. **先删后补与防膨胀**：
   - 仅针对职责、对外契约、数据结构、命令或暗坑变化做最小增量修改——先删矛盾旧句再补新事实，禁抄源码；若 \`plan.md\` 含影响后续开发的关键取舍，顺手将 2~3 行结论记入 \`## 关键决策\`。
   - **单域小档红线**：按业务域独立成篇，严禁把跨模块场景持续追加到同一份巨石文档中。
   - **路由与标脏分离**：核对 \`covers:\`（路由）与 \`watch:\`（标脏，规则见 \`.trellis/spec/README.md\`），避免将泛目录、静态资源或普通单测纳入标脏引发告警疲劳。
4. **落盘方式**：在已批准计划的 \`building\` 收尾阶段（进入 \`tlx-verify\` 前），直接写入最小增量修改并按需执行 \`tlx spec ack\`，随代码一并进入验收与最终 \`git diff\` 审阅；若为独立手动触发的存量 Spec 清理，先展示 diff 待用户确认后再落盘。
`,
};

export const TEMPLATE_SPEC_README = `# Spec 参考字典

本目录存放**路径绑定的项目事实、对外契约与模块局部暗坑**（记“是什么”与“这片代码有哪些不能碰的雷区”，不写跨模块操作流水账）。

- **路由锚点（\`covers:\`）**：在 Spec 顶部添加 YAML frontmatter \`covers:\`，供 \`tlx spec match\` 改前确定性召回与 \`unmappedAreas\` 覆盖检查。
- **标脏锚点（可选 \`watch:\`）**：供 \`tlx spec check\` / \`tlx spec ack\` 追踪内容哈希；省略时默认沿用 \`covers:\`；当规范面向大量消费方（如全栈守则）时，可配 \`watch: [...]\` 仅锚定核心定义者/配置文件，或配 \`watch: []\` 声明仅路由不标脏，避免 \`src/**\` 告警疲劳。
- **局部暗坑（\`## 暗坑与约束\`）**：强绑定具体模块的踩坑经验与不变量优先写入对应 Spec，而非做成全局 Skill——改到相关路径必命中，代码变动自动标脏防腐。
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
