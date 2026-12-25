import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
import { readSessionState, sessionFilePath } from "../src/core/session.js";
import { ackSpec } from "../src/core/spec.js";
import { archiveTask, createTask, startTask, useTask } from "../src/core/task.js";
import { parseApplyPatchTargets, runCodexHook } from "../src/hooks/codex.js";

function makeRepo(options: { withGit?: boolean; prefix?: string } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), options.prefix ?? "tlx-codex-hook-"));
  if (options.withGit) {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  }
  initProject(dir);
  return dir;
}

function invokeCodex(payload: Record<string, unknown>): Record<string, unknown> {
  const raw = runCodexHook(JSON.stringify(payload));
  const parsed: unknown = JSON.parse(raw);
  assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed));
  return parsed as Record<string, unknown>;
}

function patchOf(...lines: string[]): string {
  return ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
}

function patchCrlf(...lines: string[]): string {
  return ["*** Begin Patch", ...lines, "*** End Patch"].join("\r\n");
}

test("runCodexHook fail-open: disabled flags, malformed JSON, missing cwd/session_id, non-repo cwd, unknown event write zero state", () => {
  const repo = makeRepo();
  const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-codex-nonrepo-"));
  const prevTlx = process.env.TLX_DISABLE_HOOKS;
  const prevTrellis = process.env.TRELLIS_DISABLE_HOOKS;
  try {
    createTask(repo, "active-one", "Active One", "owner-sess");
    const sessionsDir = path.join(repo, ".trellis", ".runtime", "sessions");
    const beforeFiles = fs.readdirSync(sessionsDir).sort();

    // Malformed / non-object JSON
    for (const bad of ["", "{ broken", "null", "42", '["arr"]', '"str"']) {
      assert.equal(runCodexHook(bad), "{}");
    }

    // Missing/empty cwd (even when process.cwd() is a .trellis repo)
    assert.equal(
      runCodexHook(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "no-cwd-sess", prompt: "hi" })),
      "{}",
    );
    assert.equal(
      runCodexHook(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "empty-cwd-sess", cwd: "   ", prompt: "hi" })),
      "{}",
    );
    assert.equal(fs.existsSync(sessionFilePath(process.cwd(), "no-cwd-sess")), false);
    assert.equal(fs.existsSync(sessionFilePath(process.cwd(), "empty-cwd-sess")), false);

    // Non-repo cwd
    assert.equal(
      runCodexHook(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "nonrepo-sess", cwd: nonRepo, prompt: "hi" })),
      "{}",
    );

    // Missing/empty session_id (must not create default.json)
    assert.equal(
      runCodexHook(JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: repo, prompt: "hi" })),
      "{}",
    );
    assert.equal(
      runCodexHook(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "   ", cwd: repo, tool_name: "apply_patch", tool_input: { command: patchOf("*** Add File: src/a.ts") } })),
      "{}",
    );
    assert.equal(
      runCodexHook(JSON.stringify({ hook_event_name: "Stop", session_id: "", cwd: repo })),
      "{}",
    );

    // Unknown hook_event_name
    assert.equal(
      runCodexHook(JSON.stringify({ hook_event_name: "SessionStart", session_id: "unk-sess", cwd: repo })),
      "{}",
    );

    // Disabled env flags
    process.env.TLX_DISABLE_HOOKS = "1";
    assert.equal(
      runCodexHook(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "disabled-1", cwd: repo, prompt: "hi" })),
      "{}",
    );
    assert.equal(
      runCodexHook(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "owner-sess", cwd: repo, tool_name: "apply_patch", tool_input: { command: patchOf("*** Add File: src/blocked.ts") } })),
      "{}",
    );
    delete process.env.TLX_DISABLE_HOOKS;

    process.env.TRELLIS_DISABLE_HOOKS = "1";
    assert.equal(
      runCodexHook(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "disabled-2", cwd: repo, prompt: "hi" })),
      "{}",
    );
    delete process.env.TRELLIS_DISABLE_HOOKS;

    // Confirm zero unexpected session state files were written
    assert.deepEqual(fs.readdirSync(sessionsDir).sort(), beforeFiles);
  } finally {
    if (prevTlx === undefined) delete process.env.TLX_DISABLE_HOOKS;
    else process.env.TLX_DISABLE_HOOKS = prevTlx;
    if (prevTrellis === undefined) delete process.env.TRELLIS_DISABLE_HOOKS;
    else process.env.TRELLIS_DISABLE_HOOKS = prevTrellis;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(nonRepo, { recursive: true, force: true });
  }
});

test("UserPromptSubmit: unbound hint + dedup, phase injection + dedup, task create/use/start suppress duplicates, session isolation, sanitizeSessionId, no prompt persistence", () => {
  const repo = makeRepo({ withGit: true });
  try {
    const created = createTask(repo, "codex-slice", "Codex Slice", "sess-A");
    createTask(repo, "other-owner-task", "Other Owner", "sess-Z", "teammate");

    // Unbound session B receives current user's task hint once, never teammate's task
    const rawPrompt = "TOP_SECRET_PROMPT_MARKER_9911";
    const hint = invokeCodex({
      hook_event_name: "UserPromptSubmit",
      session_id: "sess/B:raw?1",
      cwd: repo,
      turn_id: "t1",
      prompt: rawPrompt,
      transcript_path: "/secret/transcript.jsonl",
    });
    assert.deepEqual(Object.keys(hint), ["hookSpecificOutput"]);
    const hso = hint.hookSpecificOutput as { hookEventName: string; additionalContext: string };
    assert.equal(hso.hookEventName, "UserPromptSubmit");
    assert.match(hso.additionalContext, /\[tlx\] Workflow:/);
    assert.match(hso.additionalContext, /tlx-plan/);
    assert.match(hso.additionalContext, /codex-slice \(planning\)/);
    assert.doesNotMatch(hso.additionalContext, /other-owner-task/);
    assert.match(hso.additionalContext, /node \.trellis\/bin\/cli\.js task use/);

    // Sanitized session file exists and stores zero prompt/transcript content
    const sanitizedPath = sessionFilePath(repo, "sess_B_raw_1");
    assert.equal(fs.existsSync(sanitizedPath), true);
    const savedRaw = fs.readFileSync(sanitizedPath, "utf8");
    assert.equal(savedRaw.includes(rawPrompt), false);
    assert.equal(savedRaw.includes("transcript"), false);

    // Second turn in session B dedups unbound hint
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "UserPromptSubmit",
        session_id: "sess/B:raw?1",
        cwd: repo,
        turn_id: "t2",
        prompt: "follow-up",
      }),
      {},
    );

    // Session A after createTask already has planning sig -> zero duplicate injection
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, "codex-slice:planning");
    assert.deepEqual(
      invokeCodex({ hook_event_name: "UserPromptSubmit", session_id: "sess-A", cwd: repo }),
      {},
    );

    // useTask in session C presets sig -> zero duplicate injection (isolated from B)
    useTask(repo, "codex-slice", "sess-C");
    assert.deepEqual(
      invokeCodex({ hook_event_name: "UserPromptSubmit", session_id: "sess-C", cwd: repo }),
      {},
    );

    // External task.json transition to building injects once in session C, while session A stays isolated
    const taskJsonPath = path.join(created.absDir, "task.json");
    const taskRaw = JSON.parse(fs.readFileSync(taskJsonPath, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(taskJsonPath, JSON.stringify({ ...taskRaw, status: "building" }, null, 2), "utf8");

    const buildOut = invokeCodex({ hook_event_name: "UserPromptSubmit", session_id: "sess-C", cwd: repo });
    const buildHso = buildOut.hookSpecificOutput as { hookEventName: string; additionalContext: string };
    assert.equal(buildHso.hookEventName, "UserPromptSubmit");
    assert.match(buildHso.additionalContext, /task=codex-slice/);
    assert.match(buildHso.additionalContext, /status=building/);
    assert.deepEqual(
      invokeCodex({ hook_event_name: "UserPromptSubmit", session_id: "sess-C", cwd: repo }),
      {},
    );

    // Session A also transitions once (independent per-session sig)
    const buildOutA = invokeCodex({ hook_event_name: "UserPromptSubmit", session_id: "sess-A", cwd: repo });
    assert.match((buildOutA.hookSpecificOutput as { additionalContext: string }).additionalContext, /status=building/);
    assert.deepEqual(
      invokeCodex({ hook_event_name: "UserPromptSubmit", session_id: "sess-A", cwd: repo }),
      {},
    );

    // Revert externally to planning, bind fresh sess-D (planning sig), then startTask sets building sig -> zero duplicate after startTask
    fs.writeFileSync(taskJsonPath, JSON.stringify({ ...taskRaw, status: "planning" }, null, 2), "utf8");
    useTask(repo, "codex-slice", "sess-D");
    assert.equal(readSessionState(repo, "sess-D").lastInjectedStatusSig, "codex-slice:planning");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "codex-slice", { sessionId: "sess-D" });
    assert.equal(readSessionState(repo, "sess-D").lastInjectedStatusSig, "codex-slice:building");
    assert.deepEqual(
      invokeCodex({ hook_event_name: "UserPromptSubmit", session_id: "sess-D", cwd: repo }),
      {},
    );

    // Archive clears status sig so next prompt emits {} cleanly (already-bound session does not re-emit workflow hint)
    archiveTask(repo, "codex-slice", "sess-A");
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, null);
    assert.equal(readSessionState(repo, "sess-C").lastInjectedStatusSig, null);
    assert.equal(readSessionState(repo, "sess-D").lastInjectedStatusSig, null);
    assert.deepEqual(
      invokeCodex({ hook_event_name: "UserPromptSubmit", session_id: "sess-A", cwd: repo }),
      {},
    );

    // Brand-new session after archive (0 active tasks in repo) still receives concise workflow reminder once, then {}
    const freshZero = invokeCodex({
      hook_event_name: "UserPromptSubmit",
      session_id: "sess-fresh-zero",
      cwd: repo,
      prompt: "new conversation",
    });
    const freshHso = freshZero.hookSpecificOutput as { hookEventName: string; additionalContext: string };
    assert.equal(freshHso.hookEventName, "UserPromptSubmit");
    assert.match(freshHso.additionalContext, /^\[tlx\] Workflow:/);
    assert.match(freshHso.additionalContext, /node \.trellis\/bin\/cli\.js task create/);
    assert.doesNotMatch(freshHso.additionalContext, /Active task\(s\) in repo:/);
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "UserPromptSubmit",
        session_id: "sess-fresh-zero",
        cwd: repo,
        prompt: "second turn",
      }),
      {},
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("PreToolUse apply_patch: planning gate, mixed batches, Move to, spaces, CRLF, Windows paths, adjacent prefix, hunk safety, unparseable fail-closed, touched tracking", () => {
  const repo = makeRepo();
  const outsideFile = path.join(os.tmpdir(), `tlx-codex-outside-${Date.now()}.txt`);
  try {
    const created = createTask(repo, "codex-hooks", "Codex Hooks", "plan-sess");
    const adjacentDir = path.join(path.dirname(created.absDir), `${created.record.dirName}-extra`);
    const adjacentRel = path.relative(repo, path.join(adjacentDir, "a.ts")).replace(/\\/g, "/");

    // Non-apply_patch tools are always ignored (even during planning)
    for (const toolName of ["shell", "bash", "edit_file", "apply_patch_extra", "mcp__apply_patch"]) {
      assert.deepEqual(
        invokeCodex({
          hook_event_name: "PreToolUse",
          session_id: "plan-sess",
          cwd: repo,
          tool_name: toolName,
          tool_input: { command: patchOf("*** Add File: src/evil.ts") },
        }),
        {},
      );
    }

    // parseApplyPatchTargets handles LF/CRLF, all 4 headers, spaces, ignores hunk lines, flags blank header
    const parsed = parseApplyPatchTargets(
      patchCrlf(
        "*** Add File: src/my dir/new file.ts",
        "+*** Add File: fake-in-hunk.ts",
        "*** Delete File: old dir/gone.ts",
        "*** Update File: src/old.ts",
        "*** Move to: src/renamed file.ts",
        "-*** Delete File: fake-del.ts",
        " *** Update File: fake-ctx.ts",
      ),
    );
    assert.equal(parsed.hasMalformedHeader, false);
    assert.deepEqual(parsed.targets, [
      "src/my dir/new file.ts",
      "old dir/gone.ts",
      "src/old.ts",
      "src/renamed file.ts",
    ]);
    assert.equal(parseApplyPatchTargets(patchOf("*** Update File:   ")).hasMalformedHeader, true);

    // Planning denials: Add/Delete/Update, Move to old or new blocked, mixed allowed+blocked, spaces, CRLF, adjacent dir prefix
    const denyCases: Array<{ label: string; cwd: string; command: string; expectMatch: RegExp }> = [
      {
        label: "add repo file",
        cwd: repo,
        command: patchOf("*** Add File: src/new file.ts", "+SECRET_PATCH_BODY_7711"),
        expectMatch: /src\/new file\.ts/,
      },
      {
        label: "delete repo file (CRLF)",
        cwd: repo,
        command: patchCrlf("*** Delete File: .trellis/spec/auth.md"),
        expectMatch: /\.trellis\/spec\/auth\.md/,
      },
      {
        label: "move from task dir to blocked src",
        cwd: repo,
        command: patchOf(
          `*** Update File: ${created.relDir}/plan.md`,
          "*** Move to: src/escaped.ts",
        ),
        expectMatch: /src\/escaped\.ts/,
      },
      {
        label: "move from blocked src to task dir",
        cwd: repo,
        command: patchOf(
          "*** Update File: src/origin.ts",
          `*** Move to: ${created.relDir}/moved.md`,
        ),
        expectMatch: /src\/origin\.ts/,
      },
      {
        label: "mixed allowed task file + blocked repo file",
        cwd: repo,
        command: patchOf(
          `*** Update File: ${created.relDir}/plan.md`,
          "*** Add File: src/mixed.ts",
        ),
        expectMatch: /src\/mixed\.ts/,
      },
      {
        label: "mixed outside file + blocked repo file",
        cwd: repo,
        command: patchOf(
          `*** Add File: ${outsideFile}`,
          "*** Update File: src/inside.ts",
        ),
        expectMatch: /src\/inside\.ts/,
      },
      {
        label: "adjacent directory prefix",
        cwd: repo,
        command: patchOf(`*** Add File: ${adjacentRel}`),
        expectMatch: /-extra\/a\.ts/,
      },
      {
        label: "adjacent directory prefix relative from task dir",
        cwd: created.absDir,
        command: patchOf(`*** Add File: ../${created.record.dirName}-extra/b.ts`),
        expectMatch: /-extra\/b\.ts/,
      },
      {
        label: "backslash relative path",
        cwd: repo,
        command: patchOf("*** Update File: src\\win-rel.ts"),
        expectMatch: /win-rel\.ts/,
      },
      {
        label: "empty patch headers fail-closed",
        cwd: repo,
        command: "*** Begin Patch\n*** End Patch",
        expectMatch: /could not be parsed/,
      },
      {
        label: "missing command fail-closed",
        cwd: repo,
        command: "",
        expectMatch: /could not be parsed/,
      },
      {
        label: "malformed empty file header with allowed file fail-closed",
        cwd: repo,
        command: patchOf(`*** Update File: ${created.relDir}/plan.md`, "*** Add File:   "),
        expectMatch: /empty\/malformed file header/,
      },
    ];

    for (const c of denyCases) {
      const out = invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "plan-sess",
        cwd: c.cwd,
        tool_name: "apply_patch",
        tool_input: c.command ? { command: c.command } : {},
      });
      // Must NOT emit continue, stopReason, or suppressOutput
      assert.deepEqual(Object.keys(out), ["hookSpecificOutput"], `unexpected top-level keys for ${c.label}`);
      const hso = out.hookSpecificOutput as {
        hookEventName: string;
        permissionDecision: string;
        permissionDecisionReason: string;
      };
      assert.equal(hso.hookEventName, "PreToolUse", c.label);
      assert.equal(hso.permissionDecision, "deny", c.label);
      assert.match(hso.permissionDecisionReason, /\[tlx planning gate\]/, c.label);
      assert.match(hso.permissionDecisionReason, c.expectMatch, c.label);
      assert.match(hso.permissionDecisionReason, /node \.trellis\/bin\/cli\.js task start codex-hooks/, c.label);
    }

    // Denials must never mark touched or store patch body
    assert.equal(readSessionState(repo, "plan-sess").touched, false);
    const savedPlanSess = fs.readFileSync(sessionFilePath(repo, "plan-sess"), "utf8");
    assert.equal(savedPlanSess.includes("SECRET_PATCH_BODY_7711"), false);

    // Windows drive-letter & mixed-slash checks on win32
    if (process.platform === "win32") {
      const winTarget = path.join(repo, "src", "win file.ts");
      const swappedDrive = winTarget[0] === winTarget[0].toLowerCase()
        ? winTarget[0].toUpperCase() + winTarget.slice(1)
        : winTarget[0].toLowerCase() + winTarget.slice(1);
      const denyWin = invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "plan-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: patchOf(`*** Update File: ${swappedDrive.replace(/\\/g, "/")}`) },
      });
      assert.equal(
        (denyWin.hookSpecificOutput as { permissionDecision: string }).permissionDecision,
        "deny",
      );

      const allowWinPlan = invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "plan-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: patchOf(`*** Update File: ${path.join(created.absDir, "plan.md")}`) },
      });
      assert.deepEqual(allowWinPlan, {});
    }

    // Planning allows: active task dir (relative to task dir cwd), .trellis/.runtime, outside repo; hunk fake header ignored
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "plan-sess",
        cwd: created.absDir,
        tool_name: "apply_patch",
        tool_input: { command: patchOf("*** Update File: plan.md", "+*** Add File: src/not-a-header.ts") },
      }),
      {},
    );
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "plan-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: patchOf("*** Add File: .trellis/.runtime/scratch.json") },
      }),
      {},
    );
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "plan-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: patchOf(`*** Add File: ${outsideFile}`) },
      }),
      {},
    );
    assert.equal(readSessionState(repo, "plan-sess").touched, false);

    // Unbound session: .trellis/spec and outside-repo do NOT mark touched; unparseable allows without touching; repo src marks touched
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "unbound-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: patchOf("*** Add File: .trellis/spec/only.md") },
      }),
      {},
    );
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "unbound-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: patchOf(`*** Add File: ${outsideFile}`) },
      }),
      {},
    );
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "unbound-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: "*** Begin Patch\n*** End Patch" },
      }),
      {},
    );
    assert.equal(readSessionState(repo, "unbound-sess").touched, false);

    assert.deepEqual(
      invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "unbound-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: patchOf(`*** Add File: ${outsideFile}`, "*** Add File: src/app.ts") },
      }),
      {},
    );
    assert.equal(readSessionState(repo, "unbound-sess").touched, true);

    // Building session allows previously blocked repo files and marks touched
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "codex-hooks", { sessionId: "plan-sess" });
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "plan-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: patchOf("*** Update File: src/app.ts", "*** Move to: src/app-v2.ts") },
      }),
      {},
    );
    assert.equal(readSessionState(repo, "plan-sess").touched, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test("Stop: returns top-level decision=block with shared spec/diff-tests/fingerprint rules and skips planning, stop_hook_active, untouched", () => {
  const repo = makeRepo({ withGit: true });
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

    // 1. Untouched Q&A session exits {}
    assert.deepEqual(invokeCodex({ hook_event_name: "Stop", session_id: "qa-only", cwd: repo }), {});

    // 2. Touched unbound session blocks once, skips stop_hook_active=true, then dedups same fingerprint
    invokeCodex({
      hook_event_name: "PreToolUse",
      session_id: "edit-sess",
      cwd: repo,
      tool_name: "apply_patch",
      tool_input: { command: patchOf("*** Update File: src/auth.ts") },
    });
    assert.deepEqual(
      invokeCodex({ hook_event_name: "Stop", session_id: "edit-sess", cwd: repo, stop_hook_active: true }),
      {},
    );

    const stop1 = invokeCodex({
      hook_event_name: "Stop",
      session_id: "edit-sess",
      cwd: repo,
      last_assistant_message: "SECRET_ASSISTANT_MSG_4411",
    });
    assert.deepEqual(Object.keys(stop1).sort(), ["decision", "reason"]);
    assert.equal(stop1.decision, "block");
    assert.match(String(stop1.reason), /\.trellis\/spec\/auth\.md/);
    assert.match(String(stop1.reason), /spec check/);
    assert.equal(fs.readFileSync(sessionFilePath(repo, "edit-sess"), "utf8").includes("SECRET_ASSISTANT_MSG_4411"), false);

    assert.deepEqual(invokeCodex({ hook_event_name: "Stop", session_id: "edit-sess", cwd: repo }), {});

    // 3. Planning task skips Stop even when touched=true
    const planTask = createTask(repo, "plan-skip", "Plan Skip", "plan-sess");
    const planSess = readSessionState(repo, "plan-sess");
    planSess.touched = true;
    fs.writeFileSync(sessionFilePath(repo, "plan-sess"), JSON.stringify(planSess, null, 2), "utf8");
    assert.deepEqual(invokeCodex({ hook_event_name: "Stop", session_id: "plan-sess", cwd: repo }), {});

    // 4. Building task blocks even when untouched (shell edits)
    fs.writeFileSync(path.join(planTask.absDir, "plan.md"), "# Plan\n\nApproved.\n", "utf8");
    startTask(repo, "plan-skip", { sessionId: "build-shell" });
    useTask(repo, "plan-skip", "build-shell");
    assert.equal(readSessionState(repo, "build-shell").touched, false);
    const buildStop = invokeCodex({ hook_event_name: "Stop", session_id: "build-shell", cwd: repo });
    assert.equal(buildStop.decision, "block");
    assert.match(String(buildStop.reason), /auth\.md/);
    assert.match(String(buildStop.reason), /locked during building/);
    assert.match(String(buildStop.reason), /task archive/);
    assert.doesNotMatch(String(buildStop.reason), /sync affected Spec\(s\)/);
    assert.doesNotMatch(String(buildStop.reason), /spec ack/);

    // 5. diff-tests reviewed fingerprint suppresses Stop until a new deletion changes fingerprint
    ackSpec(repo, ".trellis/spec/auth.md");
    fs.writeFileSync(path.join(repo, "test/auth.test.ts"), "assert.equal(1, 1);\n", "utf8");
    execFileSync(process.execPath, [cliPath, "diff-tests"], {
      cwd: repo,
      env: { ...process.env, TLX_SESSION_ID: "build-shell" },
      stdio: "ignore",
    });
    assert.deepEqual(invokeCodex({ hook_event_name: "Stop", session_id: "build-shell", cwd: repo }), {});

    fs.rmSync(path.join(repo, "test/auth.test.ts"));
    const delStop = invokeCodex({ hook_event_name: "Stop", session_id: "build-shell", cwd: repo });
    assert.equal(delStop.decision, "block");
    assert.match(String(delStop.reason), /auth\.test\.ts \[DELETED\]/);
    assert.match(String(delStop.reason), /diff-tests/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("CLI `hook codex`: spaced repo root and nested subdir dispatch cleanly with single JSON stdout", () => {
  const repo = makeRepo({ withGit: true, prefix: "tlx codex spaced " });
  const cliPath = path.resolve(process.cwd(), "dist-test", "src", "cli.js");
  const nestedCwd = path.join(repo, "a", "b", "c");
  fs.mkdirSync(nestedCwd, { recursive: true });
  try {
    createTask(repo, "cli-demo", "CLI Demo", "owner-cli");

    const runCli = (input: string, cwd: string) =>
      execFileSync(process.execPath, [cliPath, "hook", "codex"], {
        cwd,
        input,
        encoding: "utf8",
      });

    // Unbound prompt from nested subdir resolves repo root with spaces
    const promptRaw = runCli(
      JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "cli-s1", cwd: nestedCwd, prompt: "hello" }),
      nestedCwd,
    );
    assert.equal(promptRaw.trim().split(/\r?\n/).length, 1);
    const promptOut = JSON.parse(promptRaw) as { hookSpecificOutput?: { hookEventName: string; additionalContext: string } };
    assert.equal(promptOut.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
    assert.match(promptOut.hookSpecificOutput?.additionalContext || "", /cli-demo \(planning\)/);

    // Planning PreToolUse deny from repo root
    const denyRaw = runCli(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "owner-cli",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: patchOf("*** Add File: src/denied.ts") },
      }),
      repo,
    );
    const denyOut = JSON.parse(denyRaw) as { hookSpecificOutput?: { hookEventName: string; permissionDecision: string } };
    assert.equal(denyOut.hookSpecificOutput?.hookEventName, "PreToolUse");
    assert.equal(denyOut.hookSpecificOutput?.permissionDecision, "deny");

    // Malformed stdin returns exact {} and exits 0
    assert.equal(runCli("{ invalid", repo).trim(), "{}");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("PreToolUse apply_patch: building-phase governance gate blocks undeclared governance files (including mixed batches, Move to, task.json, .ack.json) and allows explicit whitelist & unbound edits", () => {
  const repo = makeRepo({ withGit: false });
  try {
    // 1. Unbound session allows light governance edits
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "codex-free",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: patchOf("*** Update File: AGENTS.md") },
      }),
      {},
    );

    // 2. Building task with explicit governance whitelist
    const task = createTask(repo, "codex-gov", "Codex Gov", "codex-gov-sess");
    fs.writeFileSync(
      path.join(task.absDir, "plan.md"),
      "# Plan: Codex Gov\n\n- **治理变更**：`.agents/skills/tlx-build/SKILL.md`, `.trellis/spec/core/`\n- Check `AGENTS.md` commands\n",
      "utf8",
    );
    startTask(repo, "codex-gov", { sessionId: "codex-gov-sess" });

    // Allowed: declared exact file, declared dir prefix, normal code, plan.md
    assert.deepEqual(
      invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "codex-gov-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: {
          command: patchOf(
            "*** Update File: src/app.ts",
            "*** Update File: .agents/skills/tlx-build/SKILL.md",
            "*** Add File: .trellis/spec/core/rules.md",
            `*** Update File: ${task.relDir}/plan.md`,
          ),
        },
      }),
      {},
    );

    // Denied: mixed batch containing undeclared AGENTS.md, Move to .trellis/spec/.ack.json, and task.json
    for (const cmd of [
      patchOf("*** Update File: src/app.ts", "*** Update File: AGENTS.md"),
      patchOf("*** Update File: src/tmp.json", "*** Move to: .trellis/spec/.ack.json"),
      patchOf(`*** Update File: ${task.relDir}/task.json`),
      patchOf("*** Update File: .agents/skills/tlx-verify/SKILL.md"),
    ]) {
      const denied = invokeCodex({
        hook_event_name: "PreToolUse",
        session_id: "codex-gov-sess",
        cwd: repo,
        tool_name: "apply_patch",
        tool_input: { command: cmd },
      });
      const hso = denied.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
      assert.equal(hso?.permissionDecision, "deny");
      assert.match(hso?.permissionDecisionReason || "", /\[tlx governance gate\]/);
      assert.match(hso?.permissionDecisionReason || "", /task archive/);
      assert.doesNotMatch(hso?.permissionDecisionReason || "", /spec ack/);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
