---
name: tlx-plan
description: 涉及跨模块修改、复杂排错或有方案取舍时，配合 task create <slug> 查证代码并对齐 plan.md。
---

# 任务规划与行为对齐

1. **先查证据再问人**：先读相关代码与测试（若项目存在 `.trellis/spec/`，顺手跑 `node .trellis/bin/cli.js spec match <拟改动路径...>`），代码能回答的事实不反问用户；复杂排查按需落盘同目录 `research/*.md`。
2. **有真实分歧先对齐**：若产品意图、边界范围或方案取舍尚未明确，直接用大白话列出未决决策点（附基于源码的推荐选项与代价），等用户拍板后再敲定 `plan.md`。
3. **意图清晰即落盘**：执行 `node .trellis/bin/cli.js task create <slug>` 按 `plan.md` 模板简明填写（填写后删除占位标记），多模块联动按需补图，小改动不必硬凑复杂结构；展示给用户确认，收到下一轮批准后再执行 `node .trellis/bin/cli.js task start <slug>` 解锁编码。
