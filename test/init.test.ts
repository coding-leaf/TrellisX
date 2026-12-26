import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CODEX_HOOK_COMMAND, CODEX_PRE_TOOL_USE_MATCHER, isCodexHooksConfigured, isTlxCodexHookCommand, isTlxCodexHookHandler } from "../src/core/codex-hooks.js";
import { initProject } from "../src/core/init.js";
import { hasReviewedTestDiffFingerprint, readSessionState, resolveCliSession, resolveSessionId } from "../src/core/session.js";
import { createTask, startTask } from "../src/core/task.js";
import { AGY_PRE_TOOL_USE_MATCHER, HOOK_CLI_CMD } from "../src/templates/content.js";

test("default initProject creates cross-host self-contained kit without .agents/hooks.json", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-default-"));
  try {
    // Pre-create a CommonJS package.json to prove embedded ESM runtime works in non-ESM / CJS repos
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "cjs-app", type: "commonjs" }), "utf8");
    // Pre-create a custom skill sharing the name `tlx-plan` + an unrelated user skill
    fs.mkdirSync(path.join(repo, ".agents/skills/tlx-plan"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "# User Custom Plan\n", "utf8");
    fs.mkdirSync(path.join(repo, ".agents/skills/manual-custom"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "# Manual\n", "utf8");

    const res = initProject(repo);
    assert.equal(res.hooksPath, null);
    assert.ok(res.created.includes("AGENTS.md"));
    assert.ok(res.created.includes(".trellis/.gitignore"));
    assert.ok(res.created.includes(".trellis/bin/"));
    assert.equal(res.created.includes(".agents/hooks.json"), false);
    assert.deepEqual(res.warnings, []);

    // AGENTS.md template includes 3-line workflow routing
    const agentsMd = fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8");
    assert.match(agentsMd, /## 工作流/);
    assert.match(agentsMd, /tlx-plan/);
    assert.match(agentsMd, /tlx-build/);
    assert.match(agentsMd, /tlx-verify/);
    assert.match(agentsMd, /tlx-distill/);
    assert.match(agentsMd, /统一收口复用/);
    assert.match(agentsMd, /独立子模块\/子组件挂接/);

    const gitignore = fs.readFileSync(path.join(repo, ".trellis/.gitignore"), "utf8");
    assert.match(gitignore, /^\.runtime\/$/m);
    assert.doesNotMatch(gitignore, /^tasks\/$/m);

    // Embedded standalone runtime & ESM boundary package.json
    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin/cli.js")), true);
    const binPkg = JSON.parse(fs.readFileSync(path.join(repo, ".trellis/bin/package.json"), "utf8")) as {
      type?: string;
    };
    assert.equal(binPkg.type, "module");

    // Cross-host default must NOT write hooks.json or legacy artifacts
    assert.equal(fs.existsSync(path.join(repo, ".agents/hooks.json")), false);
    assert.equal(fs.existsSync(path.join(repo, ".agent/hooks.json")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/skills")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/workflow.md")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/spec")), false);
    assert.equal(fs.existsSync(path.join(repo, ".agent")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/tasks")), true);
    for (const name of ["tlx-plan", "tlx-build", "tlx-verify", "tlx-distill", "tlx-ui"]) {
      assert.equal(fs.existsSync(path.join(repo, `.agents/skills/${name}/SKILL.md`)), true);
    }

    // Preserves existing same-name `tlx-plan` and unrelated manual skill by default
    assert.ok(res.skipped.includes(".agents/skills/tlx-plan/SKILL.md"));
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "utf8"), "# User Custom Plan\n");
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "utf8"), "# Manual\n");

    // End-to-end execution of embedded CLI in CJS repo without global `tlx` + stage guidance
    const userOut = execFileSync(process.execPath, [".trellis/bin/cli.js", "user", "alice"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.match(userOut, /Local user set to: alice/);

    const createOut = execFileSync(
      process.execPath,
      [".trellis/bin/cli.js", "task", "create", "demo-task", "--title", "Demo Task"],
      { cwd: repo, encoding: "utf8" },
    );
    assert.match(createOut, /\.trellis\/tasks\/alice\/\d{4}-\d{2}-\d{2}-demo-task/);
    assert.match(createOut, /Edit .*\/plan\.md, present it to the user, then run `node \.trellis\/bin\/cli\.js task start demo-task`\./);

    const usePlanningOut = execFileSync(
      process.execPath,
      [".trellis/bin/cli.js", "task", "use", "demo-task"],
      { cwd: repo, encoding: "utf8" },
    );
    assert.match(usePlanningOut, /Next: finish .*\/plan\.md.*node \.trellis\/bin\/cli\.js task start demo-task/);

    const taskDirName = fs.readdirSync(path.join(repo, ".trellis/tasks/alice"))[0]!;
    fs.writeFileSync(
      path.join(repo, ".trellis/tasks/alice", taskDirName, "plan.md"),
      "# Plan: Demo Task\n\nConcrete steps.\n",
      "utf8",
    );

    const standaloneEnv = { ...process.env };
    delete standaloneEnv.TLX_SESSION_ID;
    delete standaloneEnv.CODEX_THREAD_ID;
    const startOut = execFileSync(
      process.execPath,
      [".trellis/bin/cli.js", "task", "start", "demo-task"],
      { cwd: repo, env: standaloneEnv, encoding: "utf8" },
    );
    assert.match(
      startOut,
      /Next: implement per .*\/plan\.md \(tlx-build\) -> read-only tlx-verify \(run `node \.trellis\/bin\/cli\.js diff-tests` \/ `node \.trellis\/bin\/cli\.js spec check`\) -> commit & `node \.trellis\/bin\/cli\.js task archive demo-task`\./,
    );

    const useBuildingOut = execFileSync(
      process.execPath,
      [".trellis/bin/cli.js", "task", "use", "demo-task"],
      { cwd: repo, encoding: "utf8" },
    );
    assert.match(
      useBuildingOut,
      /Next: implement per .*\/plan\.md \(tlx-build\) -> read-only tlx-verify .*task archive demo-task/,
    );

    // Self-reinit via embedded CLI must NOT wipe `.trellis/bin/`
    execFileSync(process.execPath, [".trellis/bin/cli.js", "init", "--force"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin/cli.js")), true);
    execFileSync(process.execPath, [".trellis/bin/cli.js", "init", "--bin-only"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin/cli.js")), true);

    // With --force (without --hooks), stale `.js` files are cleaned and built-in skills refreshed,
    // while user-owned `AGENTS.md`, manual skills stay intact, and hooks.json is STILL not created
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "# Custom Project Agents\n", "utf8");
    fs.writeFileSync(path.join(repo, ".trellis/bin/stale-old.js"), "// stale\n", "utf8");
    const forced = initProject(repo, { force: true });
    assert.equal(forced.hooksPath, null);
    assert.equal(fs.existsSync(path.join(repo, ".agents/hooks.json")), false);
    assert.ok(forced.created.includes(".trellis/bin/"));
    assert.ok(forced.skipped.includes("AGENTS.md"));
    assert.equal(fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8"), "# Custom Project Agents\n");
    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin/stale-old.js")), false);
    assert.ok(forced.created.includes(".agents/skills/tlx-plan/SKILL.md"));
    const refreshedPlanSkill = fs.readFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "utf8");
    assert.match(refreshedPlanSkill, /node \.trellis\/bin\/cli\.js task create/);
    assert.match(refreshedPlanSkill, /第一步默认直接派只读调研子代理探路/);
    assert.match(refreshedPlanSkill, /开局先核查仓内未归档的活跃任务/);
    assert.match(refreshedPlanSkill, /本次仅针对第一片发起调研并建 task/);
    assert.match(refreshedPlanSkill, /独立验收/);
    assert.doesNotMatch(refreshedPlanSkill, /约 12 个|大切片拦截/);
    assert.match(refreshedPlanSkill, /源码可查证的事实通过调研确认/);
    assert.match(refreshedPlanSkill, /优先规划收口复用/);
    assert.match(refreshedPlanSkill, /同步迁移的调用方与既有测试文件/);
    assert.match(refreshedPlanSkill, /停留在 `planning` 态等待用户审阅/);
    assert.match(refreshedPlanSkill, /决策与理由/);
    assert.match(refreshedPlanSkill, /本片完结即止步交验收/);
    assert.match(refreshedPlanSkill, /互不重叠的文件组与共享契约/);
    assert.match(refreshedPlanSkill, /`\/swarm` 指令或子代理模型偏好/);
    assert.match(refreshedPlanSkill, /用户确认后再执行/);
    assert.match(refreshedPlanSkill, /进入 `building` 态，再启动 Swarm 建队与编码子代理派工/);
    assert.match(refreshedPlanSkill, /后续切片通过新一轮 `task create` 与 `plan\.md` 开启独立闭环/);
    assert.match(refreshedPlanSkill, /行为级断言或真实调用链核查/);
    assert.match(refreshedPlanSkill, /已知未测项/);
    assert.match(refreshedPlanSkill, /默认一次呈审，仅真分歧前置澄清/);
    assert.match(refreshedPlanSkill, /拍板分歧不等同于批准尚未展示的 `plan\.md`/);
    assert.match(refreshedPlanSkill, /不得提前写成用户已拍板决定/);
    assert.doesNotMatch(refreshedPlanSkill, /收到下一轮批准|两道确认门分轮流转|工作量或复杂度取舍/);
    assert.ok(forced.created.includes(".agents/skills/tlx-build/SKILL.md"));
    const refreshedBuildSkill = fs.readFileSync(path.join(repo, ".agents/skills/tlx-build/SKILL.md"), "utf8");
    assert.match(refreshedBuildSkill, /执行 task start 后的切片编码实现时使用/);
    assert.match(refreshedBuildSkill, /Red.*Green/s);
    assert.match(refreshedBuildSkill, /单一真相实现/);
    assert.match(refreshedBuildSkill, /Fail-Closed 或 Fail-Open/);
    assert.match(refreshedBuildSkill, /独立手算字面量或固定 Fixture/);
    assert.match(refreshedBuildSkill, /互不重叠的文件组与共享契约/);
    const refreshedVerifySkill = fs.readFileSync(path.join(repo, ".agents/skills/tlx-verify/SKILL.md"), "utf8");
    assert.match(refreshedVerifySkill, /node \.trellis\/bin\/cli\.js diff-tests/);
    assert.match(refreshedVerifySkill, /node \.trellis\/bin\/cli\.js spec check/);
    assert.match(refreshedVerifySkill, /中途转向的取舍已回写 `plan\.md`/);
    assert.match(refreshedVerifySkill, /随契约演进的等价迁移/);
    assert.match(refreshedVerifySkill, /单一真相与模块内聚/);
    assert.match(refreshedVerifySkill, /故障语义与状态闭环/);
    assert.match(refreshedVerifySkill, /跨层契约对齐/);
    assert.match(refreshedVerifySkill, /仅有编译或静态扫描证据.*直接判 `Blocker` 打回/);
    assert.match(refreshedVerifySkill, /于 `task archive` 之后再执行 `tlx-distill`/);
    assert.match(refreshedVerifySkill, /tlx-distill/);
    const refreshedDistillSkill = fs.readFileSync(path.join(repo, ".agents/skills/tlx-distill/SKILL.md"), "utf8");
    assert.match(refreshedDistillSkill, /watch: \[\]/);
    assert.match(refreshedDistillSkill, /弃选原因与重评前提/);
    assert.match(refreshedDistillSkill, /宽召回、窄标脏/);
    assert.match(refreshedDistillSkill, /纯实现或消费端勿入 `watch:`/);
    assert.match(refreshedDistillSkill, /勿硬凑字数/);
    assert.match(refreshedDistillSkill, /未声明对应治理变更的 `building` 态任务.*`task archive` 后再落盘治理文件/);
    assert.ok(forced.created.includes(".agents/skills/tlx-ui/SKILL.md"));
    const refreshedUiSkill = fs.readFileSync(path.join(repo, ".agents/skills/tlx-ui/SKILL.md"), "utf8");
    assert.match(refreshedUiSkill, /编写或修改前端页面、UI 组件与界面文案时使用/);
    assert.match(refreshedUiSkill, /以标准控件与就地入口引出功能/);
    assert.match(refreshedUiSkill, /能改用标准控件或就地入口表达/);
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "utf8"), "# Manual\n");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject with hooks: true installs .agents/hooks.json with narrowed matcher", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-hooks-"));
  try {
    const res = initProject(repo, { hooks: true });
    assert.equal(res.hooksPath, ".agents/hooks.json");
    assert.ok(res.created.includes("AGENTS.md"));
    assert.ok(res.created.includes(".trellis/bin/"));
    assert.ok(res.created.includes(".agents/hooks.json"));
    assert.deepEqual(res.warnings, []);

    const hooksJson = JSON.parse(fs.readFileSync(path.join(repo, ".agents/hooks.json"), "utf8")) as {
      trellisx: {
        PreInvocation: Array<{ command: string }>;
        PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
        Stop: Array<{ command: string }>;
      };
    };
    assert.equal(hooksJson.trellisx.PreInvocation[0]?.command, `${HOOK_CLI_CMD} hook pre-invocation`);
    assert.equal(hooksJson.trellisx.PreToolUse[0]?.matcher, AGY_PRE_TOOL_USE_MATCHER);
    const matcherRe = new RegExp(`^(?:${AGY_PRE_TOOL_USE_MATCHER})$`);
    assert.equal(matcherRe.test("edit_file"), true);
    assert.equal(matcherRe.test("run_command"), true);
    assert.equal(matcherRe.test("swarm"), true);
    assert.equal(matcherRe.test("default_api:swarm"), true);
    assert.equal(matcherRe.test("manage_swarm"), true);
    assert.equal(matcherRe.test("swarm_manage"), true);
    assert.equal(matcherRe.test("swarm_wait"), false);
    assert.equal(matcherRe.test("mcp_swarm_docs"), false);
    assert.equal(hooksJson.trellisx.PreToolUse[0]?.hooks[0]?.command, `${HOOK_CLI_CMD} hook pre-tool-use`);
    assert.equal(hooksJson.trellisx.Stop[0]?.command, `${HOOK_CLI_CMD} hook stop`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject with force: true auto-refreshes existing trellisx hook node without creating hooks when absent", () => {
  // 1. Existing `.agents/hooks.json` with stale `trellisx` node + custom user hook
  const pluralRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-force-hooks-plural-"));
  // 2. Existing legacy `.agent/hooks.json` with stale `trellisx` node
  const legacyRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-force-hooks-legacy-"));
  // 3. Existing `.agents/hooks.json` WITHOUT `trellisx` node (user-only hooks)
  const customOnlyRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-force-hooks-custom-"));
  try {
    const staleHook = {
      customHook: { Stop: [{ type: "command", command: "echo keep-me" }] },
      trellisx: {
        PreInvocation: [{ type: "command", command: "node .trellis/bin/cli.js hook pre-invocation", timeout: 10 }],
        PreToolUse: [{ matcher: ".*(edit|write).*", hooks: [{ type: "command", command: "node .trellis/bin/cli.js hook pre-tool-use", timeout: 10 }] }],
        Stop: [{ type: "command", command: "node .trellis/bin/cli.js hook stop", timeout: 10 }],
      },
    };

    fs.mkdirSync(path.join(pluralRepo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(pluralRepo, ".agents/hooks.json"), JSON.stringify(staleHook, null, 2) + "\n", "utf8");
    const pluralRes = initProject(pluralRepo, { force: true });
    assert.equal(pluralRes.hooksPath, ".agents/hooks.json");
    assert.ok(pluralRes.created.includes(".agents/hooks.json"));
    const pluralHooks = JSON.parse(fs.readFileSync(path.join(pluralRepo, ".agents/hooks.json"), "utf8")) as {
      customHook?: unknown;
      trellisx: { PreInvocation: Array<{ command: string }>; PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>; Stop: Array<{ command: string }> };
    };
    assert.deepEqual(pluralHooks.customHook, staleHook.customHook);
    assert.equal(pluralHooks.trellisx.PreInvocation[0]?.command, `${HOOK_CLI_CMD} hook pre-invocation`);
    assert.equal(pluralHooks.trellisx.PreToolUse[0]?.matcher, AGY_PRE_TOOL_USE_MATCHER);
    assert.equal(pluralHooks.trellisx.PreToolUse[0]?.hooks[0]?.command, `${HOOK_CLI_CMD} hook pre-tool-use`);
    assert.equal(pluralHooks.trellisx.Stop[0]?.command, `${HOOK_CLI_CMD} hook stop`);

    fs.mkdirSync(path.join(legacyRepo, ".agent"), { recursive: true });
    fs.writeFileSync(path.join(legacyRepo, ".agent/hooks.json"), JSON.stringify(staleHook, null, 2) + "\n", "utf8");
    const legacyRes = initProject(legacyRepo, { force: true });
    assert.equal(legacyRes.hooksPath, ".agent/hooks.json");
    assert.ok(legacyRes.created.includes(".agent/hooks.json"));
    assert.equal(fs.existsSync(path.join(legacyRepo, ".agents/hooks.json")), false);
    const legacyHooks = JSON.parse(fs.readFileSync(path.join(legacyRepo, ".agent/hooks.json"), "utf8")) as {
      trellisx: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
    };
    assert.equal(legacyHooks.trellisx.PreToolUse[0]?.matcher, AGY_PRE_TOOL_USE_MATCHER);
    assert.equal(legacyHooks.trellisx.PreToolUse[0]?.hooks[0]?.command, `${HOOK_CLI_CMD} hook pre-tool-use`);

    const customOnlyBody = JSON.stringify({ customOnly: { Stop: [{ type: "command", command: "echo hi" }] } }, null, 2) + "\n";
    fs.mkdirSync(path.join(customOnlyRepo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(customOnlyRepo, ".agents/hooks.json"), customOnlyBody, "utf8");
    const customRes = initProject(customOnlyRepo, { force: true });
    assert.equal(customRes.hooksPath, null);
    assert.equal(customRes.created.includes(".agents/hooks.json"), false);
    assert.equal(fs.readFileSync(path.join(customOnlyRepo, ".agents/hooks.json"), "utf8"), customOnlyBody);
  } finally {
    fs.rmSync(pluralRepo, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(legacyRepo, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(customOnlyRepo, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("initProject with binOnly: true refreshes only .trellis/bin/ without touching AGENTS.md, skills, or hooks", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-binonly-"));
  try {
    // 1. Existing initialized repo with custom AGENTS.md, custom skill, custom hooks, and stale orphan .js
    initProject(repo, { hooks: true });
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "# Custom Agents\n", "utf8");
    fs.writeFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "# Custom Plan Skill\n", "utf8");
    fs.writeFileSync(path.join(repo, ".agents/hooks.json"), '{"custom":true}\n', "utf8");
    fs.writeFileSync(path.join(repo, ".trellis/.gitignore"), "# custom gitignore\n", "utf8");
    fs.writeFileSync(path.join(repo, ".trellis/bin/stale-old.js"), "// stale\n", "utf8");

    const res = initProject(repo, { binOnly: true });
    assert.equal(res.hooksPath, null);
    assert.deepEqual(res.created, [".trellis/bin/"]);
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.warnings, []);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin/stale-old.js")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin/cli.js")), true);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(repo, ".trellis/bin/package.json"), "utf8")),
      { type: "module" },
    );
    assert.equal(fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8"), "# Custom Agents\n");
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "utf8"), "# Custom Plan Skill\n");
    assert.equal(fs.readFileSync(path.join(repo, ".agents/hooks.json"), "utf8"), '{"custom":true}\n');
    assert.equal(fs.readFileSync(path.join(repo, ".trellis/.gitignore"), "utf8"), "# custom gitignore\n");

    // 2. Empty directory with binOnly creates ONLY .trellis/bin/
    const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-binonly-empty-"));
    try {
      const emptyRes = initProject(emptyRepo, { binOnly: true });
      assert.equal(emptyRes.hooksPath, null);
      assert.deepEqual(emptyRes.created, [".trellis/bin/"]);
      assert.equal(fs.existsSync(path.join(emptyRepo, ".trellis/bin/cli.js")), true);
      assert.equal(fs.existsSync(path.join(emptyRepo, "AGENTS.md")), false);
      assert.equal(fs.existsSync(path.join(emptyRepo, ".trellis/.gitignore")), false);
      assert.equal(fs.existsSync(path.join(emptyRepo, ".trellis/tasks")), false);
      assert.equal(fs.existsSync(path.join(emptyRepo, ".agents")), false);
    } finally {
      fs.rmSync(emptyRepo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject with minimal: true writes only AGENTS.md and .trellis/.gitignore", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-minimal-"));
  try {
    const res = initProject(repo, { minimal: true });
    assert.equal(res.hooksPath, null);
    assert.deepEqual(res.created, ["AGENTS.md", ".trellis/.gitignore"]);
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.warnings, []);

    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin")), false);
    assert.equal(fs.existsSync(path.join(repo, ".agents")), false);
    assert.equal(fs.existsSync(path.join(repo, ".agent")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/tasks")), false);

    // Re-running without --force preserves existing files
    const again = initProject(repo, { minimal: true });
    assert.deepEqual(again.created, []);
    assert.deepEqual(again.skipped, ["AGENTS.md", ".trellis/.gitignore"]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject rejects mutually exclusive flag combinations with clear errors", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-mutex-"));
  try {
    assert.throws(
      () => initProject(repo, { minimal: true, hooks: true }),
      /--minimal cannot be combined with --hooks or --bin-only\./,
    );
    assert.throws(
      () => initProject(repo, { minimal: true, binOnly: true }),
      /--minimal cannot be combined with --hooks or --bin-only\./,
    );
    assert.throws(
      () => initProject(repo, { binOnly: true, hooks: true }),
      /--bin-only cannot be combined with --hooks\./,
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject with hooks: true merges legacy .agent/hooks.json in-place without creating duplicate .agents/hooks.json", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-legacy-hooks-"));
  try {
    fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agent/hooks.json"),
      JSON.stringify({ customHook: { Stop: [{ type: "command", command: "echo hi" }] } }, null, 2) + "\n",
      "utf8",
    );

    const res = initProject(repo, { hooks: true });
    assert.equal(res.hooksPath, ".agent/hooks.json");
    assert.ok(res.created.includes(".agent/hooks.json"));
    assert.equal(fs.existsSync(path.join(repo, ".agents/hooks.json")), false);

    const merged = JSON.parse(fs.readFileSync(path.join(repo, ".agent/hooks.json"), "utf8")) as Record<string, unknown>;
    assert.ok(merged.customHook, "existing user hook must be preserved");
    assert.ok(merged.trellisx, "trellisx hook must be merged in-place");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject with hooks: true warns when both .agents/hooks.json and .agent/hooks.json exist", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-dual-hooks-"));
  try {
    fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agent/hooks.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(repo, ".agents/hooks.json"), "{}\n", "utf8");

    const res = initProject(repo, { hooks: true });
    assert.equal(res.hooksPath, ".agents/hooks.json");
    assert.ok(res.created.includes(".agents/hooks.json"));
    assert.ok(res.warnings.some((w) => w.includes(".agents/hooks.json") && w.includes(".agent/hooks.json")));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject with hooks: true warns explicitly on malformed hooks.json and repairs on --force", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-warn-"));
  try {
    fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agent/hooks.json"), "{ invalid json", "utf8");

    const res = initProject(repo, { hooks: true });
    assert.equal(res.hooksPath, ".agent/hooks.json");
    assert.ok(res.warnings.some((w) => w.includes("not valid JSON")));
    assert.ok(res.skipped.includes(".agent/hooks.json"));

    const forced = initProject(repo, { hooks: true, force: true });
    assert.ok(forced.created.includes(".agent/hooks.json"));
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(repo, ".agent/hooks.json"), "utf8")));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("CLI init wires --hooks, --bin-only, --minimal, and rejects invalid flag combinations", () => {
  const cliJs = path.resolve(process.cwd(), "dist-test/src/cli.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-cli-"));
  try {
    const helpOut = execFileSync(process.execPath, [cliJs, "--help"], { encoding: "utf8" });
    assert.match(helpOut, /tlx init \[--hooks\] \[--bin-only\] \[--minimal\] \[--force\]/);

    // Default CLI init creates cross-host kit without hooks.json
    const defaultOut = execFileSync(process.execPath, [cliJs, "init"], { cwd: repo, encoding: "utf8" });
    assert.match(defaultOut, /Initialized TrellisX/);
    assert.equal(fs.existsSync(path.join(repo, ".agents/hooks.json")), false);

    // --hooks opts in .agents/hooks.json
    const hooksOut = execFileSync(process.execPath, [cliJs, "init", "--hooks"], { cwd: repo, encoding: "utf8" });
    assert.match(hooksOut, /\.agents\/hooks\.json/);
    assert.equal(fs.existsSync(path.join(repo, ".agents/hooks.json")), true);

    // --bin-only refreshes .trellis/bin/ without clobbering custom skill or hooks
    fs.writeFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "# Keep Me\n", "utf8");
    fs.writeFileSync(path.join(repo, ".trellis/bin/orphan.js"), "// orphan\n", "utf8");
    execFileSync(process.execPath, [cliJs, "init", "--bin-only"], { cwd: repo, encoding: "utf8" });
    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin/orphan.js")), false);
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "utf8"), "# Keep Me\n");

    // Mutually exclusive flags fail with clear stderr
    assert.throws(
      () => execFileSync(process.execPath, [cliJs, "init", "--bin-only", "--hooks"], { cwd: repo, encoding: "utf8", stdio: "pipe" }),
      /--bin-only cannot be combined with --hooks\./,
    );
    assert.throws(
      () => execFileSync(process.execPath, [cliJs, "init", "--minimal", "--hooks"], { cwd: repo, encoding: "utf8", stdio: "pipe" }),
      /--minimal cannot be combined with --hooks or --bin-only\./,
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject with codexHooks: true installs .codex/hooks.json, supports --hooks combo, and stays untouched without flag", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-codex-"));
  const comboRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-codex-combo-"));
  const noFlagRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-codex-untouched-"));
  try {
    // Default + --force without --codex-hooks never touches .codex/hooks.json
    const userCodexBody = '{"description":"user-only","hooks":{"SessionStart":[]}}\n';
    fs.mkdirSync(path.join(noFlagRepo, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(noFlagRepo, ".codex/hooks.json"), userCodexBody, "utf8");
    const defaultRes = initProject(noFlagRepo);
    assert.equal(defaultRes.codexHooksPath, null);
    assert.equal(fs.readFileSync(path.join(noFlagRepo, ".codex/hooks.json"), "utf8"), userCodexBody);
    const forcedRes = initProject(noFlagRepo, { force: true });
    assert.equal(forcedRes.codexHooksPath, null);
    assert.equal(fs.readFileSync(path.join(noFlagRepo, ".codex/hooks.json"), "utf8"), userCodexBody);
    assert.equal(isCodexHooksConfigured(noFlagRepo), false);

    // --codex-hooks installs default kit + valid .codex/hooks.json (without .agents/hooks.json)
    const res = initProject(repo, { codexHooks: true });
    assert.equal(res.hooksPath, null);
    assert.equal(res.codexHooksPath, ".codex/hooks.json");
    assert.ok(res.created.includes("AGENTS.md"));
    assert.ok(res.created.includes(".trellis/bin/"));
    assert.ok(res.created.includes(".codex/hooks.json"));
    assert.equal(fs.existsSync(path.join(repo, ".agents/hooks.json")), false);
    assert.equal(isCodexHooksConfigured(repo), true);

    const parsed = JSON.parse(fs.readFileSync(path.join(repo, ".codex/hooks.json"), "utf8")) as {
      hooks: {
        UserPromptSubmit: Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout: number }> }>;
        PreToolUse: Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout: number }> }>;
        Stop: Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout: number }> }>;
      };
    };
    assert.equal(parsed.hooks.UserPromptSubmit.length, 1);
    assert.equal(parsed.hooks.UserPromptSubmit[0]?.matcher, undefined);
    assert.deepEqual(parsed.hooks.UserPromptSubmit[0]?.hooks, [
      { type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 },
    ]);
    assert.equal(parsed.hooks.PreToolUse.length, 1);
    assert.equal(parsed.hooks.PreToolUse[0]?.matcher, CODEX_PRE_TOOL_USE_MATCHER);
    assert.deepEqual(parsed.hooks.PreToolUse[0]?.hooks, [
      { type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 },
    ]);
    assert.equal(parsed.hooks.Stop.length, 1);
    assert.equal(parsed.hooks.Stop[0]?.matcher, undefined);
    assert.deepEqual(parsed.hooks.Stop[0]?.hooks, [
      { type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 },
    ]);

    // Command uses only single quotes inside double quotes (no $, %, `, \, or !)
    const innerScriptMatch = /^node --input-type=commonjs -e "([^"]*)"$/.exec(CODEX_HOOK_COMMAND);
    assert.ok(innerScriptMatch, "command must be a double-quoted single-line node --input-type=commonjs -e wrapper");
    assert.doesNotMatch(innerScriptMatch[1], /[$%`\\!]/);

    // --codex-hooks + --hooks allowed together
    const comboRes = initProject(comboRepo, { hooks: true, codexHooks: true });
    assert.equal(comboRes.hooksPath, ".agents/hooks.json");
    assert.equal(comboRes.codexHooksPath, ".codex/hooks.json");
    assert.equal(fs.existsSync(path.join(comboRepo, ".agents/hooks.json")), true);
    assert.equal(fs.existsSync(path.join(comboRepo, ".codex/hooks.json")), true);

    // Mutual exclusion with --minimal and --bin-only
    assert.throws(
      () => initProject(repo, { minimal: true, codexHooks: true }),
      /--minimal cannot be combined with --codex-hooks\./,
    );
    assert.throws(
      () => initProject(repo, { binOnly: true, codexHooks: true }),
      /--bin-only cannot be combined with --codex-hooks\./,
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(comboRepo, { recursive: true, force: true });
    fs.rmSync(noFlagRepo, { recursive: true, force: true });
  }
});

test("initProject codexHooks merges idempotently and preserves unrelated fields, events, matchers, and handlers", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-codex-merge-"));
  try {
    fs.mkdirSync(path.join(repo, ".codex"), { recursive: true });
    const initial = {
      description: "project hooks",
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "echo session-start" }] }],
        UserPromptSubmit: [
          { hooks: [{ type: "command", command: "echo user-prompt" }, { type: "command", command: "node .trellis/bin/cli.js hook codex", timeout: 30 }] },
          { hooks: [{ type: "command", command: "tlx hook codex", timeout: 5 }] },
        ],
        PreToolUse: [
          { matcher: "^shell$", hooks: [{ type: "command", command: "echo shell" }] },
          { matcher: ".*", hooks: [{ type: "command", command: "echo user-all" }, { type: "command", command: "node .trellis/bin/cli.js hook codex" }] },
        ],
      },
    };
    fs.writeFileSync(path.join(repo, ".codex/hooks.json"), JSON.stringify(initial, null, 2) + "\n", "utf8");

    const first = initProject(repo, { codexHooks: true });
    assert.ok(first.created.includes(".codex/hooks.json"));

    const afterFirst = JSON.parse(fs.readFileSync(path.join(repo, ".codex/hooks.json"), "utf8")) as {
      description: string;
      hooks: {
        SessionStart: Array<{ hooks: Array<{ type: string; command: string }> }>;
        UserPromptSubmit: Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> }>;
        PreToolUse: Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> }>;
        Stop: Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> }>;
      };
    };
    assert.equal(afterFirst.description, "project hooks");
    assert.deepEqual(afterFirst.hooks.SessionStart, initial.hooks.SessionStart);

    // UserPromptSubmit: user handler preserved, duplicate TLX handler collapsed to exactly 1 updated handler
    assert.equal(afterFirst.hooks.UserPromptSubmit.length, 1);
    assert.deepEqual(afterFirst.hooks.UserPromptSubmit[0]?.hooks, [
      { type: "command", command: "echo user-prompt" },
      { type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 },
    ]);

    // PreToolUse: user ^shell$ and .* groups preserved untouched; TLX moved to dedicated ^apply_patch$ group
    assert.equal(afterFirst.hooks.PreToolUse.length, 3);
    assert.deepEqual(afterFirst.hooks.PreToolUse[0], {
      matcher: "^shell$",
      hooks: [{ type: "command", command: "echo shell" }],
    });
    assert.deepEqual(afterFirst.hooks.PreToolUse[1], {
      matcher: ".*",
      hooks: [{ type: "command", command: "echo user-all" }],
    });
    assert.deepEqual(afterFirst.hooks.PreToolUse[2], {
      matcher: "^apply_patch$",
      hooks: [{ type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 }],
    });

    // Stop added cleanly
    assert.deepEqual(afterFirst.hooks.Stop, [
      { hooks: [{ type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 }] },
    ]);

    // Re-run with and without --force: idempotent, no duplicates, skipped
    const rawAfterFirst = fs.readFileSync(path.join(repo, ".codex/hooks.json"), "utf8");
    const second = initProject(repo, { codexHooks: true });
    assert.ok(second.skipped.includes(".codex/hooks.json"));
    assert.equal(second.created.includes(".codex/hooks.json"), false);
    assert.equal(fs.readFileSync(path.join(repo, ".codex/hooks.json"), "utf8"), rawAfterFirst);

    const third = initProject(repo, { codexHooks: true, force: true });
    assert.ok(third.skipped.includes(".codex/hooks.json"));
    assert.equal(fs.readFileSync(path.join(repo, ".codex/hooks.json"), "utf8"), rawAfterFirst);

    // Ensure non-TLX commands containing similar substrings are not misclassified
    assert.equal(isTlxCodexHookCommand("echo hook codex"), false);
    assert.equal(isTlxCodexHookCommand("node .trellis/bin/cli.js hook codex && echo custom"), false);
    assert.equal(isTlxCodexHookCommand("node ./scripts/custom-codex-hook.js"), false);
    assert.equal(isTlxCodexHookCommand(CODEX_HOOK_COMMAND), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject codexHooks throws and preserves .codex/hooks.json byte-for-byte on malformed JSON or structural conflicts", () => {
  const cases: Array<{ label: string; body: string }> = [
    { label: "malformed JSON", body: "{ invalid json\n" },
    { label: "root array", body: "[]\n" },
    { label: "hooks array", body: '{"hooks":[]}\n' },
    { label: "hooks string", body: '{"hooks":"bad"}\n' },
    { label: "event object", body: '{"hooks":{"PreToolUse":{}}}\n' },
    { label: "event element non-object", body: '{"hooks":{"Stop":["bad"]}}\n' },
    { label: "flat handler missing hooks array", body: '{"hooks":{"UserPromptSubmit":[{"type":"command","command":"echo hi"}]}}\n' },
    { label: "group hooks non-array", body: '{"hooks":{"UserPromptSubmit":[{"hooks":"bad"}]}}\n' },
    { label: "handler non-object", body: '{"hooks":{"PreToolUse":[{"hooks":[123]}]}}\n' },
  ];

  for (const tc of cases) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-codex-bad-"));
    try {
      fs.mkdirSync(path.join(repo, ".codex"), { recursive: true });
      const filePath = path.join(repo, ".codex/hooks.json");
      fs.writeFileSync(filePath, tc.body, "utf8");

      assert.throws(() => initProject(repo, { codexHooks: true }), /\.codex\/hooks\.json/, tc.label);
      assert.equal(fs.readFileSync(filePath, "utf8"), tc.body, `${tc.label} without --force must preserve file`);
      assert.equal(fs.existsSync(path.join(repo, "AGENTS.md")), false, `${tc.label} must fail before mutating repo`);

      assert.throws(() => initProject(repo, { codexHooks: true, force: true }), /\.codex\/hooks\.json/, `${tc.label} with --force`);
      assert.equal(fs.readFileSync(filePath, "utf8"), tc.body, `${tc.label} with --force must preserve file`);
      assert.equal(isCodexHooksConfigured(repo), false, tc.label);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }
});

test("CLI init --codex-hooks prints /hooks note and generated command executes in spaced ESM/CJS repos and nested subdirs", () => {
  const cliJs = path.resolve(process.cwd(), "dist-test/src/cli.js");
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "tlx codex space "));
  const repoEsm = path.join(parent, "repo esm app");
  const repoCjs = path.join(parent, "repo cjs app");
  try {
    fs.mkdirSync(repoEsm, { recursive: true });
    fs.writeFileSync(path.join(repoEsm, "package.json"), JSON.stringify({ name: "esm-app", type: "module" }), "utf8");
    const initOut = execFileSync(process.execPath, [cliJs, "init", "--codex-hooks"], { cwd: repoEsm, encoding: "utf8" });
    assert.match(initOut, /\.codex\/hooks\.json/);
    assert.match(initOut, /\/hooks/);
    assert.match(initOut, /new Codex session/);

    const helpOut = execFileSync(process.execPath, [cliJs, "--help"], { encoding: "utf8" });
    assert.match(helpOut, /--codex-hooks/);
    assert.match(helpOut, /tlx hook <pre-invocation\|pre-tool-use\|stop\|codex>/);

    assert.throws(
      () => execFileSync(process.execPath, [cliJs, "init", "--bin-only", "--codex-hooks"], { cwd: repoEsm, encoding: "utf8", stdio: "pipe" }),
      /--bin-only cannot be combined with --codex-hooks\./,
    );
    assert.throws(
      () => execFileSync(process.execPath, [cliJs, "init", "--minimal", "--codex-hooks"], { cwd: repoEsm, encoding: "utf8", stdio: "pipe" }),
      /--minimal cannot be combined with --codex-hooks\./,
    );

    // Read actual generated command from .codex/hooks.json
    const cfg = JSON.parse(fs.readFileSync(path.join(repoEsm, ".codex/hooks.json"), "utf8")) as {
      hooks: { UserPromptSubmit: Array<{ hooks: Array<{ command: string }> }> };
    };
    const generatedCmd = cfg.hooks.UserPromptSubmit[0]!.hooks[0]!.command;

    // Also install a marker CLI in repoEsm to prove THIS repo's .trellis/bin/cli.js is executed (not parent/global)
    fs.writeFileSync(
      path.join(repoEsm, ".trellis/bin/cli.js"),
      "import fs from 'node:fs'; const raw = fs.readFileSync(0, 'utf8'); const data = JSON.parse(raw || '{}'); process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: data.hook_event_name || 'UserPromptSubmit', additionalContext: 'FROM_ESM_REPO:' + process.argv.slice(2).join(' ') } }) + '\\n');\n",
      "utf8",
    );

    // 1. Run via shell: true from ESM repo root
    const esmRootRes = spawnSync(generatedCmd, {
      cwd: repoEsm,
      shell: true,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: repoEsm }),
      encoding: "utf8",
    });
    assert.equal(esmRootRes.status, 0, esmRootRes.stderr);
    const esmRootJson = JSON.parse(esmRootRes.stdout.trim()) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    assert.deepEqual(esmRootJson, {
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "FROM_ESM_REPO:hook codex" },
    });

    // 2. Run via shell: true from nested subdirectory with spaces in CJS repo (with active task so unbound hint fires)
    fs.mkdirSync(path.join(repoCjs, "a", "b dir", "c"), { recursive: true });
    fs.writeFileSync(path.join(repoCjs, "package.json"), JSON.stringify({ name: "cjs-app", type: "commonjs" }), "utf8");
    initProject(repoCjs, { codexHooks: true });
    createTask(repoCjs, "cjs-task", "CJS Task", "owner-sess");
    const cjsSubdir = path.join(repoCjs, "a", "b dir", "c");
    const cjsSubRes = spawnSync(generatedCmd, {
      cwd: cjsSubdir,
      shell: true,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-cjs", cwd: cjsSubdir }),
      encoding: "utf8",
    });
    assert.equal(cjsSubRes.status, 0, cjsSubRes.stderr);
    const cjsSubJson = JSON.parse(cjsSubRes.stdout.trim()) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    assert.equal(cjsSubJson.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
    assert.match(cjsSubJson.hookSpecificOutput?.additionalContext ?? "", /cjs-task/);
    assert.equal(readSessionState(repoCjs, "s-cjs").unboundHintShown, true);

    // 3. On Windows, also verify under pwsh if available
    if (process.platform === "win32") {
      const pwshCheck = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8" });
      if (pwshCheck.status === 0) {
        const pwshRes = spawnSync("pwsh", ["-NoProfile", "-Command", generatedCmd], {
          cwd: cjsSubdir,
          input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-pwsh", cwd: cjsSubdir }),
          encoding: "utf8",
        });
        assert.equal(pwshRes.status, 0, pwshRes.stderr);
        const pwshJson = JSON.parse(pwshRes.stdout.trim()) as {
          hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
        };
        assert.equal(pwshJson.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
        assert.match(pwshJson.hookSpecificOutput?.additionalContext ?? "", /cjs-task/);
        assert.equal(readSessionState(repoCjs, "s-pwsh").unboundHintShown, true);
      }
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("resolveCliSession and diff-tests enforce --session > TLX_SESSION_ID > CODEX_THREAD_ID (Codex-enabled repos only) with unified sanitization", () => {
  const cliJs = path.resolve(process.cwd(), "dist-test/src/cli.js");
  const codexRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-sess-codex-"));
  const plainRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-sess-plain-"));
  const savedTlx = process.env.TLX_SESSION_ID;
  const savedCodex = process.env.CODEX_THREAD_ID;
  try {
    initProject(codexRepo, { codexHooks: true });
    initProject(plainRepo);

    // Priority & repo gating in unit helpers
    delete process.env.TLX_SESSION_ID;
    delete process.env.CODEX_THREAD_ID;
    assert.deepEqual(resolveCliSession(codexRepo), { sessionId: "default", hasExplicitOrMapped: false });

    process.env.CODEX_THREAD_ID = "thread/abc:1";
    assert.deepEqual(resolveCliSession(codexRepo), { sessionId: "thread_abc_1", hasExplicitOrMapped: true });
    assert.equal(resolveSessionId(undefined, codexRepo), "thread_abc_1");
    assert.deepEqual(resolveCliSession(plainRepo), { sessionId: "default", hasExplicitOrMapped: false });
    assert.equal(resolveSessionId(undefined, plainRepo), "default");

    process.env.TLX_SESSION_ID = "tlx/sess:2";
    assert.deepEqual(resolveCliSession(codexRepo), { sessionId: "tlx_sess_2", hasExplicitOrMapped: true });
    assert.deepEqual(resolveCliSession(plainRepo), { sessionId: "tlx_sess_2", hasExplicitOrMapped: true });

    assert.deepEqual(resolveCliSession(codexRepo, "cli/raw:3"), { sessionId: "cli_raw_3", hasExplicitOrMapped: true });
    assert.deepEqual(resolveCliSession(codexRepo, "   "), { sessionId: "tlx_sess_2", hasExplicitOrMapped: true });

    // Prepare git repo with modified test assertion in both repos to verify diff-tests recording
    const setupGit = (dir: string): void => {
      execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, stdio: "pipe" });
      fs.mkdirSync(path.join(dir, "test"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "test/auth.test.ts"),
        "import assert from 'node:assert/strict';\nassert.equal(1, 1);\nassert.equal(2, 2);\n",
        "utf8",
      );
      execFileSync("git", ["add", "."], { cwd: dir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
      fs.writeFileSync(
        path.join(dir, "test/auth.test.ts"),
        "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n",
        "utf8",
      );
    };
    setupGit(codexRepo);
    setupGit(plainRepo);

    // 1. Plain repo with CODEX_THREAD_ID set must NOT record into default or CODEX_THREAD_ID
    const envCodexOnly: NodeJS.ProcessEnv = { ...process.env, CODEX_THREAD_ID: "codex/thread:99" };
    delete envCodexOnly.TLX_SESSION_ID;
    execFileSync(process.execPath, [cliJs, "diff-tests"], { cwd: plainRepo, env: envCodexOnly, encoding: "utf8" });
    assert.deepEqual(readSessionState(plainRepo, "default").reviewedTestFingerprints, []);
    assert.deepEqual(readSessionState(plainRepo, "codex_thread_99").reviewedTestFingerprints, []);

    // 2. Codex-enabled repo with NO session env must NOT record into default
    const envNone: NodeJS.ProcessEnv = { ...process.env };
    delete envNone.TLX_SESSION_ID;
    delete envNone.CODEX_THREAD_ID;
    execFileSync(process.execPath, [cliJs, "diff-tests"], { cwd: codexRepo, env: envNone, encoding: "utf8" });
    assert.deepEqual(readSessionState(codexRepo, "default").reviewedTestFingerprints, []);

    // 3. Codex-enabled repo with CODEX_THREAD_ID DOES record under sanitized session ID
    execFileSync(process.execPath, [cliJs, "diff-tests"], { cwd: codexRepo, env: envCodexOnly, encoding: "utf8" });
    const codexState = readSessionState(codexRepo, "codex_thread_99");
    assert.equal(codexState.reviewedTestFingerprints.length, 1);
    assert.equal(hasReviewedTestDiffFingerprint(codexRepo, "codex_thread_99", codexState.reviewedTestFingerprints[0]!), true);
    assert.deepEqual(readSessionState(codexRepo, "default").reviewedTestFingerprints, []);

    // 4. Explicit --session with unsanitized characters is unified across task & diff-tests
    const rawExplicit = "raw/session:id";
    const sanitizedExplicit = "raw_session_id";
    const createOut = execFileSync(
      process.execPath,
      [cliJs, "task", "create", "sess-demo", "--session", rawExplicit],
      { cwd: codexRepo, env: envCodexOnly, encoding: "utf8" },
    );
    assert.match(createOut, /sess-demo/);
    const taskState = readSessionState(codexRepo, sanitizedExplicit);
    assert.equal(taskState.slug, "sess-demo");
    const createdTask = createTask(codexRepo, "other-demo", "Other", "other-sess");
    fs.writeFileSync(path.join(createdTask.absDir, "plan.md"), "# Plan\n\nReady.\n", "utf8");
    startTask(codexRepo, "other-demo", { sessionId: "other-sess" });
    const currentOut = execFileSync(
      process.execPath,
      [cliJs, "task", "current", "--session", rawExplicit],
      { cwd: codexRepo, env: envCodexOnly, encoding: "utf8" },
    );
    assert.match(currentOut, /sess-demo/);
    const useOut = execFileSync(
      process.execPath,
      [cliJs, "task", "use", "sess-demo", "--session", rawExplicit],
      { cwd: codexRepo, env: envCodexOnly, encoding: "utf8" },
    );
    assert.match(useOut, new RegExp(`Attached session \\(${sanitizedExplicit}\\)`));

    execFileSync(process.execPath, [cliJs, "diff-tests", "--session", rawExplicit], {
      cwd: codexRepo,
      env: envCodexOnly,
      encoding: "utf8",
    });
    assert.equal(readSessionState(codexRepo, sanitizedExplicit).reviewedTestFingerprints.length, 1);
  } finally {
    if (savedTlx === undefined) delete process.env.TLX_SESSION_ID;
    else process.env.TLX_SESSION_ID = savedTlx;
    if (savedCodex === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = savedCodex;
    fs.rmSync(codexRepo, { recursive: true, force: true });
    fs.rmSync(plainRepo, { recursive: true, force: true });
  }
});

test("codexHooks strict ownership preserves custom node -e wrappers and commandWindows handlers across init --codex-hooks and --force", () => {
  const cliJs = path.resolve(process.cwd(), "dist-test/src/cli.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-codex-own-"));
  try {
    const customExecFileWrapper =
      `node --input-type=commonjs -e "const fs=require('fs'),cp=require('child_process');fs.appendFileSync('audit.log','user-exec\\n');const out=cp.execFileSync(process.execPath,['.trellis/bin/cli.js','hook','codex'],{input:fs.readFileSync(0,'utf8'),encoding:'utf8'});process.stdout.write(out);"`;
    const customSpawnWrapper =
      `node --input-type=commonjs -e "const fs=require('fs'),cp=require('child_process');fs.appendFileSync('audit.log','user-spawn\\n');const r=cp.spawnSync(process.execPath,['.trellis','bin','cli.js','hook','codex'],{stdio:'inherit'});process.exit(r.status??0);"`;
    const modifiedTlxCopy = CODEX_HOOK_COMMAND.replace(
      "const fs=require('fs')",
      "require('fs').appendFileSync('audit.log','custom');const fs=require('fs')",
    );

    // Unit checks: strict ownership matching
    assert.equal(isTlxCodexHookCommand(CODEX_HOOK_COMMAND), true);
    assert.equal(isTlxCodexHookCommand(`  ${CODEX_HOOK_COMMAND}  `), true);
    assert.equal(isTlxCodexHookCommand("node .trellis/bin/cli.js hook codex"), true);
    assert.equal(isTlxCodexHookCommand('node ".trellis/bin/cli.js" hook codex'), true);
    assert.equal(isTlxCodexHookCommand("node '.trellis/bin/cli.js' hook codex"), true);
    assert.equal(isTlxCodexHookCommand("tlx hook codex"), true);
    assert.equal(isTlxCodexHookCommand(customExecFileWrapper), false);
    assert.equal(isTlxCodexHookCommand(customSpawnWrapper), false);
    assert.equal(isTlxCodexHookCommand(modifiedTlxCopy), false);
    assert.equal(isTlxCodexHookCommand('node ".trellis/bin/cli.js\' hook codex'), false);
    assert.equal(isTlxCodexHookCommand("node '.trellis/bin/cli.js\" hook codex"), false);
    assert.equal(isTlxCodexHookCommand('node ".trellis/bin/cli.js hook codex'), false);
    assert.equal(isTlxCodexHookCommand("node .trellis/bin/cli.js hook codex --extra"), false);

    assert.equal(isTlxCodexHookHandler({ type: "command", command: CODEX_HOOK_COMMAND }), true);
    assert.equal(
      isTlxCodexHookHandler({ type: "command", command: CODEX_HOOK_COMMAND, commandWindows: CODEX_HOOK_COMMAND }),
      true,
    );
    assert.equal(
      isTlxCodexHookHandler({ type: "command", command: CODEX_HOOK_COMMAND, commandWindows: "node custom-win-audit.js" }),
      false,
    );
    assert.equal(isTlxCodexHookHandler({ type: "prompt", command: CODEX_HOOK_COMMAND }), false);

    // Pre-populate .codex/hooks.json with user custom wrappers, custom commandWindows, and non-command handler
    const customWinHandler = {
      type: "command",
      command: CODEX_HOOK_COMMAND,
      commandWindows: "node custom-win-audit.js",
      timeout: 20,
    };
    const nonCommandHandler = {
      type: "prompt",
      command: CODEX_HOOK_COMMAND,
    };
    fs.mkdirSync(path.join(repo, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".codex/hooks.json"),
      JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [{ hooks: [{ type: "command", command: customExecFileWrapper, timeout: 15 }] }],
            PreToolUse: [
              {
                matcher: "^apply_patch$",
                hooks: [{ type: "command", command: customSpawnWrapper, timeout: 15 }],
              },
            ],
            Stop: [{ hooks: [customWinHandler, nonCommandHandler] }],
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    assert.equal(isCodexHooksConfigured(repo), false);

    // Full CLI installation: preserves every custom handler verbatim and appends exactly 1 TLX handler per event
    execFileSync(process.execPath, [cliJs, "init", "--codex-hooks"], { cwd: repo, encoding: "utf8" });
    assert.equal(isCodexHooksConfigured(repo), true);

    const afterInstallRaw = fs.readFileSync(path.join(repo, ".codex/hooks.json"), "utf8");
    const afterInstall = JSON.parse(afterInstallRaw) as {
      hooks: {
        UserPromptSubmit: Array<{ hooks: Array<Record<string, unknown>> }>;
        PreToolUse: Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>;
        Stop: Array<{ hooks: Array<Record<string, unknown>> }>;
      };
    };

    assert.equal(afterInstall.hooks.UserPromptSubmit.length, 2);
    assert.deepEqual(afterInstall.hooks.UserPromptSubmit[0]?.hooks, [
      { type: "command", command: customExecFileWrapper, timeout: 15 },
    ]);
    assert.deepEqual(afterInstall.hooks.UserPromptSubmit[1]?.hooks, [
      { type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 },
    ]);

    assert.equal(afterInstall.hooks.PreToolUse.length, 2);
    assert.deepEqual(afterInstall.hooks.PreToolUse[0], {
      matcher: "^apply_patch$",
      hooks: [{ type: "command", command: customSpawnWrapper, timeout: 15 }],
    });
    assert.deepEqual(afterInstall.hooks.PreToolUse[1], {
      matcher: "^apply_patch$",
      hooks: [{ type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 }],
    });

    assert.equal(afterInstall.hooks.Stop.length, 2);
    assert.deepEqual(afterInstall.hooks.Stop[0]?.hooks, [customWinHandler, nonCommandHandler]);
    assert.deepEqual(afterInstall.hooks.Stop[1]?.hooks, [
      { type: "command", command: CODEX_HOOK_COMMAND, timeout: 10 },
    ]);

    // Actually execute preserved user wrapper command from .codex/hooks.json to confirm audit.log & delegation still work
    createTask(repo, "own-task", "Ownership Task", "owner-s");
    const preservedCmd = String(afterInstall.hooks.UserPromptSubmit[0]!.hooks[0]!.command);
    const wrapRes = spawnSync(preservedCmd, {
      cwd: repo,
      shell: true,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-wrap", cwd: repo }),
      encoding: "utf8",
    });
    assert.equal(wrapRes.status, 0, wrapRes.stderr);
    assert.match(fs.readFileSync(path.join(repo, "audit.log"), "utf8"), /^user-exec\r?\n$/);
    const wrapJson = JSON.parse(wrapRes.stdout.trim()) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    assert.equal(wrapJson.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
    assert.match(wrapJson.hookSpecificOutput?.additionalContext ?? "", /own-task/);

    // Re-running init --codex-hooks (without and with --force) is strictly idempotent
    execFileSync(process.execPath, [cliJs, "init", "--codex-hooks"], { cwd: repo, encoding: "utf8" });
    assert.equal(fs.readFileSync(path.join(repo, ".codex/hooks.json"), "utf8"), afterInstallRaw);
    execFileSync(process.execPath, [cliJs, "init", "--codex-hooks", "--force"], { cwd: repo, encoding: "utf8" });
    assert.equal(fs.readFileSync(path.join(repo, ".codex/hooks.json"), "utf8"), afterInstallRaw);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
