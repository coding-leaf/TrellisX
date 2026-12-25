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

test("PreInvocation: unbound 1-line hint once, slug:status dedup across turns, zero double-inject on create/use/start, external transition & legacy sig migration, legacy JSON", () => {
  const repo = makeRepo(true);
  try {
    const created = createTask(repo, "checkout-fix", "Fix checkout", "sess-A");
    createTask(repo, "teammate-task", "Teammate", "sess-Z", "other-dev");

    // Unbound human first turn gets current user's active tasks ONCE, never other users' tasks
    const hintMsg = handlePreInvocation(repo, {
      conversationId: "sess-B",
      cwd: repo,
      hookEventName: "PreInvocation",
      invocationNum: 0,
      initialNumSteps: 1,
      lastUserInput: "q1",
    }).injectSteps?.[0]?.systemMessage.systemMessage || "";
    assert.match(hintMsg, /\[tlx\] Workflow:/);
    assert.match(hintMsg, /tlx-plan/);
    assert.match(hintMsg, /checkout-fix \(planning\)/);
    assert.doesNotMatch(hintMsg, /teammate-task/);
    assert.match(hintMsg, /node \.trellis\/bin\/cli\.js task use/);
    assert.deepEqual(
      handlePreInvocation(repo, {
        conversationId: "sess-B",
        cwd: repo,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 2,
        lastUserInput: "q2",
      }),
      {},
    );

    // Same session after createTask / useTask / startTask has pre-seeded sig -> zero double-injection
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, "checkout-fix:planning");
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "draft plan" }), {});
    useTask(repo, "checkout-fix", "sess-A");
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "revise plan" }), {});

    // Legacy slug:status:hash signature migrates once and then dedups across different inputs
    const sessAPath = sessionFilePath(repo, "sess-A");
    const sessALegacy = readSessionState(repo, "sess-A");
    sessALegacy.lastInjectedStatusSig = "checkout-fix:planning:deadbeef12345678";
    fs.writeFileSync(sessAPath, JSON.stringify(sessALegacy, null, 2), "utf8");
    const planMsg = handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "draft plan" }).injectSteps?.[0]?.systemMessage.systemMessage || "";
    assert.match(planMsg, /task=checkout-fix/);
    assert.match(planMsg, /status=planning/);
    assert.match(planMsg, /task start checkout-fix/);
    assert.doesNotMatch(planMsg, /in next turn/i);
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, "checkout-fix:planning");
    for (const input of ["draft plan", "revise", "follow-up 3", "follow-up 4"]) {
      assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: input }), {});
    }

    // Same-session startTask presets building sig -> zero double-injection
    const taskJsonPath = path.join(created.absDir, "task.json");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "checkout-fix", { sessionId: "sess-A" });
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, "checkout-fix:building");
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-A", cwd: repo, lastUserInput: "start coding" }), {});

    // Cross-session/external task.json transition re-injects once (2-line building format), then dedups across different inputs
    const sessC = useTask(repo, "checkout-fix", "sess-C");
    assert.equal(sessC.record.status, "building");
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-C", cwd: repo, lastUserInput: "hi" }), {});

    const rawTaskJson = JSON.parse(fs.readFileSync(taskJsonPath, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(taskJsonPath, JSON.stringify({ ...rawTaskJson, status: "planning" }, null, 2), "utf8");
    const extPlanMsg = handlePreInvocation(repo, { conversationId: "sess-C", cwd: repo, lastUserInput: "turn 2" }).injectSteps?.[0]?.systemMessage.systemMessage || "";
    assert.match(extPlanMsg, /status=planning/);
    assert.doesNotMatch(extPlanMsg, /in next turn/i);
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-C", cwd: repo, lastUserInput: "turn 3" }), {});

    fs.writeFileSync(taskJsonPath, JSON.stringify({ ...rawTaskJson, status: "building" }, null, 2), "utf8");
    const buildingPointerMsg =
      handlePreInvocation(repo, { conversationId: "sess-C", cwd: repo, lastUserInput: "turn 4" }).injectSteps?.[0]?.systemMessage.systemMessage || "";
    assert.match(buildingPointerMsg, /status=building/);
    assert.match(buildingPointerMsg, /implement per plan\.md \(tlx-build\) -> read-only tlx-verify/);
    assert.equal(buildingPointerMsg.split("\n").length, 2);
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "sess-C", cwd: repo, lastUserInput: "turn 5" }), {});

    // Archive clears stale signature
    archiveTask(repo, "checkout-fix", "sess-A");
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, null);
    assert.equal(readSessionState(repo, "sess-C").lastInjectedStatusSig, null);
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

test("PreInvocation: subagent and Swarm worker shapes return {} without creating session JSON, while legitimate human inputs still emit", () => {
  const repo = makeRepo(false);
  try {
    createTask(repo, "active-demo", "Active Demo", "sess-owner");

    const filteredCases: Array<{ id: string; payload: Partial<AgyHookInput> }> = [
      { id: "sub-empty-input", payload: { hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1, lastUserInput: "   " } },
      { id: "sub-zero-steps", payload: { hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 0, lastUserInput: "do work" } },
      { id: "sub-omitted-steps", payload: { hookEventName: "PreInvocation", invocationNum: 0, lastUserInput: "do work" } },
      { id: "sub-nonzero-inv", payload: { hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 2, lastUserInput: "hi" } },
      { id: "sub-msg-ts", payload: { hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1, lastUserInput: "[Message] timestamp=2026-12-23T18:00:00Z sender=coord" } },
      { id: "sub-msg-sender", payload: { hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1, lastUserInput: "[Message] sender=abc content=hi" } },
      { id: "sub-narrator", payload: { hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1, lastUserInput: "First load the swarm_narrator skill and begin." } },
      { id: "sub-monitor", payload: { hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1, lastUserInput: "Load the swarm_monitor skill now." } },
      { id: "sub-swarm-dir", payload: { hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1, lastUserInput: "Check SWARM_DIR=/tmp/swarm-1 before starting" } },
    ];

    for (const c of filteredCases) {
      assert.deepEqual(
        handlePreInvocation(repo, { conversationId: c.id, cwd: repo, ...c.payload }),
        {},
        `expected empty output for ${c.id}`,
      );
      assert.equal(fs.existsSync(sessionFilePath(repo, c.id)), false, `expected no session file for ${c.id}`);
    }

    // Legitimate human first turns pasting plain "[Message]" logs or mentioning bare "SWARM_DIR=" are NOT filtered
    for (const [id, input] of [
      ["human-log", "[Message] connection closed unexpectedly"],
      ["human-env", "Why is SWARM_DIR= empty in my shell?"],
    ] as const) {
      const out = handlePreInvocation(repo, {
        conversationId: id,
        cwd: repo,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: input,
      });
      const msg = out.injectSteps?.[0]?.systemMessage.systemMessage || "";
      assert.match(msg, /active-demo \(planning\)/, `expected unbound hint for ${id}`);
      assert.equal(fs.existsSync(sessionFilePath(repo, id)), true, `expected session file for ${id}`);
    }

    // Stale bound session whose task vanished externally still clears sig even on filtered subagent payload
    const staleSid = "stale-sub";
    const stalePath = sessionFilePath(repo, staleSid);
    fs.mkdirSync(path.dirname(stalePath), { recursive: true });
    fs.writeFileSync(
      stalePath,
      JSON.stringify({
        sessionId: staleSid,
        taskDir: ".trellis/tasks/default/2026-01-01-gone",
        slug: "gone",
        lastInjectedStatusSig: "gone:planning",
        unboundHintShown: false,
        touched: false,
        stopFingerprints: [],
        reviewedTestFingerprints: [],
      }),
      "utf8",
    );
    assert.deepEqual(
      handlePreInvocation(repo, {
        conversationId: staleSid,
        cwd: repo,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 0,
        lastUserInput: "",
      }),
      {},
    );
    assert.equal(readSessionState(repo, staleSid).lastInjectedStatusSig, null);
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
      assert.doesNotMatch(res.reason || "", /\btask start\b/);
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
      assert.doesNotMatch(res.reason || "", /\btask start\b/);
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
    assert.match(hookDenied.reason || "", /\[tlx swarm gate\]/);
    assert.match(hookDenied.reason || "", /swarm-slice/);
    assert.doesNotMatch(hookDenied.reason || "", /\btask start\b/);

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

    // 4. Building task triggers Stop even when untouched (e.g. edits via shell); undeclared stale spec gets locked-during-building guidance
    fs.writeFileSync(path.join(planTask.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "plan-skip", { sessionId: "build-shell" });
    useTask(repo, "plan-skip", "build-shell");
    assert.equal(readSessionState(repo, "build-shell").touched, false);
    const buildStop = stopOf(repo, "build-shell");
    assert.equal(buildStop.decision, "continue");
    assert.match(buildStop.reason || "", /locked during building/);
    assert.match(buildStop.reason || "", /Do not edit them during building/);
    assert.match(buildStop.reason || "", /task archive/);
    assert.match(buildStop.reason || "", /no new task required/);
    assert.doesNotMatch(buildStop.reason || "", /sync affected Spec\(s\)/);
    assert.doesNotMatch(buildStop.reason || "", /spec ack/);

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
    const bTask = createTask(repoB, "b-task", "B Task", "mw-sess");
    assert.equal(resolveWorkspaceRepoRoots({ cwd: repoA, workspacePaths: [repoA, repoB] }).length, 2);
    const resolved = resolveHookRepoRoot({
      cwd: repoA,
      workspacePaths: [repoA, repoB],
      toolCall: { name: "edit_file", args: { Path: path.join(repoB, "src/b.ts") } },
    });
    assert.equal(path.resolve(resolved || ""), path.resolve(repoB));

    // Same session after createTask -> zero double-injection
    assert.equal(
      runAgyHook("pre-invocation", JSON.stringify({ conversationId: "mw-sess", cwd: repoA, workspacePaths: [repoA, repoB], lastUserInput: "hi" })),
      "{}",
    );

    // Unbound human first turn still receives positive non-empty injectSteps from repoB (deduped to 1 combined step)
    const multiUnbound = JSON.parse(
      runAgyHook(
        "pre-invocation",
        JSON.stringify({
          conversationId: "mw-unbound-sess",
          cwd: repoA,
          workspacePaths: [repoA, repoB],
          hookEventName: "PreInvocation",
          invocationNum: 0,
          initialNumSteps: 1,
          lastUserInput: "hi",
        }),
      ),
    ) as { injectSteps?: Array<{ systemMessage: { systemMessage: string } }> };
    assert.equal(multiUnbound.injectSteps?.length, 1);
    assert.match(multiUnbound.injectSteps?.[0]?.systemMessage.systemMessage || "", /\[tlx\] Workflow:/);
    assert.match(multiUnbound.injectSteps?.[0]?.systemMessage.systemMessage || "", /b-task \(planning\)/);

    // Subagent payload emits {} and creates no session file
    assert.equal(
      runAgyHook(
        "pre-invocation",
        JSON.stringify({
          conversationId: "mw-sub-sess",
          cwd: repoA,
          workspacePaths: [repoA, repoB],
          hookEventName: "PreInvocation",
          invocationNum: 0,
          initialNumSteps: 0,
          lastUserInput: "",
        }),
      ),
      "{}",
    );
    assert.equal(fs.existsSync(sessionFilePath(repoB, "mw-sub-sess")), false);

    const multiDeny = JSON.parse(
      runAgyHook("pre-tool-use", JSON.stringify({ conversationId: "mw-sess", cwd: repoA, workspacePaths: [repoA, repoB], toolCall: { name: "edit_file", args: { Path: path.join(repoB, "src/b.ts") } } })),
    ) as { decision: string };
    assert.equal(multiDeny.decision, "deny");

    // External task.json transition triggers positive non-empty injectSteps on mw-sess
    const bTaskJsonPath = path.join(bTask.absDir, "task.json");
    const bRaw = JSON.parse(fs.readFileSync(bTaskJsonPath, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(bTaskJsonPath, JSON.stringify({ ...bRaw, status: "building" }, null, 2), "utf8");
    const multiInv = JSON.parse(
      runAgyHook("pre-invocation", JSON.stringify({ conversationId: "mw-sess", cwd: repoA, workspacePaths: [repoA, repoB], lastUserInput: "hi" })),
    ) as { injectSteps?: Array<{ systemMessage: { systemMessage: string } }> };
    assert.match(multiInv.injectSteps?.[0]?.systemMessage.systemMessage || "", /task=b-task/);
    assert.match(multiInv.injectSteps?.[0]?.systemMessage.systemMessage || "", /status=building/);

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
      const e2eTask = createTask(repo, "e2e-task", "E2E Task", sid);

      const common = {
        conversationId: sid,
        workspacePaths: [repo],
        cwd: repo,
        lastUserInput: "review plan",
        modelName: "auto",
      };

      // Same-session PreInvocation after createTask -> {} (zero double-injection)
      const invSameRaw = execSync(preInvCmd, {
        cwd: hookDir,
        input: JSON.stringify({ ...common, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1 }),
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(invSameRaw), {});
      assert.equal(fs.existsSync(sessionFilePath(repo, sid)), true);

      // Unbound human first turn -> positive non-empty injectSteps
      const unboundSid = legacy ? "e2e-legacy-unbound" : "e2e-plural-unbound";
      const invUnboundRaw = execSync(preInvCmd, {
        cwd: hookDir,
        input: JSON.stringify({
          ...common,
          conversationId: unboundSid,
          hookEventName: "PreInvocation",
          invocationNum: 0,
          initialNumSteps: 1,
        }),
        encoding: "utf8",
      });
      const invUnboundOut = JSON.parse(invUnboundRaw) as { injectSteps?: Array<{ systemMessage: { systemMessage: string } }> };
      assert.match(invUnboundOut.injectSteps?.[0]?.systemMessage.systemMessage || "", /e2e-task \(planning\)/);
      assert.equal(fs.existsSync(sessionFilePath(repo, unboundSid)), true);

      // Subagent payload -> {} and no session file created
      const subSid = legacy ? "e2e-legacy-sub" : "e2e-plural-sub";
      const invSubRaw = execSync(preInvCmd, {
        cwd: hookDir,
        input: JSON.stringify({
          ...common,
          conversationId: subSid,
          hookEventName: "PreInvocation",
          invocationNum: 0,
          initialNumSteps: 0,
          lastUserInput: "",
        }),
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(invSubRaw), {});
      assert.equal(fs.existsSync(sessionFilePath(repo, subSid)), false);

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
      assert.match(denyOut.reason || "", /e2e-task/);
      assert.doesNotMatch(denyOut.reason || "", /\btask start\b/);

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

      // External task.json status transition -> positive non-empty injectSteps once, then dedup
      const e2eTaskJsonPath = path.join(e2eTask.absDir, "task.json");
      const e2eRaw = JSON.parse(fs.readFileSync(e2eTaskJsonPath, "utf8")) as Record<string, unknown>;
      fs.writeFileSync(e2eTaskJsonPath, JSON.stringify({ ...e2eRaw, status: "building" }, null, 2), "utf8");
      const invTransRaw = execSync(preInvCmd, {
        cwd: hookDir,
        input: JSON.stringify({ ...common, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 2 }),
        encoding: "utf8",
      });
      const invTransOut = JSON.parse(invTransRaw) as { injectSteps?: Array<{ systemMessage: { systemMessage: string } }> };
      assert.match(invTransOut.injectSteps?.[0]?.systemMessage.systemMessage || "", /task=e2e-task/);
      assert.match(invTransOut.injectSteps?.[0]?.systemMessage.systemMessage || "", /status=building/);
      const invTransRepeat = execSync(preInvCmd, {
        cwd: hookDir,
        input: JSON.stringify({ ...common, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 3, lastUserInput: "next" }),
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(invTransRepeat), {});
    } finally {
      fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});

test("PreInvocation plan-turn snapshot: blocks same-turn create/edit/--large/replay/recreate/cross-session, allows next-turn unchanged start and preserves raw prompt privacy", () => {
  const repo = makeRepo(true);
  try {
    const cliPath = path.resolve(process.cwd(), "dist/cli.js");
    const sid = "conv-plan-turn-1";
    const runBridgedStart = (args: string[], sessionId = sid): { ok: boolean; out: string } => {
      try {
        const out = execFileSync(process.execPath, [cliPath, "task", "start", ...args], {
          cwd: repo,
          env: { ...process.env, TLX_SESSION_ID: sessionId },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { ok: true, out };
      } catch (err: unknown) {
        const e = err as { stderr?: string; stdout?: string; message?: string };
        return { ok: false, out: `${e.stdout || ""}${e.stderr || e.message || ""}` };
      }
    };

    const preInv = (
      conversationId: string,
      lastUserInput: string,
      invocationNum = 0,
      initialNumSteps = 1,
    ) =>
      handlePreInvocation(repo, {
        conversationId,
        cwd: repo,
        hookEventName: "PreInvocation",
        invocationNum,
        initialNumSteps,
        lastUserInput,
      });

    // 1. Turn 1 (no active task yet): records lastUserInputHash (NOT raw prompt text) and clears snapshot
    const secretPrompt = "请用 /swarm 重构支付模块 SECRET_PROMPT_TOKEN_99";
    preInv(sid, secretPrompt, 0, 1);
    const rawSessAfterTurn1 = fs.readFileSync(sessionFilePath(repo, sid), "utf8");
    assert.doesNotMatch(rawSessAfterTurn1, /SECRET_PROMPT_TOKEN_99/);
    const st1 = readSessionState(repo, sid);
    assert.ok(st1.lastUserInputHash && /^[0-9a-f]{64}$/.test(st1.lastUserInputHash));
    assert.equal(st1.turnPlanSnapshot, null);

    // Same turn: create task and write valid plan.md
    const task1 = createTask(repo, "pay-refactor", "Pay Refactor", sid);
    const planV1 = "# Plan: Pay Refactor\n\n- Update `src/pay.ts`\n";
    fs.writeFileSync(path.join(task1.absDir, "plan.md"), planV1, "utf8");

    // Same-turn bridged start (normal, --large, and explicit --session override) all fail and keep planning
    for (const startArgs of [["pay-refactor"], ["pay-refactor", "--large"], ["pay-refactor", "--session", "fake-sess"]]) {
      const blocked = runBridgedStart(startArgs);
      assert.equal(blocked.ok, false, `expected blocked for ${startArgs.join(" ")}`);
      assert.match(blocked.out, /Cannot start "pay-refactor" in the same turn/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(task1.absDir, "task.json"), "utf8")).status, "planning");
      assert.equal(JSON.parse(fs.readFileSync(path.join(task1.absDir, "task.json"), "utf8")).startedAt, undefined);
    }

    // Subagent wakeup / follow-up invocation / duplicate identical prompt must NOT refresh snapshot
    preInv(sid, secretPrompt, 1, 3);
    preInv(sid, secretPrompt, 0, 6); // old input replay with invocationNum=0 (subagent wakeup shape)
    preInv(sid, "[Message] sender=research done", 0, 7);
    assert.equal(readSessionState(repo, sid).turnPlanSnapshot, null);
    assert.equal(runBridgedStart(["pay-refactor"]).ok, false);

    // 2. Turn 2: different user message refreshes turn snapshot; editing plan.md mid-turn blocks again
    preInv(sid, "把细节再补一条", 0, 8);
    assert.ok(readSessionState(repo, sid).turnPlanSnapshot);
    const planV2 = "# Plan: Pay Refactor\n\n- Update `src/pay.ts`\n- Add unit tests\n";
    fs.writeFileSync(path.join(task1.absDir, "plan.md"), planV2, "utf8");
    const blockedAfterEdit = runBridgedStart(["pay-refactor"]);
    assert.equal(blockedAfterEdit.ok, false);
    assert.match(blockedAfterEdit.out, /Cannot start "pay-refactor" in the same turn/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(task1.absDir, "task.json"), "utf8")).status, "planning");

    // 3. Turn 3: new user approval with unchanged plan (CRLF/LF normalized) succeeds; already-building start stays compatible
    preInv(sid, "可以，开干", 0, 10);
    fs.writeFileSync(path.join(task1.absDir, "plan.md"), planV2.replace(/\n/g, "\r\n"), "utf8");

    // Cross-session isolation: another bridged session has no snapshot for this task -> rejected
    const otherSid = "conv-plan-turn-other";
    preInv(otherSid, "我也来开干", 0, 1);
    assert.equal(runBridgedStart(["pay-refactor"], otherSid).ok, false);

    // Original session succeeds and transitions planning -> building
    const started = runBridgedStart(["pay-refactor"]);
    assert.equal(started.ok, true, started.out);
    assert.match(started.out, /Started task: .*pay-refactor \(status: building\)/);
    const startedRecord = JSON.parse(fs.readFileSync(path.join(task1.absDir, "task.json"), "utf8")) as {
      status: string;
      startedAt?: string;
    };
    assert.equal(startedRecord.status, "building");
    assert.ok(startedRecord.startedAt);

    // Already-building task stays compatible across bridged sessions even without a planning snapshot
    const alreadyBuilding = runBridgedStart(["pay-refactor"], otherSid);
    assert.equal(alreadyBuilding.ok, true, alreadyBuilding.out);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(task1.absDir, "task.json"), "utf8")).startedAt,
      startedRecord.startedAt,
    );

    // 4. Same-day archive + recreate with identical slug & plan content gets a new instanceId -> cannot reuse old snapshot
    const task2 = createTask(repo, "recreate-demo", "Recreate Demo", sid);
    const fixedPlan = "# Plan: Recreate Demo\n\n- Edit `src/a.ts`\n";
    fs.writeFileSync(path.join(task2.absDir, "plan.md"), fixedPlan, "utf8");
    preInv(sid, "先看 recreate-demo", 0, 14);
    assert.equal(readSessionState(repo, sid).turnPlanSnapshot?.taskInstanceId, task2.record.instanceId);

    archiveTask(repo, "recreate-demo", sid);
    assert.equal(readSessionState(repo, sid).turnPlanSnapshot, null);
    const task2Recreated = createTask(repo, "recreate-demo", "Recreate Demo", sid);
    assert.notEqual(task2Recreated.record.instanceId, task2.record.instanceId);
    fs.writeFileSync(path.join(task2Recreated.absDir, "plan.md"), fixedPlan, "utf8");
    // Even if snapshot were stale with old instanceId, recreate is blocked in same turn
    assert.equal(runBridgedStart(["recreate-demo"]).ok, false);
    preInv(sid, "确认新版 recreate-demo", 0, 16);
    assert.equal(runBridgedStart(["recreate-demo"]).ok, true);

    // 5. Large plan: blocked in same turn even with --large, succeeds next turn with --large
    const largeTask = createTask(repo, "mega-bridged", "Mega Bridged", sid);
    const megaPlan = [
      "# Plan: Mega Bridged",
      "",
      ...Array.from({ length: 14 }, (_, i) => `- Touch \`src/mod${i + 1}.ts\``),
      "",
    ].join("\n");
    fs.writeFileSync(path.join(largeTask.absDir, "plan.md"), megaPlan, "utf8");
    assert.equal(runBridgedStart(["mega-bridged", "--large"]).ok, false);
    preInv(sid, "允许大切片开干", 0, 18);
    assert.equal(runBridgedStart(["mega-bridged"]).ok, false); // still hits slice scope gate without --large
    assert.equal(runBridgedStart(["mega-bridged", "--large"]).ok, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("PreToolUse: building-phase governance gate enforces explicit plan whitelist, protects task.json & .ack.json, allows unbound light edits and legacy fallback", () => {
  const repo = makeRepo(false);
  try {
    // 1. Unbound session: light governance edits remain allowed
    assert.equal(toolUse(repo, "sess-free", "edit_file", { Path: path.join(repo, "AGENTS.md") }).decision, "allow");
    assert.equal(toolUse(repo, "sess-free", "write_file", { Path: path.join(repo, ".trellis/spec/api.md") }).decision, "allow");

    // 2. Building task with explicit governance whitelist (exact file + trailing '/' dir prefix; prose mention & fenced example ignored)
    const task = createTask(repo, "gov-agy", "Gov Agy", "sess-gov");
    fs.writeFileSync(
      path.join(task.absDir, "plan.md"),
      [
        "# Plan: Gov Agy",
        "",
        "- **治理变更**：`.agents/skills/tlx-plan/SKILL.md`、`.trellis/spec/api/`",
        "- 验证时遵守 `AGENTS.md` 与 `.trellis/spec/other.md`",
        "```markdown",
        "- **治理变更**：AGENTS.md",
        "```",
        "- Touch `src/feature.ts`",
        "",
      ].join("\n"),
      "utf8",
    );
    startTask(repo, "gov-agy", { sessionId: "sess-gov" });

    // Declared exact file, declared dir prefix, normal source, and plan.md are allowed
    for (const rel of [
      ".agents/skills/tlx-plan/SKILL.md",
      ".trellis/spec/api/auth.md",
      "src/feature.ts",
      `${task.relDir}/plan.md`,
    ]) {
      assert.equal(toolUse(repo, "sess-gov", "edit_file", { Path: path.join(repo, rel) }).decision, "allow", `expected allow for ${rel}`);
    }

    // Undeclared governance files (including prose-mentioned AGENTS.md, nested AGENTS.md, .ack.json, task.json, sibling skill, .trellis/bin, .codex) are denied
    for (const rel of [
      "AGENTS.md",
      "packages/web/AGENTS.md",
      ".trellis/spec/other.md",
      ".trellis/spec/.ack.json",
      ".agents/skills/tlx-verify/SKILL.md",
      ".agent/hooks.json",
      ".codex/hooks.json",
      ".trellis/bin/cli.js",
      `${task.relDir}/task.json`,
    ]) {
      const res = toolUse(repo, "sess-gov", "write_file", { Path: path.join(repo, rel) });
      assert.equal(res.decision, "deny", `expected deny for ${rel}`);
      assert.match(res.reason || "", /\[tlx governance gate\]/);
      assert.match(res.reason || "", /治理变更/);
      assert.match(res.reason || "", /task archive/);
      assert.match(res.reason || "", /no new task required/);
      assert.doesNotMatch(res.reason || "", /spec ack/);
    }

    // Editing plan.md mid-building cannot expand snapshotted whitelist
    fs.writeFileSync(path.join(task.absDir, "plan.md"), "# Plan\n\n- **治理变更**：AGENTS.md\n", "utf8");
    assert.equal(toolUse(repo, "sess-gov", "edit_file", { Path: path.join(repo, "AGENTS.md") }).decision, "deny");

    // 3. Legacy building task without approvedGovernancePaths falls back to plan.md explicit slot
    const legacyTask = createTask(repo, "gov-legacy", "Gov Legacy", "sess-legacy");
    fs.writeFileSync(path.join(legacyTask.absDir, "plan.md"), "# Plan\n\n- **治理变更**：`AGENTS.md`\n", "utf8");
    startTask(repo, "gov-legacy", { sessionId: "sess-legacy" });
    const legacyJsonPath = path.join(legacyTask.absDir, "task.json");
    const legacyRaw = JSON.parse(fs.readFileSync(legacyJsonPath, "utf8")) as Record<string, unknown>;
    delete legacyRaw.approvedGovernancePaths;
    fs.writeFileSync(legacyJsonPath, JSON.stringify(legacyRaw, null, 2), "utf8");

    assert.equal(toolUse(repo, "sess-legacy", "edit_file", { Path: path.join(repo, "AGENTS.md") }).decision, "allow");
    assert.equal(toolUse(repo, "sess-legacy", "edit_file", { Path: path.join(repo, ".codex/hooks.json") }).decision, "deny");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Stop: building phase splits approved vs undeclared stale specs without contradicting governance gate", () => {
  const repo = makeRepo(true);
  try {
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".trellis/spec"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/api.ts"), "export const api = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src/auth.ts"), "export const auth = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, ".trellis/spec/api.md"), "---\ncovers:\n  - src/api.ts\n---\n# API\n", "utf8");
    fs.writeFileSync(path.join(repo, ".trellis/spec/auth.md"), "---\ncovers:\n  - src/auth.ts\n---\n# Auth\n", "utf8");
    ackSpec(repo, ".trellis/spec/api.md");
    ackSpec(repo, ".trellis/spec/auth.md");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: repo, stdio: "ignore" });

    const task = createTask(repo, "split-stale", "Split Stale", "split-sess");
    fs.writeFileSync(
      path.join(task.absDir, "plan.md"),
      "# Plan: Split Stale\n\n- **治理变更**：`.trellis/spec/api.md`\n- Touch `src/api.ts` and `src/auth.ts`\n",
      "utf8",
    );
    startTask(repo, "split-stale", { sessionId: "split-sess" });

    fs.writeFileSync(path.join(repo, "src/api.ts"), "export const api = 2;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src/auth.ts"), "export const auth = 2;\n", "utf8");

    const stop = stopOf(repo, "split-sess");
    assert.equal(stop.decision, "continue");
    assert.match(stop.reason || "", /Stale Spec\(s\): \.trellis\/spec\/api\.md.*sync affected Spec\(s\)/);
    assert.match(stop.reason || "", /Stale Spec\(s\) locked during building.*\.trellis\/spec\/auth\.md.*Do not edit them during building/);
    assert.match(stop.reason || "", /task archive/);
    assert.doesNotMatch(stop.reason || "", /spec ack/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("PreInvocation: injects concise workflow reminder once on new conversation even with zero active tasks, dedups multi-workspace, and stays silent for subagents", () => {
  const repoA = makeRepo(false);
  const repoB = makeRepo(false);
  try {
    // 1. Fresh human turn in 0-task repo gets workflow reminder once, then {} on turn 2
    const first = handlePreInvocation(repoA, {
      conversationId: "fresh-zero",
      cwd: repoA,
      hookEventName: "PreInvocation",
      invocationNum: 0,
      initialNumSteps: 1,
      lastUserInput: "帮我看看这里",
    });
    const msg = first.injectSteps?.[0]?.systemMessage.systemMessage || "";
    assert.match(msg, /^\[tlx\] Workflow:/);
    assert.match(msg, /tlx-plan/);
    assert.match(msg, /node \.trellis\/bin\/cli\.js task create/);
    assert.doesNotMatch(msg, /Active task\(s\) in repo:/);

    assert.deepEqual(
      handlePreInvocation(repoA, {
        conversationId: "fresh-zero",
        cwd: repoA,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 2,
        lastUserInput: "第二轮",
      }),
      {},
    );

    // 2. Multi-workspace with 0 active tasks in both repos emits only 1 workflow reminder (no duplicate)
    const multiZero = JSON.parse(
      runAgyHook(
        "pre-invocation",
        JSON.stringify({
          conversationId: "mw-zero-sess",
          cwd: repoA,
          workspacePaths: [repoA, repoB],
          hookEventName: "PreInvocation",
          invocationNum: 0,
          initialNumSteps: 1,
          lastUserInput: "hello",
        }),
      ),
    ) as { injectSteps?: Array<{ systemMessage: { systemMessage: string } }> };
    assert.equal(multiZero.injectSteps?.length, 1);
    assert.match(multiZero.injectSteps?.[0]?.systemMessage.systemMessage || "", /^\[tlx\] Workflow:/);
    assert.equal(
      runAgyHook(
        "pre-invocation",
        JSON.stringify({
          conversationId: "mw-zero-sess",
          cwd: repoA,
          workspacePaths: [repoA, repoB],
          hookEventName: "PreInvocation",
          invocationNum: 0,
          initialNumSteps: 2,
          lastUserInput: "turn 2",
        }),
      ),
      "{}",
    );

    // 3. Subagent in 0-task repo still returns {} and creates no session file
    assert.deepEqual(
      handlePreInvocation(repoA, {
        conversationId: "sub-zero",
        cwd: repoA,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        initialNumSteps: 0,
        lastUserInput: "subagent task",
      }),
      {},
    );
    assert.equal(fs.existsSync(sessionFilePath(repoA, "sub-zero")), false);
  } finally {
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});
