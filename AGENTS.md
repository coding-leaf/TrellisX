# TrellisX (`tlx`)

> 零运行时依赖 TypeScript / Node.js ESM 单栈 AI 编程工程底座。

## 验收命令（改完代码必跑）

- 类型检查：`pnpm run typecheck`
- 构建：`pnpm run build`
- 单元测试：`pnpm test`
- Spec 与测试审计：`tlx spec check && tlx diff-tests`

## 本项目真实暗坑（看代码推不出来的硬规则）

- 运行时保持 **零外部依赖**（`package.json` `dependencies` 留空，仅使用 Node 内置模块），保证 Hook 冷启动速度。
- 本机通过 `npm link` 将全局 `tlx` 链接到 `dist/cli.js`；修改 `src/` 后必须跑 `pnpm run build` 才会更新全局 `tlx`。
- 修改 `.agents/hooks.json`（或老仓 `.agent/hooks.json`）的 `AGY_PRE_TOOL_USE_MATCHER` 或 `src/hooks/agy.ts` 工具名分支时，必须保证胶水集成测试 `test/agy-hook.test.ts` 通过。

## 协同约定

- 改动代码或派发子代理/Swarm 前，先运行 `tlx spec match <拟改动路径...>` 获取关联 Spec，并将命中的最小路径直接提供给执行者。
- 贴合周边代码的风格、命名与注释密度，不顺手重构无关文件。
- 未经明确确认，不执行 `git push` 或修改无关配置。
- 涉及多文件修改、复杂排错或有方案取舍的任务，遵循 `.trellis/workflow.md`。
