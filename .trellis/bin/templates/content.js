import { REPO_CLI_CMD } from "../core/paths.js";
/**
 * Single source of truth for `.agents/hooks.json` (and legacy `.agent/hooks.json`) PreToolUse matcher.
 * Matches file-write (`edit`/`write`/`replace`) and command (`command`/`bash`) tools handled by `src/hooks/agy.ts`.
 */
export const AGY_PRE_TOOL_USE_MATCHER = ".*(edit|write|replace|command|bash).*";
export const TEMPLATE_AGENTS_MD = `# <项目名称>

> 一句话说明项目定位与核心技术栈。

## 验收命令（改完必跑）
- 构建：\`<例如 pnpm build>\` | 测试：\`<例如 pnpm test>\` | 检查：\`<例如 pnpm lint>\`

## 本项目真实暗坑（看代码推不出来的硬规则）
- \`<示例：src/gen/ 为自动生成代码，不要手改>\`

## 工作流
- 轻量改动（单文件、意图明确）：直接改 → 跑验收命令 → 简短汇报。
- 复杂任务（跨模块、疑难排错、有取舍）：走 \`tlx-plan\` 与 \`task create\` → 确认后 \`task start\` 编码 → 独立只读 \`tlx-verify\` → 提交后 \`task archive\`。
- 重复踩坑或用户纠偏：走 \`tlx-distill\`（优先沉淀为测试/Linter，不写冗余文档）。

## 协同约定
- 贴合周边代码风格，最小改动，不顺手重构无关文件；未经确认不执行 \`git push\` 或修改线上资源。
- 有真实业务歧义先用大白话问清，意图清晰直接推进；改完开头用 3 行大白话说清改了什么、怎么实测、残余隐患（无则写无）。
`;
export function renderPlanTemplate(title) {
    return `# Plan: ${title}

<!-- tlx:template-placeholder -->

## 目标与改动
- 要解决的问题与改动前后的行为/边界变化（多模块联动可按需附简图）

## 不动区与风险
- 不触碰的范围、关键取舍或潜在破坏点（无则写“无”）

## 验证方式
- 精确验证命令及预期结果（涉及 UI/图表时注明截图或交互核查）

## 关键文件与接力
- **关键文件**：\`<精确路径>\`
- **已确认决策**：<核心结论>
- **下一步**：<实现起点或新会话接力动作（如 \`${REPO_CLI_CMD} task use <slug>\`）>
`;
}
export const CORE_SKILLS = {
    "tlx-plan": `---
name: tlx-plan
description: 涉及跨模块修改、复杂排错或有方案取舍时，配合 task create <slug> 查证代码并对齐 plan.md。
---

# 任务规划与行为对齐

1. **先查证据再问人**：先读相关代码与测试（若项目存在 \`.trellis/spec/\`，顺手跑 \`${REPO_CLI_CMD} spec match <拟改动路径...>\`），代码能回答的事实不反问用户；复杂排查按需落盘同目录 \`research/*.md\`。
2. **有真实分歧先对齐**：若产品意图、边界范围或方案取舍尚未明确，直接用大白话列出未决决策点（附基于源码的推荐选项与代价），等用户拍板后再敲定 \`plan.md\`。
3. **意图清晰即落盘**：执行 \`${REPO_CLI_CMD} task create <slug>\` 按 \`plan.md\` 模板简明填写（填写后删除占位标记），多模块联动按需补图，小改动不必硬凑复杂结构；展示给用户，用户确认后再执行 \`${REPO_CLI_CMD} task start <slug>\` 解锁编码。
`,
    "tlx-verify": `---
name: tlx-verify
description: 实现完成后进行独立只读质量验收、核查测试断言与实测证据时使用。
---

# 独立只读验收（不改代码）

> 优先在全新只读上下文/子代理中执行，摆脱作者视角，仅核查与汇报，不修改业务或测试文件。

1. **范围与断言审计**：对照 \`plan.md\` 与 \`git diff\`，运行 \`${REPO_CLI_CMD} diff-tests\` 确认已有测试断言未被无故削弱或删除，核查有无越界改动；若存在 \`.trellis/spec/\`，运行 \`${REPO_CLI_CMD} spec check\` 核对对外契约是否同步。
2. **实跑一手证据**：运行 \`plan.md\` 与 \`AGENTS.md\` 中的验证命令并给出真实结果，按改动影响面顺查相邻回归；涉及 UI/图表时，渲染产物并直接查看截图核对布局与视觉细节。
3. **对话内汇报**：直接汇报实测结论、发现的 \`Blocker\` / \`Nit\` 及客观残余风险（无则写“无”）；存在 Blocker 交回修复重验，反复未解或有设计分歧时及时交由用户裁决。
`,
    "tlx-distill": `---
name: tlx-distill
description: 同类错误出现第二次、用户明确纠正模型、或沉淀可复用跨模块套路时使用。
---

# 经验沉淀与四层分流（防规则膨胀）

仅针对**重复踩坑**、**用户明确纠偏**或**高频易错的跨模块/外部 SDK 套路**触发；能从源码直接推出来的事实一律不写进文档。

## 分流优先级（从硬到软）
1. **确定性防线（最高优先）**：能写成单测、Linter、脚本参数校验或 Hook 的，直接落地为代码，不写文档。
2. **路径绑定暗坑（\`.trellis/spec/\`）**：强绑定特定路径、看源码推不出的外部契约或历史雷区，写入 \`.trellis/spec/\` 并配 \`covers:\` / \`watch:\`（写法见 \`${REPO_CLI_CMD} spec --help\`）。
3. **极简全局红线（\`AGENTS.md\`）**：仅跨全仓且看代码推不出的硬约束（验收命令、构建暗坑、安全红线），保持一屏以内。
4. **按需项目 Skill（\`.agents/skills/<name>/\`）**：不绑定单一目录的跨模块流程或外部 SDK 排障手册，长细节拆入同目录 \`references/\`。

每次新增时顺手删掉已过时或模型不再犯的旧条目。
`,
};
export const TEMPLATE_TRELLIS_GITIGNORE = `.runtime/
`;
export const TEMPLATE_AGY_HOOKS_JSON = JSON.stringify({
    trellisx: {
        PreInvocation: [
            {
                type: "command",
                command: `${REPO_CLI_CMD} hook pre-invocation`,
                timeout: 10,
            },
        ],
        PreToolUse: [
            {
                matcher: AGY_PRE_TOOL_USE_MATCHER,
                hooks: [
                    {
                        type: "command",
                        command: `${REPO_CLI_CMD} hook pre-tool-use`,
                        timeout: 10,
                    },
                ],
            },
        ],
        Stop: [
            {
                type: "command",
                command: `${REPO_CLI_CMD} hook stop`,
                timeout: 10,
            },
        ],
    },
}, null, 2) + "\n";
