import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
import { ackSpec } from "../src/core/spec.js";
import { archiveTask, createTask, readSessionState, startTask, useTask } from "../src/core/task.js";
import {
  handlePreInvocation,
  handlePreToolUse,
  handleStop,
  resolveHookRepoRoot,
  rewriteSessionCommand,
  runAgyHook,
} from "../src/hooks/agy.js";
import { TEMPLATE_AGENTS_MD, TEMPLATE_AGY_HOOKS_JSON } from "../src/templates/content.js";

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-hook-test-"));
  initProject(dir);
  return dir;
}

test("hooks.json matcher glue integration covers every write/replace/command/swarm/subagent tool name and Stop hook", () => {
  const parsed = JSON.parse(TEMPLATE_AGY_HOOKS_JSON) as {
    trellisx: {
      PreToolUse: Array<{ matcher: string }>;
      Stop: Array<{ type: string; command: string }>;
    };
  };
  const matcherRe = new RegExp(parsed.trellisx.PreToolUse[0].matcher, "i");

  for (const toolName of [
    "edit_file",
    "write_file",
    "write_to_file",
    "replace_file_content",
    "multi_replace_file_content",
    "run_command",
    "bash",
    "swarm",
    "invoke_subagent",
  ]) {
    assert.equal(matcherRe.test(toolName), true, `matcher must match ${toolName}`);
  }

  assert.equal(parsed.trellisx.Stop[0]?.command, "node .trellis/bin/cli.js hook stop");
  assert.doesNotMatch(TEMPLATE_AGENTS_MD, /tlx task create/);
  assert.doesNotMatch(TEMPLATE_AGENTS_MD, /tlx task use/);
  assert.doesNotMatch(TEMPLATE_AGENTS_MD, /tlx spec match/);
});

test("1A Handoff: unbound session gets 1-line hint ONCE without lock, then tlx task use attaches cleanly", () => {
  const repo = makeRepo();
  try {
    // Session A creates task in planning
    const created = createTask(repo, "checkout-fix", "Fix checkout", "sess-A");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nReady.\n", "utf8");

    // Session B opens unbound -> gets 1-line hint ONCE, then {} on subsequent turns
    const hint1 = handlePreInvocation(repo, { conversationId: "sess-B", cwd: repo, lastUserInput: "quick question" });
    const hintMsg = hint1.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(hintMsg, /checkout-fix \(planning\)/);
    assert.match(hintMsg, /node \.trellis\/bin\/cli\.js task use/);

    const hint2 = handlePreInvocation(repo, { conversationId: "sess-B", cwd: repo, lastUserInput: "another question" });
    assert.deepEqual(hint2, {});

    // Unbound Session B is NOT locked by Session A's planning task
    const allowUnrelated = handlePreToolUse(repo, {
      conversationId: "sess-B",
      cwd: repo,
      toolCall: { name: "replace_file_content", args: { TargetFile: path.join(repo, "src/other.ts") } },
    });
    assert.equal(allowUnrelated.decision, "allow");

    // Session B explicitly runs `tlx task use checkout-fix` -> now inherits planning lock!
    useTask(repo, "checkout-fix", "sess-B");
    const denyBiz = handlePreToolUse(repo, {
      conversationId: "sess-B",
      cwd: repo,
      toolCall: { name: "replace_file_content", args: { TargetFile: path.join(repo, "src/checkout.ts") } },
    });
    assert.equal(denyBiz.decision, "deny");
    assert.match(denyBiz.reason || "", /planning phase/);

    // Session B approves & starts without triggering false same-turn block (since planWrittenTurn was cleared by useTask)
    const allowStart = handlePreToolUse(repo, {
      conversationId: "sess-B",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "tlx task start checkout-fix" } },
    });
    assert.equal(allowStart.decision, "allow");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("anti-same-turn start blocks even with --force, POSIX uses export, and tail-chunk reads >64KB transcripts", () => {
  const repo = makeRepo();
  const transcriptFile = path.join(repo, ".trellis/.runtime/large-transcript.jsonl");
  try {
    fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
    // Build a >80KB transcript so tail-chunk reading is exercised
    const padding = "x".repeat(4000);
    const lines: string[] = [
      JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", content: "start" }),
    ];
    for (let i = 1; i <= 22; i += 1) {
      lines.push(JSON.stringify({ step_index: i, source: "MODEL", type: "TOOL_CALL", content: padding }));
    }
    lines.push(JSON.stringify({ step_index: 23, source: "USER", type: "USER_INPUT", content: "audit repo" }));
    fs.writeFileSync(transcriptFile, lines.join("\n") + "\n", "utf8");

    const basePayload = {
      conversationId: "main-loop",
      cwd: repo,
      lastUserInput: "audit repo",
      transcriptPath: transcriptFile,
    };

    assert.deepEqual(handlePreInvocation(repo, basePayload), {});
    const created = createTask(repo, "audit-1", "Audit 1", "main-loop");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nFilled.\n", "utf8");
    handlePreToolUse(repo, {
      ...basePayload,
      toolCall: { name: "write_file", args: { Path: path.join(created.absDir, "plan.md") } },
    });

    // Injects ONCE, then deduplicates across 10 tool loops in the same turn
    assert.match(handlePreInvocation(repo, basePayload).injectSteps?.[0]?.systemMessage?.systemMessage || "", /planning/);
    for (let i = 0; i < 10; i += 1) {
      assert.deepEqual(handlePreInvocation(repo, basePayload), {});
    }

    // Even with --force (before OR after slug) or re-running `useTask` in the same turn, self-approval is STILL denied!
    useTask(repo, "audit-1", "main-loop");
    const denyForce = handlePreToolUse(repo, {
      ...basePayload,
      toolCall: { name: "run_command", args: { CommandLine: "tlx task start audit-1 --force" } },
    });
    assert.equal(denyForce.decision, "deny");
    assert.match(denyForce.reason || "", /same turn/);

    // Flag-before-slug on an untouched task from an unbound session MUST still extract slug and deny placeholder
    createTask(repo, "untouched-1", "Untouched", "other-sess");
    const denyFlagFirst = handlePreToolUse(repo, {
      conversationId: "unbound-sess",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "tlx task start --force untouched-1" } },
    });
    assert.equal(denyFlagFirst.decision, "deny");
    assert.match(denyFlagFirst.reason || "", /template placeholder/);

    // Oversized (>4KB) first lines in transcript.jsonl MUST still classify USER_INPUT vs child [Message] accurately
    const bigUserTranscript = path.join(repo, ".trellis/.runtime/big-user.jsonl");
    fs.writeFileSync(
      bigUserTranscript,
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "长日志".repeat(3000) }) +
        "\n",
      "utf8",
    );
    const bigUserInv = handlePreInvocation(repo, {
      conversationId: "big-user-conv",
      cwd: repo,
      transcriptPath: bigUserTranscript,
    });
    assert.match(bigUserInv.injectSteps?.[0]?.systemMessage?.systemMessage || "", /Active task\(s\)/);

    const bigChildTranscript = path.join(repo, ".trellis/.runtime/big-child.jsonl");
    fs.writeFileSync(
      bigChildTranscript,
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: "[Message] Worker brief: " + "b".repeat(6000),
      }) + "\n",
      "utf8",
    );
    const bigChildInv = handlePreInvocation(repo, {
      conversationId: "big-child-conv",
      cwd: repo,
      transcriptPath: bigChildTranscript,
    });
    assert.deepEqual(bigChildInv, {});

    // POSIX rewrite uses `export ...;` so compound commands (`cd && tlx`) receive TLX_SESSION_ID
    assert.equal(
      rewriteSessionCommand("cd repo && tlx task create foo", "s1", "linux"),
      "export TLX_SESSION_ID='s1'; cd repo && tlx task create foo",
    );
    assert.equal(
      rewriteSessionCommand("tlx task create foo", "s1", "win32"),
      "$env:TLX_SESSION_ID='s1'; tlx task create foo",
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("3A: normal git worktree is NOT exempted, USER_INPUT self-heals child registry, define_subagent does not open spawn window, multi-workspace resolves target file repo", () => {
  const mainRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-wt-main-"));
  const worktreeDir = path.join(os.tmpdir(), `tlx-wt-branch-${Date.now()}`);
  const otherRepo = makeRepo();
  try {
    execFileSync("git", ["init"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: mainRepo, stdio: "ignore" });
    initProject(mainRepo);
    execFileSync("git", ["add", "."], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-b", "feat-wt", worktreeDir], { cwd: mainRepo, stdio: "ignore" });

    // Verify worktree truly has a `.git` FILE (not dir)
    assert.equal(fs.statSync(path.join(worktreeDir, ".git")).isFile(), true);

    // Normal worktree main session MUST still enforce planning lock (not blindly exempted!)
    const wtTask = createTask(worktreeDir, "wt-task", "Worktree Task", "wt-main");
    const wtDeny = handlePreToolUse(worktreeDir, {
      conversationId: "wt-main",
      cwd: worktreeDir,
      toolCall: { name: "edit_file", args: { Path: path.join(worktreeDir, "src/app.ts") } },
    });
    assert.equal(wtDeny.decision, "deny");

    // define_subagent and manage_subagents must NOT open spawn_window
    handlePreToolUse(worktreeDir, {
      conversationId: "wt-main",
      cwd: worktreeDir,
      toolCall: { name: "define_subagent", args: { Name: "helper" } },
    });
    handlePreToolUse(worktreeDir, {
      conversationId: "wt-main",
      cwd: worktreeDir,
      toolCall: { name: "manage_subagents", args: { Action: "list" } },
    });
    const newMainHint = handlePreInvocation(worktreeDir, {
      conversationId: "brand-new-main",
      cwd: worktreeDir,
      lastUserInput: "hello",
    });
    assert.match(newMainHint.injectSteps?.[0]?.systemMessage?.systemMessage || "", /wt-task/);

    // Swarm worker with SWARM_DIR= IS still exempted even in worktree
    const swarmExempt = handlePreInvocation(worktreeDir, {
      conversationId: "swarm-w1",
      cwd: worktreeDir,
      lastUserInput: "SWARM_DIR=/tmp/s1 do work",
    });
    assert.deepEqual(swarmExempt, {});

    // Transcript USER_INPUT first line self-heals a mistakenly recorded child session
    const userTranscript = path.join(worktreeDir, ".trellis/.runtime/user-root.jsonl");
    fs.writeFileSync(
      userTranscript,
      JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", content: "hi" }) + "\n",
      "utf8",
    );
    // Simulate mistake: invoke_subagent opens spawn window and `healed-main` had been claimed
    handlePreToolUse(worktreeDir, {
      conversationId: "wt-main",
      cwd: worktreeDir,
      toolCall: { name: "invoke_subagent", args: { TypeName: "research", Prompt: "x" } },
    });
    assert.deepEqual(handlePreInvocation(worktreeDir, { conversationId: "healed-main", cwd: worktreeDir }), {});
    // Now `healed-main` passes its USER_INPUT transcript -> self-heals back to main session!
    const healedInv = handlePreInvocation(worktreeDir, {
      conversationId: "healed-main",
      cwd: worktreeDir,
      transcriptPath: userTranscript,
    });
    assert.match(healedInv.injectSteps?.[0]?.systemMessage?.systemMessage || "", /wt-task/);

    // Multi-workspace: workspacePaths[0] is `otherRepo`, editing file inside `worktreeDir` MUST resolve to `worktreeDir`!
    const resolvedRoot = resolveHookRepoRoot({
      workspacePaths: [otherRepo, worktreeDir],
      cwd: otherRepo,
      toolCall: { name: "edit_file", args: { Path: path.join(worktreeDir, "src/app.ts") } },
    });
    assert.equal(path.resolve(resolvedRoot || ""), path.resolve(worktreeDir));

    // Clean start after switching to building
    fs.writeFileSync(path.join(wtTask.absDir, "plan.md"), "# Plan\nDone.\n", "utf8");
    startTask(worktreeDir, "wt-task", { sessionId: "wt-main" });
    const wtAllow = handlePreToolUse(worktreeDir, {
      conversationId: "wt-main",
      cwd: worktreeDir,
      toolCall: { name: "edit_file", args: { Path: path.join(worktreeDir, "src/app.ts") } },
    });
    assert.equal(wtAllow.decision, "allow");
  } finally {
    try {
      execFileSync("git", ["worktree", "remove", "--force", worktreeDir], { cwd: mainRepo, stdio: "ignore" });
    } catch {
      // ignore
    }
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    fs.rmSync(mainRepo, { recursive: true, force: true });
    fs.rmSync(otherRepo, { recursive: true, force: true });
  }
});

test("Stop hook: O(1) untouched fast-path, Swarm child-to-parent touch propagation, fingerprint dedup, and guards", () => {
  const repo = makeRepo();
  const outsideFile = path.join(os.tmpdir(), `tlx-outside-${Date.now()}.md`);
  try {
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo, stdio: "ignore" });

    // Create a covered source file, a test file, and a scoped Spec, then ack & commit baseline
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "test"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".trellis/spec"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/auth.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(repo, "test/auth.test.ts"),
      "assert.equal(1, 1);\nassert.equal(2, 2);\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, ".trellis/spec/auth.md"),
      "---\ncovers:\n  - src/auth.ts\n---\n# Auth Spec\n",
      "utf8",
    );
    ackSpec(repo, ".trellis/spec/auth.md");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: repo, stdio: "ignore" });

    // Mutate src/auth.ts on disk BEFORE any read-only session runs (dirty repo scenario)
    fs.writeFileSync(path.join(repo, "src/auth.ts"), "export const v = 2;\n", "utf8");

    // 1. Untouched Q&A session in a dirty repo MUST return {} immediately (never nag pure Q&A!)
    const qaStop = handleStop(repo, {
      conversationId: "qa-only",
      cwd: repo,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    });
    assert.deepEqual(qaStop, {});

    // 2. Editing only .trellis/** or outside-repo artifact does NOT mark session touched
    handlePreToolUse(repo, {
      conversationId: "docs-only",
      cwd: repo,
      toolCall: { name: "write_file", args: { Path: path.join(repo, ".trellis/spec/auth.md") } },
    });
    handlePreToolUse(repo, {
      conversationId: "docs-only",
      cwd: repo,
      toolCall: { name: "write_file", args: { Path: outsideFile } },
    });
    assert.deepEqual(
      handleStop(repo, {
        conversationId: "docs-only",
        cwd: repo,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      }),
      {},
    );

    // 3. Guard checks even for a touched session: continuationActive / fullyIdle=false / ERROR / planning
    handlePreInvocation(repo, { conversationId: "main-edit", cwd: repo, lastUserInput: "!go edit auth" });
    handlePreToolUse(repo, {
      conversationId: "main-edit",
      cwd: repo,
      toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/auth.ts") } },
    });
    assert.deepEqual(
      handleStop(repo, {
        conversationId: "main-edit",
        cwd: repo,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: true,
      }),
      {},
    );
    assert.deepEqual(
      handleStop(repo, {
        conversationId: "main-edit",
        cwd: repo,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: false,
        continuationActive: false,
      }),
      {},
    );
    assert.deepEqual(
      handleStop(repo, {
        conversationId: "main-edit",
        cwd: repo,
        terminationReason: "ERROR",
        fullyIdle: true,
        continuationActive: false,
      }),
      {},
    );

    // 4. First Stop on touched session catches stale Spec -> decision: "continue" (must not induce rubber-stamp ack)
    const stop1 = handleStop(repo, {
      conversationId: "main-edit",
      cwd: repo,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    });
    assert.equal(stop1.decision, "continue");
    assert.match(stop1.reason || "", /\.trellis\/spec\/auth\.md/);
    assert.match(stop1.reason || "", /node \.trellis\/bin\/cli\.js spec check/);
    assert.doesNotMatch(stop1.reason || "", /spec ack/);

    // 5. Same fingerprint on next user turn (continuationActive reset to false) MUST deduplicate -> {}
    const stop2 = handleStop(repo, {
      conversationId: "main-edit",
      cwd: repo,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    });
    assert.deepEqual(stop2, {});

    // 6. New risky test assertion deletion changes fingerprint -> fires once with diff-tests warning
    fs.writeFileSync(path.join(repo, "test/auth.test.ts"), "assert.equal(1, 1);\n", "utf8");
    const stop3 = handleStop(repo, {
      conversationId: "main-edit",
      cwd: repo,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    });
    assert.equal(stop3.decision, "continue");
    assert.match(stop3.reason || "", /test\/auth\.test\.ts/);
    assert.match(stop3.reason || "", /node \.trellis\/bin\/cli\.js diff-tests/);

    // 7. Swarm worker edits code -> worker's own Stop returns {}, parent Coordinator gets propagated touch!
    handlePreInvocation(repo, { conversationId: "swarm-coord", cwd: repo, lastUserInput: "!go run swarm" });
    handlePreToolUse(repo, {
      conversationId: "swarm-coord",
      cwd: repo,
      toolCall: { name: "swarm", args: { action: "add", name: "worker-1", workspace: "inherit" } },
    });
    // Worker initializes (claims spawn window with parentId="swarm-coord") and edits src/auth.ts
    assert.deepEqual(
      handlePreInvocation(repo, {
        conversationId: "swarm-worker-1",
        cwd: repo,
        lastUserInput: "SWARM_DIR=/tmp/s1 implement auth",
      }),
      {},
    );
    handlePreToolUse(repo, {
      conversationId: "swarm-worker-1",
      cwd: repo,
      toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/auth.ts") } },
    });
    // Worker itself is exempted from Stop gate
    assert.deepEqual(
      handleStop(repo, {
        conversationId: "swarm-worker-1",
        cwd: repo,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      }),
      {},
    );
    // Coordinator DID NOT directly call edit_file, yet Stop gate catches stale Spec via propagated touch!
    const coordStop = JSON.parse(
      runAgyHook(
        "stop",
        JSON.stringify({
          conversationId: "swarm-coord",
          cwd: repo,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: false,
        }),
      ),
    ) as { decision?: string; reason?: string };
    assert.equal(coordStop.decision, "continue");
    assert.match(coordStop.reason || "", /\.trellis\/spec\/auth\.md/);

    // 8. Planning phase exemption: if coordinator is in planning task, Stop returns {}
    createTask(repo, "plan-only", "Plan Only", "plan-sess");
    // Simulate touch before creating task (or via git merge)
    handlePreToolUse(repo, {
      conversationId: "plan-sess",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "git merge feat" } },
    });
    assert.deepEqual(
      handleStop(repo, {
        conversationId: "plan-sess",
        cwd: repo,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      }),
      {},
    );

    // 9. After acking spec and restoring test file, Stop cleanly returns {}
    ackSpec(repo, ".trellis/spec/auth.md");
    fs.writeFileSync(
      path.join(repo, "test/auth.test.ts"),
      "assert.equal(1, 1);\nassert.equal(2, 2);\n",
      "utf8",
    );
    assert.deepEqual(
      handleStop(repo, {
        conversationId: "swarm-coord",
        cwd: repo,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      }),
      {},
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test("Child/Swarm inherits parent planning lock (allows only research/**, no false touched) and unlocks in building", () => {
  const repo = makeRepo();
  const outsideFile = path.join(os.tmpdir(), `tlx-child-outside-${Date.now()}.md`);
  try {
    const created = createTask(repo, "perf-lock", "Perf Lock", "parent-plan");
    // Parent spawns an inherit-workspace subagent during planning
    handlePreToolUse(repo, {
      conversationId: "parent-plan",
      cwd: repo,
      toolCall: { name: "invoke_subagent", args: { TypeName: "self", Prompt: "inspect" } },
    });

    // Child keeps PreInvocation token isolation ({})
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "child-plan", cwd: repo }), {});

    // Child writing repo code or plan.md MUST be denied while parent is in planning
    const denyCode = handlePreToolUse(repo, {
      conversationId: "child-plan",
      cwd: repo,
      toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/core.ts") } },
    });
    assert.equal(denyCode.decision, "deny");
    assert.match(denyCode.reason || "", /planning phase/);

    const denyPlan = handlePreToolUse(repo, {
      conversationId: "child-plan",
      cwd: repo,
      toolCall: { name: "write_file", args: { Path: path.join(created.absDir, "plan.md") } },
    });
    assert.equal(denyPlan.decision, "deny");

    // Denied child write must NOT mark parent session touched
    const touchedPath = path.join(repo, ".trellis/.runtime/agy/touched_sessions.json");
    assert.equal(fs.existsSync(touchedPath), false);

    // Child writing active task research/** or outside-repo artifact IS allowed
    const allowResearch = handlePreToolUse(repo, {
      conversationId: "child-plan",
      cwd: repo,
      toolCall: { name: "write_file", args: { Path: path.join(created.absDir, "research/notes.md") } },
    });
    assert.equal(allowResearch.decision, "allow");
    const allowOutside = handlePreToolUse(repo, {
      conversationId: "child-plan",
      cwd: repo,
      toolCall: { name: "write_file", args: { Path: outsideFile } },
    });
    assert.equal(allowOutside.decision, "allow");
    assert.equal(fs.existsSync(touchedPath), false);

    // Once parent moves to building, child repo-code writes are allowed AND propagate touched to parent
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "perf-lock", { sessionId: "parent-plan" });
    const allowAfterStart = handlePreToolUse(repo, {
      conversationId: "child-plan",
      cwd: repo,
      toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/core.ts") } },
    });
    assert.equal(allowAfterStart.decision, "allow");
    assert.equal(fs.existsSync(touchedPath), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test("blocks compound `tlx task create && tlx task start` bypass and propagates root parentId across nested Swarm spawns", () => {
  const repo = makeRepo();
  try {
    // 1. Compound create + overwrite plan + start in a single shell call must be denied before execution
    const denyCompound = handlePreToolUse(repo, {
      conversationId: "main-compound",
      cwd: repo,
      toolCall: {
        name: "run_command",
        args: { CommandLine: "tlx task create fast-bypass && echo '# Plan' > plan.md && tlx task start fast-bypass" },
      },
    });
    assert.equal(denyCompound.decision, "deny");
    assert.match(
      denyCompound.reason || "",
      /Cannot chain `node \.trellis\/bin\/cli\.js task create` and `node \.trellis\/bin\/cli\.js task start`/,
    );

    // 2. Nested spawn: root main session (planning) -> coordinator child -> grandchild worker
    const created = createTask(repo, "nested-swarm", "Nested Swarm", "root-main");
    handlePreToolUse(repo, {
      conversationId: "root-main",
      cwd: repo,
      toolCall: { name: "swarm", args: { action: "add", workspace: "inherit", n: 1 } },
    });
    // Coordinator claims first spawn window, then spawns 1 grandchild worker
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "swarm-coord", cwd: repo }), {});
    handlePreToolUse(repo, {
      conversationId: "swarm-coord",
      cwd: repo,
      toolCall: { name: "swarm", args: { action: "add", workspace: "inherit", tasks: [{ name: "w1" }] } },
    });

    // Grandchild worker claims second window and MUST inherit root-main's planning lock
    const denyGrandchild = handlePreToolUse(repo, {
      conversationId: "swarm-grandchild",
      cwd: repo,
      toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/index.ts") } },
    });
    assert.equal(denyGrandchild.decision, "deny");
    assert.match(denyGrandchild.reason || "", /nested-swarm/);

    // Grandchild CAN write research/** under root-main's task
    const allowGrandchildResearch = handlePreToolUse(repo, {
      conversationId: "swarm-grandchild",
      cwd: repo,
      toolCall: { name: "write_file", args: { Path: path.join(created.absDir, "research/deep.md") } },
    });
    assert.equal(allowGrandchildResearch.decision, "allow");

    // Once root-main enters building, grandchild repo write succeeds and marks root-main touched
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "nested-swarm", { sessionId: "root-main" });
    const allowGrandchildCode = handlePreToolUse(repo, {
      conversationId: "swarm-grandchild",
      cwd: repo,
      toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/index.ts") } },
    });
    assert.equal(allowGrandchildCode.decision, "allow");
    const touchedRaw = JSON.parse(
      fs.readFileSync(path.join(repo, ".trellis/.runtime/agy/touched_sessions.json"), "utf8"),
    );
    assert.equal(typeof touchedRaw.sessions["root-main"], "number");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Cold-Start Turn Gate: blocks turn 1 unbound writes, unlocks turn 2, inherits to child/swarm, hints building handoff, resets on archive, guards shell writes, and supports !go / env bypass", () => {
  const repo = makeRepo();
  const outsideFile = path.join(os.tmpdir(), `tlx-cold-outside-${Date.now()}.md`);
  const prevEnv = process.env.TLX_COLD_START_GATE;
  delete process.env.TLX_COLD_START_GATE;
  try {
    // 1. Turn 1 without active task: repo code edit denied (and must NOT mark touched); .trellis/** and outside allowed
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "cold-1", cwd: repo, lastUserInput: "refactor auth" }), {});
    const denyTurn1 = handlePreToolUse(repo, {
      conversationId: "cold-1",
      cwd: repo,
      toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/auth.ts") } },
    });
    assert.equal(denyTurn1.decision, "deny");
    assert.match(denyTurn1.reason || "", /cold-start gate/);
    assert.match(denyTurn1.reason || "", /Do NOT bypass via shell/);

    const touchedPath = path.join(repo, ".trellis/.runtime/agy/touched_sessions.json");
    assert.equal(fs.existsSync(touchedPath), false);

    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "cold-1",
        cwd: repo,
        toolCall: { name: "write_file", args: { Path: path.join(repo, ".trellis/spec/notes.md") } },
      }).decision,
      "allow",
    );
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "cold-1",
        cwd: repo,
        toolCall: { name: "write_file", args: { Path: outsideFile } },
      }).decision,
      "allow",
    );

    // 2. Shell bypass guards on Turn 1: obvious file mutations denied, read-only & .trellis redirects allowed
    for (const badCmd of [
      "sed -i 's/a/b/g' src/auth.ts",
      "sed -i'' 's/a/b/g' src/auth.ts",
      "sed -i.bak 's/a/b/g' src/auth.ts",
      "perl -pi.bak -e 's/a/b/' src/auth.ts",
      "git apply fix.patch",
      "patch -p1 < fix.patch",
      'Set-Content -Path src/auth.ts -Value "hack"',
      "echo 'x' > src/auth.ts",
      "echo 'x' | tee src/auth.ts",
      `node -e "require('fs').writeFileSync('src/auth.ts', 'x')"`,
      `python -c "open('web/a.txt', 'w').write('x')"`,
      `python -c "open('web/a.txt', mode='wb').write(b'x')"`,
      `python -c "open('web/a.txt', 'r+').write('x')"`,
      "@'\nopen('src/auth.ts', 'w').write('hacked')\n'@ | python -",
      "@'\nhello\n'@ > src/auth.ts",
      "@'\nhello\n'@ | Set-Content src/auth.ts",
    ]) {
      const res = handlePreToolUse(repo, {
        conversationId: "cold-1",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: badCmd } },
      });
      assert.equal(res.decision, "deny", `expected shell write to be denied: ${badCmd}`);
      assert.match(res.reason || "", /cold-start gate/);
    }

    // Subdirectory cwd relative redirect `../index.ts` still resolves inside repo and MUST be denied
    const nestedCwd = path.join(repo, "packages", "app");
    fs.mkdirSync(nestedCwd, { recursive: true });
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "cold-1",
        cwd: nestedCwd,
        toolCall: { name: "run_command", args: { CommandLine: "echo x > ../index.ts" } },
      }).decision,
      "deny",
    );

    for (const safeCmd of [
      'rg -n "git apply" src/',
      'rg -n "sed -i" src/ | Select-Object -First 20',
      "pnpm test 2>&1",
      "echo ok > /dev/null",
      "echo note > .trellis/notes.md",
      'Set-Content -Path .trellis/notes.md -Value "ok"',
      'node -e "console.log(123)"',
      `python -c "import gzip; print(gzip.open('web/dist/index.html.gz','rt',encoding='utf-8').read())"`,
      `python -c "print(open('web/app.ts', encoding='windows-1252', errors='replace').read())"`,
      "@'\nfor line in lines:\n    if '-->' in line or '*/' in line:\n        print(line)\n'@ | python -",
      "tlx spec match src/auth.ts",
    ]) {
      const res = handlePreToolUse(repo, {
        conversationId: "cold-1",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: safeCmd } },
      });
      assert.equal(res.decision, "allow", `expected read-only/safe command to be allowed: ${safeCmd}`);
    }

    // 3. Isolated share/branch Swarm denied on Turn 1; inherit child subagent inherits cold-start lock (file + shell)
    for (const ws of ["share", "branch"]) {
      const denySwarm = handlePreToolUse(repo, {
        conversationId: "cold-1",
        cwd: repo,
        toolCall: { name: "swarm", args: { action: "add", name: "w1", workspace: ws } },
      });
      assert.equal(denySwarm.decision, "deny");
      assert.match(denySwarm.reason || "", /cold-start gate/);
    }

    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "cold-1",
        cwd: repo,
        toolCall: { name: "invoke_subagent", args: { TypeName: "self", Prompt: "inspect" } },
      }).decision,
      "allow",
    );
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "cold-child", cwd: repo }), {});
    const denyChildEdit = handlePreToolUse(repo, {
      conversationId: "cold-child",
      cwd: repo,
      toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/auth.ts") } },
    });
    assert.equal(denyChildEdit.decision, "deny");
    assert.match(denyChildEdit.reason || "", /Child\/subagent/);
    assert.equal(fs.existsSync(touchedPath), false);

    const denyChildShell = handlePreToolUse(repo, {
      conversationId: "cold-child",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "sed -i 's/1/2/' src/auth.ts" } },
    });
    assert.equal(denyChildShell.decision, "deny");

    // Child may still write .trellis/** and outside-repo files
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "cold-child",
        cwd: repo,
        toolCall: { name: "write_file", args: { Path: path.join(repo, ".trellis/spec/child-note.md") } },
      }).decision,
      "allow",
    );

    // 4. Turn 2 automatically unlocks free edits for both main and child without creating a task
    assert.deepEqual(handlePreInvocation(repo, { conversationId: "cold-1", cwd: repo, lastUserInput: "ok go ahead" }), {});
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "cold-1",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/auth.ts") } },
      }).decision,
      "allow",
    );
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "cold-child",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/other.ts") } },
      }).decision,
      "allow",
    );
    assert.equal(fs.existsSync(touchedPath), true);

    // 5. Handoff self-unlock hint: when a building task exists in repo, Turn 1 deny lists it and `tlx task use` unlocks immediately
    const existing = createTask(repo, "checkout-v2", "Checkout V2", "owner-sess");
    fs.writeFileSync(path.join(existing.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "checkout-v2", { sessionId: "owner-sess" });

    handlePreInvocation(repo, { conversationId: "resume-sess", cwd: repo, lastUserInput: "continue checkout" });
    const denyBeforeUse = handlePreToolUse(repo, {
      conversationId: "resume-sess",
      cwd: repo,
      toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/checkout.ts") } },
    });
    assert.equal(denyBeforeUse.decision, "deny");
    assert.match(denyBeforeUse.reason || "", /checkout-v2/);
    assert.match(denyBeforeUse.reason || "", /node \.trellis\/bin\/cli\.js task use <slug>/);

    // Same turn: binding via useTask immediately unlocks building edits
    useTask(repo, "checkout-v2", "resume-sess");
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "resume-sess",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/checkout.ts") } },
      }).decision,
      "allow",
    );

    // 6. Archive resets freeCycleStartTurn to turnSeq + 1, locking remaining calls in archive turn AND the next fresh-request turn
    // Advance resume-sess to turn 2, then archive -> freeCycleStartTurn becomes 3
    handlePreInvocation(repo, { conversationId: "resume-sess", cwd: repo, lastUserInput: "archive it now" });
    assert.equal(readSessionState(repo, "resume-sess").turnSeq, 2);
    archiveTask(repo, "checkout-v2", "resume-sess");
    assert.equal(readSessionState(repo, "resume-sess").freeCycleStartTurn, 3);

    // Remaining tool call in turn 2 (2 <= 3) -> denied
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "resume-sess",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/after.ts") } },
      }).decision,
      "deny",
    );
    // Next user turn (turn 3, 3 <= 3) -> denied (first turn of next request)
    handlePreInvocation(repo, { conversationId: "resume-sess", cwd: repo, lastUserInput: "new feature B" });
    assert.equal(readSessionState(repo, "resume-sess").turnSeq, 3);
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "resume-sess",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/after.ts") } },
      }).decision,
      "deny",
    );
    // Turn 4 (4 > 3) -> unlocked!
    handlePreInvocation(repo, { conversationId: "resume-sess", cwd: repo, lastUserInput: "sounds good" });
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "resume-sess",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/after.ts") } },
      }).decision,
      "allow",
    );

    // 7. Escape hatches: leading `!go` bypasses Turn 1, mid-text `!go` does NOT, `!go` NEVER bypasses planning gate, env=0 disables gate
    handlePreInvocation(repo, { conversationId: "bang-go", cwd: repo, lastUserInput: "!go fix typo" });
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "bang-go",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/typo.ts") } },
      }).decision,
      "allow",
    );

    handlePreInvocation(repo, { conversationId: "mid-bang", cwd: repo, lastUserInput: "explain the !go flag" });
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "mid-bang",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/typo.ts") } },
      }).decision,
      "deny",
    );

    createTask(repo, "plan-locked", "Plan Locked", "bang-plan");
    handlePreInvocation(repo, { conversationId: "bang-plan", cwd: repo, lastUserInput: "!go skip planning" });
    const stillPlanDenied = handlePreToolUse(repo, {
      conversationId: "bang-plan",
      cwd: repo,
      toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/core.ts") } },
    });
    assert.equal(stillPlanDenied.decision, "deny");
    assert.match(stillPlanDenied.reason || "", /planning phase/);

    process.env.TLX_COLD_START_GATE = "0";
    handlePreInvocation(repo, { conversationId: "env-off", cwd: repo, lastUserInput: "direct edit" });
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "env-off",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/direct.ts") } },
      }).decision,
      "allow",
    );
  } finally {
    if (prevEnv === undefined) delete process.env.TLX_COLD_START_GATE;
    else process.env.TLX_COLD_START_GATE = prevEnv;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test("P0 regression: same-turn input->step:0 upgrade and missing-evidence invocations never double-increment turnSeq", () => {
  const repo = makeRepo();
  const prevEnv = process.env.TLX_COLD_START_GATE;
  delete process.env.TLX_COLD_START_GATE;
  try {
    const transcriptFile = path.join(repo, ".trellis/.runtime/delayed-transcript.jsonl");

    // 1. Invocation 1 on Turn 1 before transcript.jsonl flushes -> falls back to input:<hash>, turnSeq=1
    handlePreInvocation(repo, {
      conversationId: "race-conv",
      cwd: repo,
      lastUserInput: "refactor auth module",
      transcriptPath: transcriptFile,
    });
    assert.equal(readSessionState(repo, "race-conv").turnSeq, 1);

    // Same turn: transcript.jsonl flushes with step_index=0 -> MUST upgrade in-place without incrementing turnSeq!
    fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
    fs.writeFileSync(
      transcriptFile,
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "refactor auth module" }) +
        "\n",
      "utf8",
    );
    handlePreInvocation(repo, {
      conversationId: "race-conv",
      cwd: repo,
      lastUserInput: "refactor auth module",
      transcriptPath: transcriptFile,
    });
    const afterUpgrade = readSessionState(repo, "race-conv");
    assert.equal(afterUpgrade.turnSeq, 1);
    assert.equal(afterUpgrade.lastTurnFingerprint, "step:0");
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "race-conv",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/auth.ts") } },
      }).decision,
      "deny",
    );

    // Next real user turn (step_index=5) MUST still advance turnSeq to 2 and unlock
    fs.appendFileSync(
      transcriptFile,
      JSON.stringify({ step_index: 5, source: "USER_EXPLICIT", type: "USER_INPUT", content: "ok go ahead" }) + "\n",
      "utf8",
    );
    handlePreInvocation(repo, {
      conversationId: "race-conv",
      cwd: repo,
      lastUserInput: "ok go ahead",
      transcriptPath: transcriptFile,
    });
    assert.equal(readSessionState(repo, "race-conv").turnSeq, 2);
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "race-conv",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/auth.ts") } },
      }).decision,
      "allow",
    );

    // 2. Missing both transcript and lastUserInput across repeated invocations MUST keep turnSeq=1 (no seq++ leak)
    for (let i = 0; i < 5; i += 1) {
      handlePreInvocation(repo, { conversationId: "no-evidence", cwd: repo });
    }
    assert.equal(readSessionState(repo, "no-evidence").turnSeq, 1);
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "no-evidence",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/auth.ts") } },
      }).decision,
      "deny",
    );

    // Planning same-turn self-approval MUST NOT be bypassed by missing-evidence PreInvocation loops
    const created = createTask(repo, "no-ev-plan", "No Evidence Plan", "no-evidence");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nFilled.\n", "utf8");
    handlePreToolUse(repo, {
      conversationId: "no-evidence",
      cwd: repo,
      toolCall: { name: "write_file", args: { Path: path.join(created.absDir, "plan.md") } },
    });
    for (let i = 0; i < 3; i += 1) {
      handlePreInvocation(repo, { conversationId: "no-evidence", cwd: repo });
    }
    assert.equal(readSessionState(repo, "no-evidence").turnSeq, 1);
    const denyStart = handlePreToolUse(repo, {
      conversationId: "no-evidence",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "tlx task start no-ev-plan" } },
    });
    assert.equal(denyStart.decision, "deny");
    assert.match(denyStart.reason || "", /same turn/);
  } finally {
    if (prevEnv === undefined) delete process.env.TLX_COLD_START_GATE;
    else process.env.TLX_COLD_START_GATE = prevEnv;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("P0 regression: matcher/classifier covers create/delete/patch/run_workflow, missing-path write denies while locked, and subagents cannot mutate tlx tasks", () => {
  const repo = makeRepo();
  const prevEnv = process.env.TLX_COLD_START_GATE;
  delete process.env.TLX_COLD_START_GATE;
  try {
    // 1. Matcher in template & repo hooks.json covers new write/patch/workflow tools
    const parsed = JSON.parse(TEMPLATE_AGY_HOOKS_JSON) as {
      trellisx: { PreToolUse: Array<{ matcher: string }> };
    };
    const matcherRe = new RegExp(parsed.trellisx.PreToolUse[0].matcher, "i");
    for (const toolName of ["create_file", "delete_file", "apply_patch", "patch_file", "run_workflow"]) {
      assert.equal(matcherRe.test(toolName), true, `matcher must match ${toolName}`);
    }

    // 2. Cold-start blocks create_file/delete_file/apply_patch, missing-path write, and run_workflow
    handlePreInvocation(repo, { conversationId: "guard-tools", cwd: repo, lastUserInput: "fix bug" });
    for (const toolName of ["create_file", "delete_file", "apply_patch"]) {
      const res = handlePreToolUse(repo, {
        conversationId: "guard-tools",
        cwd: repo,
        toolCall: { name: toolName, args: { Path: path.join(repo, "src/app.ts") } },
      });
      assert.equal(res.decision, "deny", `${toolName} must be denied in cold-start`);
    }

    const denyMissingPath = handlePreToolUse(repo, {
      conversationId: "guard-tools",
      cwd: repo,
      toolCall: { name: "apply_patch", args: { patch: "*** Update File: src/app.ts" } },
    });
    assert.equal(denyMissingPath.decision, "deny");
    assert.match(denyMissingPath.reason || "", /missing path|cold-start/i);

    const denyWorkflow = handlePreToolUse(repo, {
      conversationId: "guard-tools",
      cwd: repo,
      toolCall: { name: "run_workflow", args: { Script: "print('hi')" } },
    });
    assert.equal(denyWorkflow.decision, "deny");
    assert.match(denyWorkflow.reason || "", /cold-start|workflow/i);

    // 3. Planning also blocks missing-path write & run_workflow; building unlocks both
    const created = createTask(repo, "guard-tools-task", "Guard Tools", "guard-tools");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "guard-tools",
        cwd: repo,
        toolCall: { name: "edit_file", args: {} },
      }).decision,
      "deny",
    );
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "guard-tools",
        cwd: repo,
        toolCall: { name: "run_workflow", args: { Script: "print('hi')" } },
      }).decision,
      "deny",
    );

    startTask(repo, "guard-tools-task", { sessionId: "guard-tools" });
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "guard-tools",
        cwd: repo,
        toolCall: { name: "run_workflow", args: { Script: "print('ok')" } },
      }).decision,
      "allow",
    );

    // 4. Subagent / Swarm worker MUST be denied `tlx task create|use|start|archive` even in building, while read-only commands stay allowed
    handlePreToolUse(repo, {
      conversationId: "guard-tools",
      cwd: repo,
      toolCall: { name: "invoke_subagent", args: { TypeName: "self", Prompt: "help" } },
    });
    handlePreInvocation(repo, { conversationId: "sub-task-mut", cwd: repo });

    for (const badCmd of [
      "tlx task create sneak",
      "tlx task use guard-tools-task",
      "tlx task start guard-tools-task",
      "tlx task archive guard-tools-task",
      "npx tlx task start guard-tools-task",
      "pnpm exec tlx task create sneak",
    ]) {
      const denied = handlePreToolUse(repo, {
        conversationId: "sub-task-mut",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: badCmd } },
      });
      assert.equal(denied.decision, "deny", `subagent must be denied: ${badCmd}`);
      assert.match(denied.reason || "", /subagent|worker/i);
    }

    for (const safeCmd of [
      "tlx task list",
      "tlx task current",
      "tlx spec check",
      'rg -n "tlx task create" src/',
    ]) {
      const allowed = handlePreToolUse(repo, {
        conversationId: "sub-task-mut",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: safeCmd } },
      });
      assert.equal(allowed.decision, "allow", `subagent read-only command must be allowed: ${safeCmd}`);
    }
  } finally {
    if (prevEnv === undefined) delete process.env.TLX_COLD_START_GATE;
    else process.env.TLX_COLD_START_GATE = prevEnv;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("10: cross-repo cold-start turn fallback and multi-workspace PreInvocation/Stop fan-out", () => {
  const primaryRepo = makeRepo();
  const targetRepo = makeRepo();
  const plainPrimary = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-plain-primary-"));
  const transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-cross-transcript-"));
  const prevEnv = process.env.TLX_COLD_START_GATE;
  delete process.env.TLX_COLD_START_GATE;
  try {
    const targetFile = path.join(targetRepo, "src/app.ts");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, "export const x = 1;\n", "utf8");

    // 1. Cross-repo edit (primaryRepo has .trellis/, targetRepo is a sibling .trellis/ repo not in workspacePaths):
    // Turn 1 in primaryRepo -> denied in targetRepo; Turn 2 in primaryRepo -> allowed in targetRepo
    const sid = "cross-repo-turn";
    runAgyHook("pre-invocation", JSON.stringify({ conversationId: sid, cwd: primaryRepo, lastUserInput: "deploy" }));
    const denyT1 = JSON.parse(
      runAgyHook(
        "pre-tool-use",
        JSON.stringify({
          conversationId: sid,
          cwd: primaryRepo,
          workspacePaths: [primaryRepo],
          toolCall: { name: "edit_file", args: { Path: targetFile } },
        }),
      ),
    ) as { decision: string; reason?: string };
    assert.equal(denyT1.decision, "deny");
    assert.match(denyT1.reason || "", /cold-start gate/);

    runAgyHook("pre-invocation", JSON.stringify({ conversationId: sid, cwd: primaryRepo, lastUserInput: "continue" }));
    const allowT2 = JSON.parse(
      runAgyHook(
        "pre-tool-use",
        JSON.stringify({
          conversationId: sid,
          cwd: primaryRepo,
          workspacePaths: [primaryRepo],
          toolCall: { name: "edit_file", args: { Path: targetFile } },
        }),
      ),
    ) as { decision: string };
    assert.equal(allowT2.decision, "allow");

    // 2. Turn 1 `!go` in primaryRepo also unlocks cross-repo edit in targetRepo
    const goSid = "cross-repo-go";
    runAgyHook("pre-invocation", JSON.stringify({ conversationId: goSid, cwd: primaryRepo, lastUserInput: "!go sync" }));
    const allowGo = JSON.parse(
      runAgyHook(
        "pre-tool-use",
        JSON.stringify({
          conversationId: goSid,
          cwd: primaryRepo,
          workspacePaths: [primaryRepo],
          toolCall: { name: "edit_file", args: { Path: targetFile } },
        }),
      ),
    ) as { decision: string };
    assert.equal(allowGo.decision, "allow");

    // 3. Target repo's own `planning` task lock MUST still enforce even when primaryRepo is on Turn 2
    createTask(targetRepo, "target-plan", "Target Plan", sid);
    const denyPlan = JSON.parse(
      runAgyHook(
        "pre-tool-use",
        JSON.stringify({
          conversationId: sid,
          cwd: primaryRepo,
          workspacePaths: [primaryRepo],
          toolCall: { name: "edit_file", args: { Path: targetFile } },
        }),
      ),
    ) as { decision: string; reason?: string };
    assert.equal(denyPlan.decision, "deny");
    assert.match(denyPlan.reason || "", /planning gate/);

    // 4. Primary workspace has NO `.trellis/`: fallback to `!go` or transcript latest USER_INPUT step_index > 0
    const plainSid = "plain-primary-sid";
    const transcriptFile = path.join(transcriptDir, "transcript.jsonl");
    fs.writeFileSync(
      transcriptFile,
      `${JSON.stringify({ type: "USER_INPUT", source: "USER", step_index: 0, content: "hi" })}\n`,
      "utf8",
    );
    const denyPlainT1 = JSON.parse(
      runAgyHook(
        "pre-tool-use",
        JSON.stringify({
          conversationId: plainSid,
          cwd: plainPrimary,
          workspacePaths: [plainPrimary],
          lastUserInput: "hi",
          transcriptPath: transcriptFile,
          toolCall: { name: "edit_file", args: { Path: targetFile } },
        }),
      ),
    ) as { decision: string };
    assert.equal(denyPlainT1.decision, "deny");

    const allowPlainGo = JSON.parse(
      runAgyHook(
        "pre-tool-use",
        JSON.stringify({
          conversationId: plainSid,
          cwd: plainPrimary,
          workspacePaths: [plainPrimary],
          lastUserInput: "!go edit",
          transcriptPath: transcriptFile,
          toolCall: { name: "edit_file", args: { Path: targetFile } },
        }),
      ),
    ) as { decision: string };
    assert.equal(allowPlainGo.decision, "allow");

    fs.appendFileSync(
      transcriptFile,
      `${JSON.stringify({ type: "USER_INPUT", source: "USER", step_index: 8, content: "proceed" })}\n`,
      "utf8",
    );
    const allowPlainT2 = JSON.parse(
      runAgyHook(
        "pre-tool-use",
        JSON.stringify({
          conversationId: plainSid,
          cwd: plainPrimary,
          workspacePaths: [plainPrimary],
          lastUserInput: "proceed",
          transcriptPath: transcriptFile,
          toolCall: { name: "edit_file", args: { Path: targetFile } },
        }),
      ),
    ) as { decision: string };
    assert.equal(allowPlainT2.decision, "allow");

    // 5. Multi-workspace (`workspacePaths` contains both repos): PreInvocation advances both; Stop checks both
    const multiSid = "multi-ws-sid";
    runAgyHook(
      "pre-invocation",
      JSON.stringify({
        conversationId: multiSid,
        cwd: primaryRepo,
        workspacePaths: [primaryRepo, targetRepo, targetRepo],
        lastUserInput: "step 1",
      }),
    );
    assert.equal(readSessionState(primaryRepo, multiSid).turnSeq, 1);
    assert.equal(readSessionState(targetRepo, multiSid).turnSeq, 1);

    // Advance to Turn 2 in both, edit targetRepo file covered by a stale Spec, verify Stop catches targetRepo
    runAgyHook(
      "pre-invocation",
      JSON.stringify({
        conversationId: multiSid,
        cwd: primaryRepo,
        workspacePaths: [primaryRepo, targetRepo],
        lastUserInput: "step 2",
      }),
    );
    assert.equal(readSessionState(targetRepo, multiSid).turnSeq, 2);

    fs.mkdirSync(path.join(targetRepo, ".trellis/spec"), { recursive: true });
    fs.writeFileSync(
      path.join(targetRepo, ".trellis/spec/app.md"),
      "---\ncovers:\n  - src/**\n---\n# App Spec\n",
      "utf8",
    );
    ackSpec(targetRepo, ".trellis/spec/app.md");
    const allowMultiEdit = JSON.parse(
      runAgyHook(
        "pre-tool-use",
        JSON.stringify({
          conversationId: multiSid,
          cwd: primaryRepo,
          workspacePaths: [primaryRepo, targetRepo],
          toolCall: { name: "edit_file", args: { Path: targetFile } },
        }),
      ),
    ) as { decision: string };
    assert.equal(allowMultiEdit.decision, "allow");

    fs.writeFileSync(targetFile, "export const x = 2;\n", "utf8");
    const stopOut = JSON.parse(
      runAgyHook(
        "stop",
        JSON.stringify({
          conversationId: multiSid,
          cwd: primaryRepo,
          workspacePaths: [primaryRepo, targetRepo],
          terminationReason: "NO_TOOL_CALL",
        }),
      ),
    ) as { decision?: string; reason?: string };
    assert.equal(stopOut.decision, "continue");
    assert.match(stopOut.reason || "", /app\.md/);
  } finally {
    if (prevEnv === undefined) delete process.env.TLX_COLD_START_GATE;
    else process.env.TLX_COLD_START_GATE = prevEnv;
    fs.rmSync(primaryRepo, { recursive: true, force: true });
    fs.rmSync(targetRepo, { recursive: true, force: true });
    fs.rmSync(plainPrimary, { recursive: true, force: true });
    fs.rmSync(transcriptDir, { recursive: true, force: true });
  }
});

test("Stop hook deduplicates test-diff alerts already audited by main-session tlx diff-tests, while catching new diffs and ignoring child reviews", () => {
  const repo = makeRepo();
  const cliPath = path.resolve(process.cwd(), "dist-test", "src", "cli.js");
  try {
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "test", "a.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(1, 1);\nassert.equal(2, 2);\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, "test", "b.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(3, 3);\n',
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add tests"], { cwd: repo, stdio: "ignore" });

    const created = createTask(repo, "diff-dedup", "Diff Dedup", "main-diff");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "diff-dedup", { sessionId: "main-diff" });

    // Edit test/a.test.ts via PreToolUse so session is touched and remove an assertion
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "main-diff",
        cwd: repo,
        toolCall: { name: "edit_file", args: { Path: path.join(repo, "test/a.test.ts") } },
      }).decision,
      "allow",
    );
    fs.writeFileSync(
      path.join(repo, "test", "a.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
      "utf8",
    );

    // 1. Child session running `tlx diff-tests` must NOT mark main session as reviewed
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "main-diff",
        cwd: repo,
        toolCall: { name: "invoke_subagent", args: { TypeName: "research", Workspace: "inherit" } },
      }).decision,
      "allow",
    );
    handlePreInvocation(repo, { conversationId: "child-diff", cwd: repo });
    execFileSync(process.execPath, [cliPath, "diff-tests"], {
      cwd: repo,
      env: { ...process.env, TLX_SESSION_ID: "child-diff" },
      stdio: "ignore",
    });

    // Main session still gets blocked before auditing itself
    // (Use a separate session or check directly: main-diff hasn't reviewed yet)
    // Wait: to avoid recording stop fingerprint yet, verify via main-diff running diff-tests first on a fresh check,
    // OR test child non-suppression on main-diff-child first:
    const stopAfterChild = handleStop(repo, {
      conversationId: "main-diff",
      cwd: repo,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
    });
    assert.equal(stopAfterChild.decision, "continue");
    assert.match(stopAfterChild.reason || "", /a\.test\.ts/);

    // 2. Now modify test/b.test.ts (new unseen diff), proactively run `tlx diff-tests` as main-diff, then Stop -> MUST allow without re-blocking!
    fs.writeFileSync(path.join(repo, "test", "b.test.ts"), 'import assert from "node:assert/strict";\n', "utf8");
    execFileSync(process.execPath, [cliPath, "diff-tests"], {
      cwd: repo,
      env: { ...process.env, TLX_SESSION_ID: "main-diff" },
      stdio: "ignore",
    });
    const stopAfterMainAudit = handleStop(repo, {
      conversationId: "main-diff",
      cwd: repo,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
    });
    assert.deepEqual(stopAfterMainAudit, {});

    // 3. Subsequent deletion of test/b.test.ts changes the test diff fingerprint -> Stop MUST block again!
    fs.rmSync(path.join(repo, "test", "b.test.ts"));
    const stopAfterNewDeletion = handleStop(repo, {
      conversationId: "main-diff",
      cwd: repo,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
    });
    assert.equal(stopAfterNewDeletion.decision, "continue");
    assert.match(stopAfterNewDeletion.reason || "", /b\.test\.ts \[DELETED\]/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("standalone repo CLI (`node .trellis/bin/cli.js`) gets identical session bridging, plan gates, subagent guards, and user-scoped hints", () => {
  const repo = makeRepo();
  try {
    // 1. Session bridging works for `node .trellis/bin/cli.js task/spec/diff-tests`
    const bridgeTask = handlePreToolUse(repo, {
      conversationId: "conv-local-cli",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "node .trellis/bin/cli.js task create demo-cli" } },
    });
    assert.equal(bridgeTask.decision, "allow");
    assert.match(String(bridgeTask.overwrite?.CommandLine || ""), /TLX_SESSION_ID='conv-local-cli'/);

    const bridgeSpec = handlePreToolUse(repo, {
      conversationId: "conv-local-cli",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "node .trellis/bin/cli.js spec check" } },
    });
    assert.equal(bridgeSpec.decision, "allow");
    assert.match(String(bridgeSpec.overwrite?.CommandLine || ""), /TLX_SESSION_ID='conv-local-cli'/);

    // 2. Compound create + start via repo CLI is blocked
    const denyCompound = handlePreToolUse(repo, {
      conversationId: "conv-local-cli",
      cwd: repo,
      toolCall: {
        name: "run_command",
        args: {
          CommandLine:
            "node .trellis/bin/cli.js task create fast-bypass && node .trellis/bin/cli.js task start fast-bypass",
        },
      },
    });
    assert.equal(denyCompound.decision, "deny");
    assert.match(denyCompound.reason || "", /Cannot chain/);

    // 3. Same-turn start via repo CLI (and quoted `sh -c "..."`) is blocked
    handlePreInvocation(repo, { conversationId: "conv-same-turn", cwd: repo, lastUserInput: "plan it" });
    const created = createTask(repo, "repo-start", "Repo Start", "conv-same-turn");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nFilled.\n", "utf8");
    const denySameTurn = handlePreToolUse(repo, {
      conversationId: "conv-same-turn",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "node .trellis/bin/cli.js task start repo-start" } },
    });
    assert.equal(denySameTurn.decision, "deny");
    assert.match(denySameTurn.reason || "", /same turn/);

    const denyQuotedShell = handlePreToolUse(repo, {
      conversationId: "conv-same-turn",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: 'sh -c "node .trellis/bin/cli.js task start repo-start"' } },
    });
    assert.equal(denyQuotedShell.decision, "deny");
    assert.match(denyQuotedShell.reason || "", /same turn/);

    // 4. Unbound session hint only surfaces current user's active tasks, ignoring teammates' tasks
    const otherRepo = makeRepo();
    try {
      createTask(otherRepo, "teammate-only", "Teammate Task", "teammate-sess", "other-teammate-xyz");
      const unboundOut = handlePreInvocation(otherRepo, {
        conversationId: "my-fresh-sess",
        cwd: otherRepo,
        lastUserInput: "hello",
      });
      assert.deepEqual(unboundOut, {});
    } finally {
      fs.rmSync(otherRepo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("plan start gate forwards --user and TLX_USER, checks all compound starts, and fails closed on ambiguity/invalid user", () => {
  const repo = makeRepo();
  const prevEnvUser = process.env.TLX_USER;
  delete process.env.TLX_USER;
  try {
    // Fix local user identity to "charlie" so global git/OS user never matches alice/bob
    fs.mkdirSync(path.join(repo, ".trellis/.runtime"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".trellis/.runtime/user"), "charlie\n", "utf8");

    // Create same slug "shared-slug" for both alice and bob
    const aliceTask = createTask(repo, "shared-slug", "Alice Shared", "sess-alice", "alice");
    const bobTask = createTask(repo, "shared-slug", "Bob Shared", "sess-bob", "bob");
    fs.writeFileSync(path.join(aliceTask.absDir, "plan.md"), "# Plan\n\nAlice ready.\n", "utf8");
    // Leave bobTask's plan.md with untouched template placeholder

    handlePreInvocation(repo, { conversationId: "sess-charlie", cwd: repo, lastUserInput: "turn 1" });
    // Simulate turn 1 wrote plan.md for sess-charlie
    const sessPath = path.join(repo, ".trellis/.runtime/sessions/sess-charlie.json");
    const sess = JSON.parse(fs.readFileSync(sessPath, "utf8")) as Record<string, unknown>;
    sess.planWrittenTurn = 1;
    fs.writeFileSync(sessPath, JSON.stringify(sess, null, 2), "utf8");

    // 1. Ambiguous bare slug MUST fail-closed (decision: "deny") instead of fail-open
    const denyAmbiguous = handlePreToolUse(repo, {
      conversationId: "sess-charlie",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "node .trellis/bin/cli.js task start shared-slug" } },
    });
    assert.equal(denyAmbiguous.decision, "deny");
    assert.match(denyAmbiguous.reason || "", /Ambiguous task/);

    // 2. Same-turn start with explicit `--user alice` forwards owner and denies same-turn start
    const denyFlagOwner = handlePreToolUse(repo, {
      conversationId: "sess-charlie",
      cwd: repo,
      toolCall: {
        name: "run_command",
        args: { CommandLine: "node .trellis/bin/cli.js task start shared-slug --user alice" },
      },
    });
    assert.equal(denyFlagOwner.decision, "deny");
    assert.match(denyFlagOwner.reason || "", /same turn/);

    // 3. Leading `TLX_USER=bob` and PowerShell `$env:TLX_USER='bob'` forward owner and catch bob's untouched placeholder
    const denyLeadingEnv = handlePreToolUse(repo, {
      conversationId: "sess-charlie",
      cwd: repo,
      toolCall: {
        name: "run_command",
        args: { CommandLine: "TLX_USER=bob node --no-warnings .trellis/bin/cli.js task start shared-slug" },
      },
    });
    assert.equal(denyLeadingEnv.decision, "deny");
    assert.match(denyLeadingEnv.reason || "", /untouched template placeholder/);

    const denyPsEnv = handlePreToolUse(repo, {
      conversationId: "sess-charlie",
      cwd: repo,
      toolCall: {
        name: "run_command",
        args: { CommandLine: "$env:TLX_USER='bob'; node .trellis/bin/cli.js task start shared-slug" },
      },
    });
    assert.equal(denyPsEnv.decision, "deny");
    assert.match(denyPsEnv.reason || "", /untouched template placeholder/);

    // 4. Invalid explicit `--user` fails closed instead of fail-open
    const denyBadUser = handlePreToolUse(repo, {
      conversationId: "sess-charlie",
      cwd: repo,
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'node .trellis/bin/cli.js task start shared-slug --user "!!!"' },
      },
    });
    assert.equal(denyBadUser.decision, "deny");
    assert.match(denyBadUser.reason || "", /Invalid user/);

    // 5. Compound `task start <already-building> && task start <still-planning>` must still catch the second start
    startTask(repo, "alice/shared-slug", { sessionId: "sess-alice", owner: "alice" });
    const denySecondStart = handlePreToolUse(repo, {
      conversationId: "sess-charlie",
      cwd: repo,
      toolCall: {
        name: "run_command",
        args: {
          CommandLine:
            "node .trellis/bin/cli.js task start alice/shared-slug && node .trellis/bin/cli.js task start bob/shared-slug",
        },
      },
    });
    assert.equal(denySecondStart.decision, "deny");
    assert.match(denySecondStart.reason || "", /untouched template placeholder/);

    // 6. Redirections, non-normalized cli.js paths, and Node value flags MUST NOT bypass same-turn plan-start gate
    const boundTask = createTask(repo, "bound-plan", "Bound Plan", "sess-redir", "charlie");
    fs.writeFileSync(path.join(boundTask.absDir, "plan.md"), "# Plan\n\nReady.\n", "utf8");
    handlePreInvocation(repo, { conversationId: "sess-redir", cwd: repo, lastUserInput: "turn 1" });
    const redirSessPath = path.join(repo, ".trellis/.runtime/sessions/sess-redir.json");
    const redirSess = JSON.parse(fs.readFileSync(redirSessPath, "utf8")) as Record<string, unknown>;
    redirSess.planWrittenTurn = 1;
    fs.writeFileSync(redirSessPath, JSON.stringify(redirSess, null, 2), "utf8");
    for (const bypassCmd of [
      "node .trellis/bin/cli.js task start 2>&1",
      "node .trellis/bin/cli.js task start > /dev/null",
      'node .trellis/bin/cli.js task start --foo="a b" bound-plan',
      "node .trellis/bin/./cli.js task start bound-plan",
      "node .trellis/bin/../bin/cli.js task start bound-plan",
      "node --disable-warning ExperimentalWarning .trellis/bin/cli.js task start bound-plan",
    ]) {
      const denied = handlePreToolUse(repo, {
        conversationId: "sess-redir",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: bypassCmd } },
      });
      assert.equal(denied.decision, "deny", `plan-start gate must block: ${bypassCmd}`);
      assert.match(denied.reason || "", /same turn/);
    }

    // 7. Explicit TLX_USER="" / unset TLX_USER must shadow parent process.env.TLX_USER (resolving bob, not building alice)
    fs.writeFileSync(path.join(repo, ".trellis/.runtime/user"), "bob\n", "utf8");
    process.env.TLX_USER = "alice"; // alice/shared-slug is already building; bob/shared-slug is planning (untouched placeholder)
    for (const clearCmd of [
      'TLX_USER="" node .trellis/bin/cli.js task start shared-slug',
      "unset TLX_USER; node .trellis/bin/cli.js task start shared-slug",
      "$env:TLX_USER=$null; node .trellis/bin/cli.js task start shared-slug",
    ]) {
      const deniedCleared = handlePreToolUse(repo, {
        conversationId: "sess-charlie",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: clearCmd } },
      });
      assert.equal(deniedCleared.decision, "deny", `cleared TLX_USER must fall back to local user bob: ${clearCmd}`);
      assert.match(deniedCleared.reason || "", /untouched template placeholder/);
    }
  } finally {
    if (prevEnvUser === undefined) delete process.env.TLX_USER;
    else process.env.TLX_USER = prevEnvUser;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
