import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseFlags } from "../src/cli.js";
import { initProject } from "../src/core/init.js";
import { isPathInside, relPosix } from "../src/core/paths.js";
import { archiveTask, createTask, readSessionState, resolveActiveTask, startTask, useTask } from "../src/core/task.js";

function makeTempRepo(withGit = false): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-task-test-"));
  if (withGit) {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  }
  initProject(dir);
  if (withGit) {
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  }
  return dir;
}

test("3-state task lifecycle + baseCommit + placeholder gate + same-day slug collision + 1-line index", () => {
  const repo = makeTempRepo(true);
  try {
    const created = createTask(repo, "fix-auth", "Fix auth timeout", "sess-1");
    assert.equal(created.record.status, "planning");
    assert.ok(created.record.baseCommit && created.record.baseCommit.length >= 7);
    assert.ok(fs.existsSync(path.join(created.absDir, "plan.md")));

    // Untouched placeholder must reject start
    assert.throws(() => startTask(repo, "fix-auth", { sessionId: "sess-1" }), /template placeholder/);

    // Fill plan.md and start
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan: Fix auth timeout\n\nFilled.\n", "utf8");
    const started = startTask(repo, "fix-auth", { sessionId: "sess-1" });
    assert.equal(started.record.status, "building");
    assert.ok(started.record.startedAt);

    // Add delivery.md and archive (also verifies freeCycleStartTurn resets to turnSeq + 1)
    const sessPath = path.join(repo, ".trellis/.runtime/sessions/sess-1.json");
    const sessPreArchive = readSessionState(repo, "sess-1");
    assert.equal(sessPreArchive.freeCycleStartTurn, 1);
    sessPreArchive.turnSeq = 6;
    fs.writeFileSync(sessPath, JSON.stringify(sessPreArchive, null, 2), "utf8");

    fs.writeFileSync(path.join(created.absDir, "delivery.md"), "# Delivery\n", "utf8");
    const archived1 = archiveTask(repo, "fix-auth", "sess-1");
    assert.equal(archived1.record.status, "archived");
    assert.equal(resolveActiveTask(repo, undefined, "sess-1"), null);
    assert.equal(readSessionState(repo, "sess-1").freeCycleStartTurn, 7);

    // Re-create same slug on the same day and archive a second time -> suffix -2 must not collide
    const created2 = createTask(repo, "fix-auth", "Fix auth round 2", "sess-1");
    fs.writeFileSync(path.join(created2.absDir, "plan.md"), "# Plan 2\n", "utf8");
    const archived2 = archiveTask(repo, "fix-auth", "sess-1");
    assert.match(archived2.archivedRelDir, /-fix-auth-2$/);

    const indexContent = fs.readFileSync(path.join(repo, archived2.indexRelPath), "utf8");
    assert.match(indexContent, /\| \d{4}-\d{2}-\d{2} \| fix-auth \| Fix auth timeout \| \[delivery\.md\]\(/);
    assert.match(indexContent, /\| \d{4}-\d{2}-\d{2} \| fix-auth \| Fix auth round 2 \| \[plan\.md\]\(/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("useTask binds Handoff session without overwriting startedAt and preserves planWrittenTurn on same-task re-use", () => {
  const repo = makeTempRepo(false);
  try {
    const created = createTask(repo, "handoff-demo", "Handoff Demo", "sess-A");
    // Simulate turn 1 plan creation in sess-A
    const sessBefore = readSessionState(repo, "sess-A");
    sessBefore.turnSeq = 1;
    sessBefore.planWrittenTurn = 1;
    // Re-running useTask on the SAME task in sess-A must NOT clear planWrittenTurn (no same-turn bypass!)
    fs.writeFileSync(
      path.join(repo, ".trellis/.runtime/sessions/sess-A.json"),
      JSON.stringify(sessBefore, null, 2),
      "utf8",
    );
    useTask(repo, "handoff-demo", "sess-A");
    assert.equal(readSessionState(repo, "sess-A").planWrittenTurn, 1);

    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nReady.\n", "utf8");
    const started = startTask(repo, "handoff-demo", { sessionId: "sess-A" });
    const origStartedAt = started.record.startedAt;

    // Session B attaches via useTask
    const bound = useTask(repo, "handoff-demo", "sess-B");
    assert.equal(bound.record.status, "building");
    assert.equal(bound.record.startedAt, origStartedAt);

    const sessB = readSessionState(repo, "sess-B");
    assert.equal(sessB.slug, "handoff-demo");
    assert.equal(sessB.planWrittenTurn, null);
    assert.equal(resolveActiveTask(repo, undefined, "sess-B")?.record.slug, "handoff-demo");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("paths handles ..foo.ts inside repo without false escape, and CLI parses --flag=value", () => {
  const repo = makeTempRepo(false);
  try {
    const dotDotFile = path.join(repo, "..foo.ts");
    assert.equal(relPosix(repo, dotDotFile), "..foo.ts");
    assert.equal(isPathInside(repo, dotDotFile), true);
    assert.equal(relPosix(repo, path.join(repo, "..", "outside.ts")), null);
    assert.equal(isPathInside(repo, path.join(repo, "..", "outside.ts")), false);

    const parsed = parseFlags(["my-slug", "--title=Fix bug", "--session=s-1", "--force"]);
    assert.deepEqual(parsed.positional, ["my-slug"]);
    assert.equal(parsed.flags.title, "Fix bug");
    assert.equal(parsed.flags.session, "s-1");
    assert.equal(parsed.flags.force, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("placeholder gate only blocks standalone non-fenced marker lines, ignoring inline or fenced code references", () => {
  const repo = makeTempRepo(false);
  try {
    const created = createTask(repo, "placeholder-check", "Placeholder check", "sess-p");

    // Standalone marker with spaces / CRLF still blocks
    fs.writeFileSync(
      path.join(created.absDir, "plan.md"),
      "# Plan\r\n\r\n  <!-- tlx:template-placeholder -->  \r\n",
      "utf8",
    );
    assert.throws(() => startTask(repo, "placeholder-check", { sessionId: "sess-p" }), /template placeholder/);

    // Inline backtick & fenced code block references must NOT block
    fs.writeFileSync(
      path.join(created.absDir, "plan.md"),
      [
        "# Plan",
        "",
        "- Preserve `<!-- tlx:template-placeholder -->` in template output.",
        "",
        "```markdown",
        "<!-- tlx:template-placeholder -->",
        "```",
        "",
        "~~~md",
        "<!-- tlx:template-placeholder -->",
        "~~~",
        "",
      ].join("\n"),
      "utf8",
    );
    const started = startTask(repo, "placeholder-check", { sessionId: "sess-p" });
    assert.equal(started.record.status, "building");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
