import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
import { readSessionState, recordReviewedTestDiffFingerprint, recordStopFingerprint, sessionFilePath } from "../src/core/session.js";
import { ackSpec } from "../src/core/spec.js";
import { archiveTask, createTask, startTask, useTask } from "../src/core/task.js";
import {
  handlePreInvocation, handlePreToolUse, handleStop, recordCliReviewedTestDiff,
  resolveHookRepoRoot, resolveWorkspaceRepoRoots, rewriteSessionCommand, runAgyHook,
  type AgyHookInput,
} from "../src/hooks/agy.js";

function makeRepo(withGit = false): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-hook-test-"));
  if (withGit) {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  }
  initProject(dir);
  return dir;
}

const toolUse = (repo: string, conversationId: string, name: string, args: Record<string, unknown>) =>
  handlePreToolUse(repo, { conversationId, cwd: repo, toolCall: { name, args } });

const stopOf = (repo: string, conversationId: string, extra: Partial<AgyHookInput> = {}) =>
  handleStop(repo, { conversationId, cwd: repo, terminationReason: "NO_TOOL_CALL", ...extra });

test("PreInvocation: unbound 1-line hint once, bound status injection, same-input dedup, re-inject on new input or state change, legacy JSON", () => {
  const repo = makeRepo(true);
  try {
    createTask(repo, "checkout-fix", "Fix checkout", "sess-A");
    createTask(repo, "teammate-task", "Teammate", "sess-Z", "other-dev");

    // Unbound session gets current user's active tasks ONCE, never other users' tasks
    const hintMsg = handlePreInvocation(repo, { conversationId: "sess-B", cwd: repo, lastUserInput: "q1" }).injectSteps?.[0]?.systemMessage.systemMessage || "";
    assert.match(hintMsg, /checkout-fix \(planning\)/);
    assert.doesNotMatch(hintMsg, /teammate-task/);
    assert.match(hintMsg, /node \.trellis\/bin\/cli\.js task use/);
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-B", cwd: repo, lastUserInput: "q2" }), {});

    // Bound planning task injects concise status once per input fingerprint (no "in next turn" wording)
    const planMsg = handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "draft plan" }).injectSteps?.[0]?.systemMessage.systemMessage || "";
    assert.match(planMsg, /task=checkout-fix/);
    assert.match(planMsg, /status=planning/);
    assert.match(planMsg, /task start checkout-fix/);
    assert.doesNotMatch(planMsg, /in next turn/i);

    for (let i = 0; i < 4; i += 1) {
      assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "draft plan" }), {});
    }

    // New user input re-injects once; repeated loop dedups again
    assert.match(handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "revise" }).injectSteps?.[0]?.systemMessage.systemMessage || "", /status=planning/);
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "revise" }), {});

    // State transition (planning -> building) re-injects even with identical input
    const taskDir = path.join(repo, readSessionState(repo, "sess-A").taskDir!);
    fs.writeFileSync(path.join(taskDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "checkout-fix", { sessionId: "sess-A" });
    assert.match(handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "revise" }).injectSteps?.[0]?.systemMessage.systemMessage || "", /status=building/);
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "revise" }), {});
    const buildingPointerMsg =
      handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "start coding" }).injectSteps?.[0]?.systemMessage.systemMessage || "";
    assert.match(buildingPointerMsg, /implement per plan\.md \(tlx-build\) -> read-only tlx-verify/);
    assert.equal(buildingPointerMsg.split("\n").length, 2);

    // Archive clears stale signature
    archiveTask(repo, "checkout-fix", "sess-A");
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, null);
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "done" }), {});

    // Legacy session JSON with deleted turn-counting fields is tolerated and fingerprint caps at 20
    const legacyPath = sessionFilePath(repo, "legacy-sess");
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(legacyPath, JSON.stringify({ sessionId: "legacy-sess", turnSeq: 5, freeCycleStartTurn: 2, planWrittenTurn: 1, slug: "old" }), "utf8");
    const parsed = readSessionState(repo, "legacy-sess");
    assert.equal(parsed.slug, "old");
    assert.equal(parsed.touched, false);
    assert.deepEqual(parsed.stopFingerprints, []);
    assert.equal("turnSeq" in parsed, false);

    for (let i = 0; i < 25; i += 1) {
      recordStopFingerprint(repo, "legacy-sess", `stop-${i}`);
      recordReviewedTestDiffFingerprint(repo, "legacy-sess", `rev-${i}`);
    }
    const capped = readSessionState(repo, "legacy-sess");
    assert.equal(capped.stopFingerprints.length, 20);
    assert.equal(capped.stopFingerprints[0], "stop-5");
    assert.equal(capped.reviewedTestFingerprints.length, 20);
    assert.equal(capped.reviewedTestFingerprints[0], "rev-5");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("PreToolUse: planning guards only in-repo code file writes, never blocks shell commands, and bridges TLX_SESSION_ID", () => {
  const repo = makeRepo(false);
  const outsideFile = path.join(os.tmpdir(), `tlx-outside-${Date.now()}.txt`);
  try {
    const created = createTask(repo, "plan-guard", "Plan Guard", "sess-plan");

    for (const [name, args] of [
      ["edit_file", { Path: path.join(repo, "src/app.ts") }],
      ["write_file", { file_path: "src/relative.ts" }],
      ["replace_file_content", { TargetFile: path.join(repo, ".trellis/spec/auth.md") }],
    ] as const) {
      const res = toolUse(repo, "sess-plan", name, { ...args });
      assert.equal(res.decision, "deny");
      assert.match(res.reason || "", /planning phase/);
      assert.match(res.reason || "", /node \.trellis\/bin\/cli\.js task start plan-guard/);
    }
    assert.equal(readSessionState(repo, "sess-plan").touched, false);

    // Allowed during planning: active.relDir/**, .trellis/.runtime/**, out-of-repo, pathless tools, non-write tools, readonly swarm
    for (const [name, args] of [
      ["write_file", { Path: path.join(created.absDir, "plan.md") }],
      ["write_file", { Path: path.join(repo, ".trellis/.runtime/tmp.json") }],
      ["write_file", { Path: outsideFile }],
      ["edit_file", {}],
      ["read_file", { Path: path.join(repo, "src/app.ts") }],
      ["swarm", { action: "status" }],
    ] as const) {
      assert.equal(toolUse(repo, "sess-plan", name, { ...args }).decision, "allow");
    }
    assert.equal(readSessionState(repo, "sess-plan").touched, false);

    // NEVER denies shell commands (even sed -i / redirects during planning)
    for (const cmd of ["sed -i 's/a/b/' src/app.ts", "echo hi > src/app.ts", "git apply patch.diff"]) {
      const res = toolUse(repo, "sess-plan", "run_command", { CommandLine: cmd });
      assert.equal(res.decision, "allow");
      assert.equal(res.overwrite, undefined);
    }

    // Unbound & building writes allowed; touched set only for in-repo non-.trellis files
    assert.equal(toolUse(repo, "sess-free", "write_file", { Path: path.join(repo, ".trellis/spec/a.md") }).decision, "allow");
    assert.equal(readSessionState(repo, "sess-free").touched, false);
    assert.equal(toolUse(repo, "sess-free", "multi_replace_file_content", { TargetFile: path.join(repo, "src/app.ts") }).decision, "allow");
    assert.equal(readSessionState(repo, "sess-free").touched, true);

    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "plan-guard", { sessionId: "sess-plan" });
    assert.equal(toolUse(repo, "sess-plan", "edit_file", { Path: path.join(repo, "src/app.ts") }).decision, "allow");
    assert.equal(readSessionState(repo, "sess-plan").touched, true);

    // TLX_SESSION_ID bridging for tlx, .trellis/bin/cli.js (POSIX & Win), dist/cli.js; no double-inject or false match
    for (const [key, cmd] of [
      ["CommandLine", "tlx task start plan-guard"],
      ["command", "cd sub && node .trellis/bin/cli.js spec check"],
      ["cmd", "node .\\.trellis\\bin\\cli.js diff-tests"],
      ["CommandLine", "node dist/cli.js task use plan-guard"],
    ] as const) {
      const bridged = toolUse(repo, "conv-77", "run_command", { [key]: cmd });
      assert.equal(bridged.decision, "allow");
      assert.equal(bridged.overwrite?.[key], rewriteSessionCommand(cmd, "conv-77"));
    }

    for (const cmd of ["export TLX_SESSION_ID='x'; tlx task list", "$env:TLX_SESSION_ID='x'; node .trellis/bin/cli.js task list", "tlx init --hooks", "tlx user alice", "git status"]) {
      assert.equal(toolUse(repo, "conv-77", "bash", { command: cmd }).overwrite, undefined);
    }
    assert.equal(handlePreToolUse(repo, { cwd: repo, toolCall: { name: "run_command", args: { CommandLine: "tlx task list" } } }).overwrite, undefined);
    assert.equal(rewriteSessionCommand("tlx task list", "s1", "win32"), "$env:TLX_SESSION_ID='s1'; tlx task list");
    assert.equal(rewriteSessionCommand("cd repo && tlx task list", "s1", "linux"), "export TLX_SESSION_ID='s1'; cd repo && tlx task list");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test("PreToolUse: swarm gate requires building task for non-readonly actions and allowlists status/models/kill", () => {
  const repo = makeRepo(false);
  try {
    // 1. Unbound session: deny spawn/setup/drive actions (including missing/unknown action & prefixed tool name)
    for (const [toolName, args] of [
      ["swarm", { action: "add", name: "worker-1", brief: "code", workspace: "share" }],
      ["swarm", { action: "title", title: "Slice 1" }],
      ["swarm", { action: "model", name: "worker-1", model: "flash" }],
      ["swarm", { action: "init" }],
      ["swarm", {}],
      ["default_api:swarm", { action: "add", name: "worker-2" }],
      ["manage_swarm", { action: "add", name: "worker-3" }],
      ["swarm_manage", { action: "title", title: "Slice 1" }],
    ] as const) {
      const res = toolUse(repo, "sess-unbound", toolName, { ...args });
      assert.equal(res.decision, "deny");
      assert.match(res.reason || "", /\[tlx swarm gate\]/);
      assert.match(res.reason || "", /node \.trellis\/bin\/cli\.js task create <slug>/);
      assert.match(res.reason || "", /node \.trellis\/bin\/cli\.js task start <slug>/);
      assert.match(res.reason || "", /只读调研子代理/);
    }
    assert.equal(readSessionState(repo, "sess-unbound").touched, false);

    // 2. Allowlist readonly & cleanup actions when unbound (case-insensitive & prefixed) + unrelated tools
    for (const [toolName, args] of [
      ["swarm", { action: "status" }],
      ["swarm", { action: "models" }],
      ["swarm", { action: "kill", name: "worker-1" }],
      ["default_api:swarm", { action: " MODELS " }],
      ["swarm", { action: "Kill", name: "worker-1" }],
      ["swarm_wait", { since: 1 }],
      ["mcp_swarm_docs", { action: "add" }],
    ] as const) {
      assert.equal(toolUse(repo, "sess-unbound", toolName, { ...args }).decision, "allow");
    }

    // 3. Planning session: deny spawn/setup/drive with task-specific guidance, still allow readonly/cleanup
    const created = createTask(repo, "swarm-slice", "Swarm Slice", "sess-swarm");
    for (const action of ["add", "title", "model", "init"] as const) {
      const res = toolUse(repo, "sess-swarm", "swarm", { action });
      assert.equal(res.decision, "deny");
      assert.match(res.reason || "", /\[tlx swarm gate\]/);
      assert.match(res.reason || "", /swarm-slice/);
      assert.match(res.reason || "", new RegExp(`${created.relDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/plan\\.md`));
      assert.match(res.reason || "", /node \.trellis\/bin\/cli\.js task start swarm-slice/);
    }
    for (const action of ["status", "models", "kill"] as const) {
      assert.equal(toolUse(repo, "sess-swarm", "swarm", { action }).decision, "allow");
    }

    // End-to-end runAgyHook JSON gate in planning phase
    const hookDenied = JSON.parse(
      runAgyHook(
        "pre-tool-use",
        JSON.stringify({ conversationId: "sess-swarm", cwd: repo, toolCall: { name: "swarm", args: { action: "add", name: "w1" } } }),
      ),
    ) as { decision: string; reason?: string };
    assert.equal(hookDenied.decision, "deny");
    assert.match(hookDenied.reason || "", /task start swarm-slice/);

    // 4. Building session: allow all swarm actions; after archive, gate re-engages
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan: Swarm Slice\n\nApproved.\n", "utf8");
    startTask(repo, "swarm-slice", { sessionId: "sess-swarm" });
    for (const action of ["add", "title", "model", "init", "status", "models", "kill"] as const) {
      assert.equal(toolUse(repo, "sess-swarm", "swarm", { action }).decision, "allow");
    }

    archiveTask(repo, "swarm-slice", "sess-swarm");
    const afterArchive = toolUse(repo, "sess-swarm", "swarm", { action: "add", name: "w2" });
    assert.equal(afterArchive.decision, "deny");
    assert.match(afterArchive.reason || "", /task create <slug>/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Stop: O(1) fast-path, triggers on touched or building, dedups fingerprints & diff-tests, skips planning/interrupted", () => {
  const repo = makeRepo(true);
  const cliPath = path.resolve(process.cwd(), "dist-test", "src", "cli.js");
  try {
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "test"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".trellis/spec"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/auth.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "test/auth.test.ts"), "assert.equal(1, 1);\nassert.equal(2, 2);\n", "utf8");
    fs.writeFileSync(path.join(repo, ".trellis/spec/auth.md"), "---\ncovers:\n  - src/auth.ts\n---\n# Auth\n", "utf8");
    ackSpec(repo, ".trellis/spec/auth.md");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "src/auth.ts"), "export const v = 2;\n", "utf8");

    // 1. Untouched Q&A session exits O(1)
    assert.deepEqual(stopOf(repo, "qa-only"), {});

    // 2. Touched unbound session skips interrupted/non-idle turns, alerts once, then dedups
    toolUse(repo, "edit-sess", "edit_file", { Path: path.join(repo, "src/auth.ts") });
    assert.deepEqual(stopOf(repo, "edit-sess", { continuationActive: true }), {});
    assert.deepEqual(stopOf(repo, "edit-sess", { fullyIdle: false }), {});
    assert.deepEqual(stopOf(repo, "edit-sess", { terminationReason: "ERROR" }), {});

    const stop1 = stopOf(repo, "edit-sess");
    assert.equal(stop1.decision, "continue");
    assert.match(stop1.reason || "", /\.trellis\/spec\/auth\.md/);
    assert.match(stop1.reason || "", /spec check/);
    assert.doesNotMatch(stop1.reason || "", /spec ack/);
    assert.deepEqual(stopOf(repo, "edit-sess"), {});

    // 3. Planning task suppresses Stop even when touched=true
    const planTask = createTask(repo, "plan-skip", "Plan Skip", "plan-sess");
    const planSess = readSessionState(repo, "plan-sess");
    planSess.touched = true;
    fs.writeFileSync(sessionFilePath(repo, "plan-sess"), JSON.stringify(planSess, null, 2), "utf8");
    assert.deepEqual(stopOf(repo, "plan-sess"), {});

    // 4. Building task triggers Stop even when untouched (e.g. edits via shell)
    fs.writeFileSync(path.join(planTask.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "plan-skip", { sessionId: "build-shell" });
    useTask(repo, "plan-skip", "build-shell");
    assert.equal(readSessionState(repo, "build-shell").touched, false);
    assert.equal(stopOf(repo, "build-shell").decision, "continue");

    // 5. CLI `diff-tests` suppresses reviewed test diff until a new deletion changes fingerprint
    ackSpec(repo, ".trellis/spec/auth.md");
    fs.writeFileSync(path.join(repo, "test/auth.test.ts"), "assert.equal(1, 1);\n", "utf8");
    execFileSync(process.execPath, [cliPath, "diff-tests"], { cwd: repo, env: { ...process.env, TLX_SESSION_ID: "build-shell" }, stdio: "ignore" });
    assert.deepEqual(stopOf(repo, "build-shell"), {});

    fs.rmSync(path.join(repo, "test/auth.test.ts"));
    const delStop = stopOf(repo, "build-shell");
    assert.equal(delStop.decision, "continue");
    assert.match(delStop.reason || "", /auth\.test\.ts \[DELETED\]/);
    assert.match(delStop.reason || "", /diff-tests/);
    assert.match(delStop.reason || "", /equivalent contract-evolution migration with full assertion coverage/);
    recordCliReviewedTestDiff(repo, "   ", []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Multi-workspace repo resolution, TLX_DISABLE_HOOKS bypass, and runAgyHook fail-open", () => {
  const repoA = makeRepo(false);
  const repoB = makeRepo(false);
  const prevDisable = process.env.TLX_DISABLE_HOOKS;
  try {
    createTask(repoB, "b-task", "B Task", "mw-sess");
    assert.equal(resolveWorkspaceRepoRoots({ cwd: repoA, workspacePaths: [repoA, repoB] }).length, 2);
    const resolved = resolveHookRepoRoot({
      cwd: repoA,
      workspacePaths: [repoA, repoB],
      toolCall: { name: "edit_file", args: { Path: path.join(repoB, "src/b.ts") } },
    });
    assert.equal(path.resolve(resolved || ""), path.resolve(repoB));

    const multiInv = JSON.parse(
      runAgyHook("pre-invocation", JSON.stringify({ conversationId: "mw-sess", cwd: repoA, workspacePaths: [repoA, repoB], lastUserInput: "hi" })),
    ) as { injectSteps?: Array<{ systemMessage: { systemMessage: string } }> };
    assert.match(multiInv.injectSteps?.[0]?.systemMessage.systemMessage || "", /task=b-task/);

    const multiDeny = JSON.parse(
      runAgyHook("pre-tool-use", JSON.stringify({ conversationId: "mw-sess", cwd: repoA, workspacePaths: [repoA, repoB], toolCall: { name: "edit_file", args: { Path: path.join(repoB, "src/b.ts") } } })),
    ) as { decision: string };
    assert.equal(multiDeny.decision, "deny");

    process.env.TLX_DISABLE_HOOKS = "1";
    assert.equal(runAgyHook("pre-tool-use", JSON.stringify({ conversationId: "mw-sess", cwd: repoB, toolCall: { name: "edit_file", args: { Path: path.join(repoB, "src/b.ts") } } })), JSON.stringify({ decision: "allow" }));
    assert.equal(runAgyHook("pre-invocation", JSON.stringify({ conversationId: "mw-sess", cwd: repoB })), "{}");
    assert.equal(runAgyHook("stop", JSON.stringify({ conversationId: "mw-sess", cwd: repoB })), "{}");
    delete process.env.TLX_DISABLE_HOOKS;

    for (const bad of ["{ broken", "null", "42", '["arr"]']) {
      assert.equal(runAgyHook("pre-invocation", bad), "{}");
      assert.equal(runAgyHook("pre-tool-use", bad), JSON.stringify({ decision: "allow" }));
      assert.equal(runAgyHook("stop", bad), "{}");
    }
    assert.equal(runAgyHook("unknown", "{}"), "{}");
  } finally {
    if (prevDisable === undefined) delete process.env.TLX_DISABLE_HOOKS;
    else process.env.TLX_DISABLE_HOOKS = prevDisable;
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});

test("hooks.json subprocess e2e: commands execute from .agents/ and .agent/ cwd with host payloads", () => {
  for (const legacy of [false, true]) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), `tlx-hook-cwd-${legacy ? "legacy" : "plural"}-`));
    try {
      if (legacy) {
        fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
        fs.writeFileSync(path.join(repo, ".agent/hooks.json"), "{}\n", "utf8");
      }
      const initRes = initProject(repo, { hooks: true });
      const expectedHooksRel = legacy ? ".agent/hooks.json" : ".agents/hooks.json";
      assert.equal(initRes.hooksPath, expectedHooksRel);

      const hooksAbs = path.join(repo, expectedHooksRel);
      const hookDir = path.dirname(hooksAbs);
      const hooksCfg = JSON.parse(fs.readFileSync(hooksAbs, "utf8")) as {
        trellisx: {
          PreInvocation: Array<{ command: string }>;
          PreToolUse: Array<{ command?: string; hooks: Array<{ command: string }> }>;
          Stop: Array<{ command: string }>;
        };
      };

      const preInvCmd = hooksCfg.trellisx.PreInvocation[0]!.command;
      const preToolCmd = hooksCfg.trellisx.PreToolUse[0]!.hooks[0]!.command;
      const stopCmd = hooksCfg.trellisx.Stop[0]!.command;
      const sid = legacy ? "e2e-legacy-sess" : "e2e-plural-sess";
      createTask(repo, "e2e-task", "E2E Task", sid);

      const common = {
        conversationId: sid,
        workspacePaths: [repo],
        cwd: repo,
        lastUserInput: "review plan",
        modelName: "auto",
      };

      const invRaw = execSync(preInvCmd, {
        cwd: hookDir,
        input: JSON.stringify({ ...common, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1 }),
        encoding: "utf8",
      });
      const invOut = JSON.parse(invRaw) as { injectSteps?: Array<{ systemMessage: { systemMessage: string } }> };
      assert.match(invOut.injectSteps?.[0]?.systemMessage.systemMessage || "", /task=e2e-task/);
      assert.equal(fs.existsSync(sessionFilePath(repo, sid)), true);

      const denyRaw = execSync(preToolCmd, {
        cwd: hookDir,
        input: JSON.stringify({
          ...common,
          hookEventName: "PreToolUse",
          stepIdx: 2,
          toolCall: { id: "toolu_01", name: "swarm", args: { action: "add", name: "w1" } },
        }),
        encoding: "utf8",
      });
      const denyOut = JSON.parse(denyRaw) as { decision: string; reason?: string };
      assert.equal(denyOut.decision, "deny");
      assert.match(denyOut.reason || "", /\[tlx swarm gate\]/);
      assert.match(denyOut.reason || "", /task start e2e-task/);

      const allowRaw = execSync(preToolCmd, {
        cwd: hookDir,
        input: JSON.stringify({
          ...common,
          hookEventName: "PreToolUse",
          stepIdx: 3,
          toolCall: { id: "toolu_02", name: "swarm", args: { action: "models" } },
        }),
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(allowRaw), { decision: "allow" });

      const stopRaw = execSync(stopCmd, {
        cwd: hookDir,
        input: JSON.stringify({
          ...common,
          hookEventName: "Stop",
          executionNum: 0,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: false,
        }),
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(stopRaw), {});
    } finally {
      fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});
