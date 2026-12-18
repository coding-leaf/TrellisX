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
- 复杂任务（跨模块、疑难排错、有取舍）：走 \`tlx-plan\` 与 \`task create\` → 确认后 \`task start\` 按 \`tlx-build\` 编码 → 独立只读 \`tlx-verify\` → 提交后 \`task archive\`。
- 重复踩坑或用户纠偏：走 \`tlx-distill\`（优先沉淀为测试/Linter，不写冗余文档）。

## 协同约定
- 贴合周边风格，KISS/非必要不抽象，最小改动不顺手重构无关文件；未经确认不执行 \`git push\` 或修改线上资源。
- 有真实业务歧义先用大白话问清，意图清晰直接推进；改完开头用 3 行大白话说清改了什么、怎么实测、残余隐患（无则写无）。
`;
export function renderPlanTemplate(title) {
    return `# Plan: ${title}

<!-- tlx:template-placeholder -->

## 本片目标与改动（仅 1 个可独立验证的最小闭环）
- 本片只解决的问题与改动前后的行为/边界变化（拟触达核心文件尽量 <= 12；多模块联动可按需附简图）
- **留待后续切片**：<明确本片不做、拆给下一片的内容；无后续切片写“无”>

## 不动区与风险
- 不触碰的范围或潜在破坏点（无则写“无”）

## 验证方式
- 1–2 个精确验证命令及预期结果（涉及 UI/图表时注明截图或交互核查）

## 关键文件与接力
- **关键文件**：\`<精确路径>\`
- **决策与理由**：<选 X 弃 Y 的依据及重评前提；实施中若有转向须在归档前回写；无分歧写“无”>
- **下一步**：<实现起点或新会话接力动作（如 \`${REPO_CLI_CMD} task use <slug>\`）>
`;
}
export const CORE_SKILLS = {
    "tlx-plan": `---
name: tlx-plan
description: 涉及跨模块修改、复杂排错或有方案取舍时，配合 task create <slug> 查证代码并对齐 plan.md。
---

# 任务规划与行为对齐

1. **先查证据并收束切片**：先读相关代码与测试（若项目存在 \`.trellis/spec/\`，顺手跑 \`${REPO_CLI_CMD} spec match <拟改动路径...>\`），代码能回答的事实不反问；复杂排查按需落盘同目录 \`research/*.md\`。**一份 \`plan.md\` 只覆盖 1 个可独立验证的最小闭环**——凡横跨多个独立子系统/中间件、含多套互相独立的验收维度，或拟触达核心文件超过一屏（约 12 个），严禁以“一次性搭好底座”为由塞进同一任务；先给出简短的串联拆片路线，本次只为第一片建 task。
2. **大方向清晰 ≠ 细节已拍板**：只要涉及显著影响数据结构、对外契约、工作量或复杂度的取舍，即使大方向已明确，也先用大白话抛出关键决策点（附基于源码的推荐与代价），等用户拍板后再定稿方案。
3. **简明落盘、亮出假设并守住切片闸门**：决策对齐后执行 \`${REPO_CLI_CMD} task create <slug>\` 按 \`plan.md\` 模板简明填写（删去占位标记，把拍板的选/弃依据与重评前提写入“决策与理由”，明确写出“留待后续切片”且本片完结即止步交验收、不顺手连撸后续切片；若走 \`--large\` 或多模块并行，标明互不重叠的文件组与共享契约；多模块联动按需补图）；展示给用户时顺手单独亮出未逐一询问、将直接采用的默认假设，用户确认后再执行 \`${REPO_CLI_CMD} task start <slug>\` 解锁编码。若 \`task start\` 触发大切片拦截，优先拆片；仅在用户明确同意大步推进时才使用 \`--large\`。
`,
    "tlx-build": `---
name: tlx-build
description: 执行 task start 后的切片编码实现时使用（单文件配置/文案/常规轻改无需加载）。
---

# 切片编码与可证伪测试

1. **KISS 与起手式**：非必要不抽象，仅实现当前 \`plan.md\` 单片闭环（禁止顺手连撸“留待后续切片”）。**0→1 跨层新链路**先纵向贯通入口到真实逻辑/存储再补测；**缺陷修复或明确契约变更**先跑出预期业务断言失败（Red）锁定根因，再最小修改转绿（Green）。
2. **偏航回写与子代理边界**：实施中若源码事实与 \`plan.md\` 假设不符，先校正方案并回写“决策与理由”（影响对外契约或复杂度时先问用户）。仅当 \`plan.md\` 已划清互不重叠的文件组与共享契约（如 \`--large\` / 多模块并行片）时，才派子代理分片编码，由主代理统一集成与运行验证。
3. **可证伪自验**：系统内联调直接跑真实组件（仅外部服务用完整字段替身），对真实输出/状态/退出码下**独立手算字面量或固定 Fixture** 断言且不削弱既有断言；收尾实跑快速门禁（类型检查、目标测试与真实运行态闭环）后移交独立 \`tlx-verify\` 跑全量验收。
`,
    "tlx-verify": `---
name: tlx-verify
description: 实现完成后进行独立只读质量验收、核查测试断言与实测证据时使用。
---

# 独立只读验收（不改代码）

> 优先在全新只读上下文/子代理中执行，摆脱作者视角，仅核查与汇报，不修改业务或测试文件。

1. **范围与断言核对**：对照 \`plan.md\` 与 \`git diff\`，运行 \`${REPO_CLI_CMD} diff-tests\` 与 \`${REPO_CLI_CMD} spec check\`，确认无越界改动、中途转向的取舍已回写 \`plan.md\`、既有断言未被削弱、对外契约已同步。
2. **外审视角挑脆弱点**：重点挑 2~3 处跨边界逻辑（如外部/AI 输出 → 归一化 → 落盘/落库的数据对齐、状态枚举全覆盖与失败恢复、并发锁或 SQL 基数），推演非规整输入（乱序、空洞、重叠、重入）下是否安全，顺查测试是否只喂了规整数据、过度 Mock 内部依赖或用实现自证期望。
3. **实跑验证与汇报**：实跑 \`plan.md\` 与 \`AGENTS.md\` 中的验证命令（涉及 UI/图表须核对渲染结果或截图），汇报结论、\`Blocker\` / \`Nit\` 与残余风险（无则写“无”；有 \`Blocker\` 交回修复重验）；若本轮经历过打回返工或暴露出跨模块通病，顺带提一句可走 \`tlx-distill\` 沉淀的候选点（无则略过）。
`,
    "tlx-distill": `---
name: tlx-distill
description: 同类错误出现第二次、用户明确纠正模型、或沉淀可复用跨模块套路时使用。
---

# 经验沉淀与四层分流（防规则膨胀）

1. **先提纯为面向未来的可执行规则**：只保留“在什么场景下该怎么做 / 避开什么坑（及简短原因）”，让没看过本次对话的人一眼能照做，而不是复盘本次排错过程。若只是偶发失误或看源码即可推导，直接判定“无需沉淀”并结束。
2. **四层选最硬的一层落点**：
   - **确定性防线（最高优先）**：能写成单测、Linter、参数校验或 Hook 的，直接落地为代码。
   - **路径绑定暗坑与长期取舍（\`.trellis/spec/\`）**：强绑定特定路径、看源码推不出的外部契约、历史雷区或易被误翻案的反直觉架构取舍，配 \`covers:\` / \`watch:\`（纯架构取舍配 \`watch: []\` 仅路由无需 \`ack\`，须注明弃选原因与重评前提；含 \`watch\` 监控目标时执行 \`${REPO_CLI_CMD} spec ack <path>\`，详见 \`${REPO_CLI_CMD} spec --help\`）。
   - **极简全局红线（\`AGENTS.md\`）**：仅跨全仓且看代码推不出的硬约束（验收命令、构建暗坑、安全红线），保持一屏以内。
   - **按需项目 Skill（\`.agents/skills/<name>/\`）**：不绑定单一目录的跨模块流程或外部 SDK 指南，长细节拆入同目录 \`references/\`。
3. **亮草稿再落盘，顺手剪枝**：改写文档类规则前，先在对话中给出目标落点、精炼草稿和可顺手删除的过时旧条目，确认后再写入。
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
