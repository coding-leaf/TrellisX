import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
import {
  advanceSessionTurn,
  bindSessionToTask,
  computeInputFingerprint,
  readSessionState,
  resetSessionsForArchivedTask,
} from "../src/core/session.js";
import { ackSpec } from "../src/core/spec.js";
import { createTask, startTask } from "../src/core/task.js";
import { handlePreInvocation, handlePreToolUse, handleStop } from "../src/hooks/agy.js";
import {
  AGY_PRE_TOOL_USE_MATCHER as GUARD_MATCHER,
  classifyAgyTool,
  evaluateShellCommand,
  resolveWriteGuard,
} from "../src/hooks/agy-guard.js";
import { isSessionTouched, readActiveSpawnParent } from "../src/hooks/agy-runtime.js";
import { analyzeShellWrite, isGitMutationCommand } from "../src/hooks/shell.js";
import { AGY_PRE_TOOL_USE_MATCHER as TEMPLATE_MATCHER } from "../src/templates/content.js";

function makeRepo(withGit = false): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-guard-test-"));
  if (withGit) {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  }
  initProject(dir);
  return dir;
}

test("shell.ts extracts all explicit targets across compound commands, skips null sinks/fd dups, and detects git revert", () => {
  const baseCwd = path.resolve(os.tmpdir(), "tlx-shell-base");
  const outsideFile = path.resolve(os.tmpdir(), "tlx-outside-scratch.txt");

  const multi = analyzeShellWrite(
    `echo a >> sub/one.txt 2>&1 && echo b | tee sub/two.txt /dev/null; Set-Content -Path "${outsideFile}" -Value ok`,
    baseCwd,
  );
  assert.equal(multi.opaqueWriteReason, null);
  assert.deepEqual(
    multi.explicitTargets.map((t) => t.absTarget),
    [path.resolve(baseCwd, "sub/one.txt"), path.resolve(baseCwd, "sub/two.txt"), outsideFile],
  );

  const mixed = analyzeShellWrite(`echo a > .trellis/tasks/t/plan.md && sed -i 's/x/y/' src/a.ts`, baseCwd);
  assert.equal(mixed.explicitTargets.length, 1);
  assert.equal(mixed.opaqueWriteReason, "sed -i");

  assert.equal(isGitMutationCommand("git revert HEAD --no-edit"), true);
  assert.equal(isGitMutationCommand("git merge feature && git status"), true);
  assert.equal(isGitMutationCommand("git apply patch.diff"), true);
  assert.equal(isGitMutationCommand("git cherry-pick abc123"), true);
  assert.equal(isGitMutationCommand("git status && git diff --stat"), false);
});

test("session.ts state transitions: turn advance, !go bypass, useTask planWrittenTurn rule, and archive reset", () => {
  const repo = makeRepo();
  try {
    const sess = readSessionState(repo, "s-unit");
    assert.equal(sess.turnSeq, 0);
    assert.equal(sess.freeCycleStartTurn, 1);

    // Turn 1
    assert.equal(advanceSessionTurn(sess, "step:1", "hello"), true);
    assert.equal(sess.turnSeq, 1);
    // Same fingerprint is a no-op
    assert.equal(advanceSessionTurn(sess, "step:1", "hello"), false);
    assert.equal(sess.turnSeq, 1);
    // Leading !go unlocks current turn
    assert.equal(advanceSessionTurn(sess, "step:1", "!go quick fix"), true);
    assert.equal(sess.freeCycleStartTurn, 0);

    // Create binds and records planWrittenTurn = turnSeq
    const afterCreate = bindSessionToTask(repo, "s-unit", ".trellis/tasks/2026-12-04-a", "a", "create");
    assert.equal(afterCreate.planWrittenTurn, 0);
    // Re-binding same task via use preserves planWrittenTurn
    const afterSameUse = bindSessionToTask(repo, "s-unit", ".trellis/tasks/2026-12-04-a", "a", "use");
    assert.equal(afterSameUse.planWrittenTurn, 0);
    // Switching task via use clears planWrittenTurn
    const afterSwitchUse = bindSessionToTask(repo, "s-unit", ".trellis/tasks/2026-12-04-b", "b", "use");
    assert.equal(afterSwitchUse.planWrittenTurn, null);

    // Archive resets task pointer and re-locks freeCycleStartTurn
    resetSessionsForArchivedTask(repo, ".trellis/tasks/2026-12-04-b");
    const afterArchive = readSessionState(repo, "s-unit");
    assert.equal(afterArchive.taskDir, null);
    assert.equal(afterArchive.slug, null);
    assert.equal(afterArchive.freeCycleStartTurn, Math.max(1, afterArchive.turnSeq + 1));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("agy-guard.ts single-source matcher, tool classifier, and atomic compound shell evaluation", () => {
  assert.equal(GUARD_MATCHER, TEMPLATE_MATCHER);
  assert.equal(classifyAgyTool("edit_file"), "file-write");
  assert.equal(classifyAgyTool("run_command"), "command");
  assert.equal(classifyAgyTool("default_api_swarm"), "swarm");
  assert.equal(classifyAgyTool("default_api_invoke_subagent"), "subagent");
  assert.equal(classifyAgyTool("read_file"), "other");

  const repo = path.resolve(os.tmpdir(), "tlx-pure-guard-repo");
  const outsideFile = path.resolve(os.tmpdir(), "tlx-pure-outside.txt");
  const guard = resolveWriteGuard({
    repoRoot: repo,
    isChild: false,
    activeTask: { slug: "demo", relDir: ".trellis/tasks/2026-12-04-demo", status: "planning" },
    coldStartLocked: false,
  });
  assert.ok(guard);
  assert.equal(guard.mode, "planning-main");

  // Half-legal (plan.md) + half-illegal (src/leak.ts) -> atomic deny, touchedPlanMd=false
  const partialLeak = evaluateShellCommand({
    repoRoot: repo,
    baseCwd: repo,
    cmd: "echo ok > .trellis/tasks/2026-12-04-demo/plan.md && echo bad > src/leak.ts",
    guard,
  });
  assert.equal(partialLeak.decision, "deny");
  assert.equal(partialLeak.touchedPlanMd, false);
  assert.match(partialLeak.reason || "", /planning phase/);

  // Plan.md + outside temp file -> allow AND touchedPlanMd=true
  const planPlusOutside = evaluateShellCommand({
    repoRoot: repo,
    baseCwd: repo,
    cmd: `echo ok > .trellis/tasks/2026-12-04-demo/plan.md && echo tmp > "${outsideFile}"`,
    guard,
  });
  assert.equal(planPlusOutside.decision, "allow");
  assert.equal(planPlusOutside.touchedPlanMd, true);
});

test("Drift #1 & #4: planning enforces shell write guard (main + child), atomic planWrittenTurn, and baseCwd relative resolution", () => {
  const repo = makeRepo();
  const outsideTmp = path.join(os.tmpdir(), `tlx-plan-outside-${Date.now()}.txt`);
  try {
    handlePreInvocation(repo, { conversationId: "main-plan", cwd: repo, lastUserInput: "turn 1" });
    const created = createTask(repo, "guard-test", "Guard Test", "main-plan");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nReady.\n", "utf8");

    // Advance to turn 2 so planWrittenTurn (1) < turnSeq (2)
    handlePreInvocation(repo, { conversationId: "main-plan", cwd: repo, lastUserInput: "turn 2" });
    assert.equal(readSessionState(repo, "main-plan").turnSeq, 2);
    assert.equal(readSessionState(repo, "main-plan").planWrittenTurn, 1);

    // Drift #1: main planning relative path uses baseCwd (not repoRoot)
    const denySubdirRel = handlePreToolUse(repo, {
      conversationId: "main-plan",
      cwd: path.join(repo, "packages", "app"),
      toolCall: { name: "edit_file", args: { Path: "index.ts" } },
    });
    assert.equal(denySubdirRel.decision, "deny");
    assert.match(denySubdirRel.reason || "", /packages\/app\/index\.ts/);

    // Main planning: shell write to repo source or opaque write is DENIED
    for (const badCmd of [
      "echo leak > src/app.ts",
      "sed -i 's/a/b/' src/app.ts",
      "git apply patch.diff",
      `node -e "require('fs').writeFileSync('src/a.ts','x')"`,
    ]) {
      const denied = handlePreToolUse(repo, {
        conversationId: "main-plan",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: badCmd } },
      });
      assert.equal(denied.decision, "deny", `planning must block: ${badCmd}`);
      assert.match(denied.reason || "", /planning phase/);
    }

    // Main planning: shell write to research/ and outside repo is ALLOWED
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "main-plan",
        cwd: repo,
        toolCall: {
          name: "run_command",
          args: { CommandLine: `echo notes > ${created.relDir}/research/r.md && echo x > "${outsideTmp}"` },
        },
      }).decision,
      "allow",
    );
    assert.equal(readSessionState(repo, "main-plan").planWrittenTurn, 1);

    // Atomic: partial-bad compound touching plan.md + src/leak.ts MUST deny and NOT bump planWrittenTurn
    const denyAtomic = handlePreToolUse(repo, {
      conversationId: "main-plan",
      cwd: repo,
      toolCall: {
        name: "run_command",
        args: { CommandLine: `echo "# Updated" > ${created.relDir}/plan.md && echo leak > src/leak.ts` },
      },
    });
    assert.equal(denyAtomic.decision, "deny");
    assert.equal(readSessionState(repo, "main-plan").planWrittenTurn, 1);

    // Compound bypass `echo > plan.md && tlx task start` on turn 2 MUST deny as same-turn and NOT bump planWrittenTurn
    const denyCompoundStart = handlePreToolUse(repo, {
      conversationId: "main-plan",
      cwd: repo,
      toolCall: {
        name: "run_command",
        args: { CommandLine: `echo "# Updated" > ${created.relDir}/plan.md && tlx task start guard-test` },
      },
    });
    assert.equal(denyCompoundStart.decision, "deny");
    assert.match(denyCompoundStart.reason || "", /same turn/);
    assert.equal(readSessionState(repo, "main-plan").planWrittenTurn, 1);

    // Clean shell write to plan.md on turn 2 is ALLOWED and updates planWrittenTurn = 2 -> blocks subsequent start on turn 2
    const allowPlanShell = handlePreToolUse(repo, {
      conversationId: "main-plan",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: `echo "# Plan v2" > ${created.relDir}/plan.md` } },
    });
    assert.equal(allowPlanShell.decision, "allow");
    assert.equal(readSessionState(repo, "main-plan").planWrittenTurn, 2);

    const denyStartAfterShellPlan = handlePreToolUse(repo, {
      conversationId: "main-plan",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "tlx task start guard-test" } },
    });
    assert.equal(denyStartAfterShellPlan.decision, "deny");
    assert.match(denyStartAfterShellPlan.reason || "", /same turn/);

    // Child inheriting planning lock: shell write to research/** allowed, plan.md / src/** / sed -i denied
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "main-plan",
        cwd: repo,
        toolCall: { name: "invoke_subagent", args: { TypeName: "research", Workspace: "inherit" } },
      }).decision,
      "allow",
    );
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "child-plan",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: `echo ok > ${created.relDir}/research/c.md` } },
      }).decision,
      "allow",
    );
    const denyChildPlanShell = handlePreToolUse(repo, {
      conversationId: "child-plan",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: `echo bad > ${created.relDir}/plan.md` } },
    });
    assert.equal(denyChildPlanShell.decision, "deny");
    assert.match(denyChildPlanShell.reason || "", /Parent task "guard-test" is in planning phase/);

    const denyChildSed = handlePreToolUse(repo, {
      conversationId: "child-plan",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "sed -i 's/a/b/' src/app.ts" } },
    });
    assert.equal(denyChildSed.decision, "deny");
    assert.match(denyChildSed.reason || "", /planning phase/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideTmp, { force: true });
  }
});

test("Drift #3 & #4b: isolated swarm/invoke_subagent (workspace ?? Workspace) blocked in cold-start & planning; only inherit opens spawn_window", () => {
  const repo = makeRepo();
  try {
    // 1. Cold-start: invoke_subagent(Workspace: "branch") and (workspace: "share") denied without opening spawn_window
    handlePreInvocation(repo, { conversationId: "cs-parent", cwd: repo, lastUserInput: "refactor app" });
    for (const args of [{ Workspace: "branch" }, { workspace: "share" }]) {
      const denied = handlePreToolUse(repo, {
        conversationId: "cs-parent",
        cwd: repo,
        toolCall: { name: "invoke_subagent", args },
      });
      assert.equal(denied.decision, "deny");
      assert.match(denied.reason || "", /cold-start gate/);
    }
    assert.equal(readActiveSpawnParent(repo, "probe-child"), undefined);

    // inherit is allowed and opens spawn_window
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "cs-parent",
        cwd: repo,
        toolCall: { name: "invoke_subagent", args: { Workspace: "inherit" } },
      }).decision,
      "allow",
    );
    assert.equal(readActiveSpawnParent(repo, "probe-child"), "cs-parent");

    // 2. Planning: both swarm(share/branch) and invoke_subagent(Workspace: share/branch) are denied for main & child
    const created = createTask(repo, "iso-plan", "Iso Plan", "plan-parent");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nReady.\n", "utf8");

    const denyMainSwarm = handlePreToolUse(repo, {
      conversationId: "plan-parent",
      cwd: repo,
      toolCall: { name: "swarm", args: { action: "add", workspace: "branch" } },
    });
    assert.equal(denyMainSwarm.decision, "deny");
    assert.match(denyMainSwarm.reason || "", /planning phase/);

    const denyMainSubagent = handlePreToolUse(repo, {
      conversationId: "plan-parent",
      cwd: repo,
      toolCall: { name: "invoke_subagent", args: { Workspace: "share" } },
    });
    assert.equal(denyMainSubagent.decision, "deny");
    assert.match(denyMainSubagent.reason || "", /planning phase/);

    // Unlocked (building): invoke_subagent(Workspace: "branch") is allowed, and MUST NOT open spawn_window
    startTask(repo, "iso-plan", { sessionId: "plan-parent" });
    // Clear previous spawn window from cs-parent by overwriting via fresh repo check
    const repo2 = makeRepo();
    try {
      const c2 = createTask(repo2, "build-iso", "Build Iso", "build-parent");
      fs.writeFileSync(path.join(c2.absDir, "plan.md"), "# Plan\n\nReady.\n", "utf8");
      startTask(repo2, "build-iso", { sessionId: "build-parent" });

      assert.equal(
        handlePreToolUse(repo2, {
          conversationId: "build-parent",
          cwd: repo2,
          toolCall: { name: "invoke_subagent", args: { Workspace: "branch" } },
        }).decision,
        "allow",
      );
      assert.equal(readActiveSpawnParent(repo2, "probe-child"), undefined);
    } finally {
      fs.rmSync(repo2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Drift #2: child git apply/merge/cherry-pick/revert propagates touched to parent and activates Stop gate", () => {
  const repo = makeRepo(true);
  try {
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".trellis", "spec"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "auth.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(repo, ".trellis", "spec", "auth.md"),
      "---\ncovers:\n  - src/auth.ts\n---\n# Auth\n",
      "utf8",
    );
    ackSpec(repo, ".trellis/spec/auth.md");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    // Parent unlocked in building
    const created = createTask(repo, "git-touch", "Git Touch", "coord-git");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nReady.\n", "utf8");
    startTask(repo, "git-touch", { sessionId: "coord-git" });

    assert.equal(isSessionTouched(repo, "coord-git"), false);

    // Spawn inherit child worker
    handlePreToolUse(repo, {
      conversationId: "coord-git",
      cwd: repo,
      toolCall: { name: "invoke_subagent", args: { Workspace: "inherit" } },
    });

    // Child executes `git revert HEAD --no-edit` -> must propagate touched to parent `coord-git`
    assert.equal(
      handlePreToolUse(repo, {
        conversationId: "worker-git",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: "git revert HEAD --no-edit" } },
      }).decision,
      "allow",
    );
    assert.equal(isSessionTouched(repo, "coord-git"), true);

    // Mutate src/auth.ts so Stop gate triggers for parent
    fs.writeFileSync(path.join(repo, "src", "auth.ts"), "export const v = 2;\n", "utf8");
    const stopOut = handleStop(repo, {
      conversationId: "coord-git",
      cwd: repo,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
    });
    assert.equal(stopOut.decision, "continue");
    assert.match(stopOut.reason || "", /\.trellis\/spec\/auth\.md/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("agy-guard & session pure unit checks: extended tool classifier, repo hooks.json matcher sync, and fingerprint upgrade rules", () => {
  assert.equal(classifyAgyTool("create_file"), "file-write");
  assert.equal(classifyAgyTool("delete_file"), "file-write");
  assert.equal(classifyAgyTool("apply_patch"), "file-write");
  assert.equal(classifyAgyTool("run_workflow"), "workflow");
  assert.equal(classifyAgyTool("default_api_run_workflow"), "workflow");

  const repoHooks = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), ".agents/hooks.json"), "utf8"),
  ) as { trellisx: { PreToolUse: Array<{ matcher: string }> } };
  assert.equal(repoHooks.trellisx.PreToolUse[0]?.matcher, GUARD_MATCHER);

  const repo = makeRepo();
  try {
    const s1 = readSessionState(repo, "fp-init");
    assert.equal(advanceSessionTurn(s1, null), true);
    assert.equal(s1.turnSeq, 1);
    assert.equal(s1.lastTurnFingerprint, "init");
    assert.equal(advanceSessionTurn(s1, null), false);
    assert.equal(s1.turnSeq, 1);
    assert.equal(advanceSessionTurn(s1, "step:0"), true);
    assert.equal(s1.turnSeq, 1);
    assert.equal(s1.lastTurnFingerprint, "step:0");
    assert.equal(advanceSessionTurn(s1, "step:8", "next turn"), true);
    assert.equal(s1.turnSeq, 2);

    // Same-turn input->step upgrade on later turn when input hash matches, then real next turn advances
    const s2 = readSessionState(repo, "fp-later");
    advanceSessionTurn(s2, "step:0", "turn 1");
    const t2Fp = computeInputFingerprint("turn 2");
    assert.ok(t2Fp);
    advanceSessionTurn(s2, t2Fp, "turn 2");
    assert.equal(s2.turnSeq, 2);
    advanceSessionTurn(s2, "step:6", "turn 2");
    assert.equal(s2.turnSeq, 2);
    assert.equal(s2.lastTurnFingerprint, "step:6");
    advanceSessionTurn(s2, "step:10", "turn 3");
    assert.equal(s2.turnSeq, 3);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
