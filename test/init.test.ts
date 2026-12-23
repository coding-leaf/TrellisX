import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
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

    const startOut = execFileSync(
      process.execPath,
      [".trellis/bin/cli.js", "task", "start", "demo-task"],
      { cwd: repo, encoding: "utf8" },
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
    assert.doesNotMatch(refreshedPlanSkill, /收到下一轮批准/);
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
    assert.match(refreshedVerifySkill, /tlx-distill/);
    const refreshedDistillSkill = fs.readFileSync(path.join(repo, ".agents/skills/tlx-distill/SKILL.md"), "utf8");
    assert.match(refreshedDistillSkill, /watch: \[\]/);
    assert.match(refreshedDistillSkill, /弃选原因与重评前提/);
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
