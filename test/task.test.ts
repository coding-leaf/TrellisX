import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseFlags } from "../src/cli.js";
import { initProject } from "../src/core/init.js";
import { isPathInside, relPosix } from "../src/core/paths.js";
import {
  archiveTask,
  createTask,
  listActiveTasks,
  readSessionState,
  resolveActiveTask,
  startTask,
  useTask,
} from "../src/core/task.js";
import { clearLocalUser, resolveUser, setLocalUser } from "../src/core/user.js";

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
    assert.equal(created.record.owner, "test-user");
    assert.match(created.relDir, /^\.trellis\/tasks\/test-user\/\d{4}-\d{2}-\d{2}-fix-auth$/);
    assert.ok(created.record.baseCommit && created.record.baseCommit.length >= 7);
    assert.ok(fs.existsSync(path.join(created.absDir, "plan.md")));

    // Untouched placeholder must reject start
    assert.throws(() => startTask(repo, "fix-auth", { sessionId: "sess-1" }), /template placeholder/);

    // Fill plan.md and start
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan: Fix auth timeout\n\nFilled.\n", "utf8");
    const started = startTask(repo, "fix-auth", { sessionId: "sess-1" });
    assert.equal(started.record.status, "building");
    assert.ok(started.record.startedAt);

    // Add delivery.md and archive (also verifies session pointers and touched flag reset cleanly)
    const sessPath = path.join(repo, ".trellis/.runtime/sessions/sess-1.json");
    const sessPreArchive = readSessionState(repo, "sess-1");
    sessPreArchive.touched = true;
    sessPreArchive.lastInjectedStatusSig = "fix-auth:building:abc";
    fs.writeFileSync(sessPath, JSON.stringify(sessPreArchive, null, 2), "utf8");

    fs.writeFileSync(path.join(created.absDir, "delivery.md"), "# Delivery\n", "utf8");
    const archived1 = archiveTask(repo, "fix-auth", "sess-1");
    assert.equal(archived1.record.status, "archived");
    assert.equal(resolveActiveTask(repo, undefined, "sess-1"), null);
    const sessPostArchive = readSessionState(repo, "sess-1");
    assert.equal(sessPostArchive.taskDir, null);
    assert.equal(sessPostArchive.slug, null);
    assert.equal(sessPostArchive.lastInjectedStatusSig, null);
    assert.equal(sessPostArchive.touched, false);

    // Re-create same slug on the same day and archive a second time -> suffix -2 must not collide
    const created2 = createTask(repo, "fix-auth", "Fix auth round 2", "sess-1");
    fs.writeFileSync(path.join(created2.absDir, "plan.md"), "# Plan 2\n", "utf8");
    const archived2 = archiveTask(repo, "fix-auth", "sess-1");
    assert.match(archived2.archivedRelDir, /^\.trellis\/tasks\/archive\/test-user\/\d{4}-\d{2}-\d{2}-fix-auth-2$/);
    assert.equal(archived2.indexRelPath, ".trellis/tasks/archive/test-user/index.md");

    const indexContent = fs.readFileSync(path.join(repo, archived2.indexRelPath), "utf8");
    assert.match(indexContent, /\| \d{4}-\d{2}-\d{2} \| fix-auth \| Fix auth timeout \| \[delivery\.md\]\(/);
    assert.match(indexContent, /\| \d{4}-\d{2}-\d{2} \| fix-auth \| Fix auth round 2 \| \[plan\.md\]\(/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("multi-user identity resolution, per-user task isolation, disambiguation, per-user archive index, and legacy flat compatibility", () => {
  const repo = makeTempRepo(true);
  const prevEnvUser = process.env.TLX_USER;
  delete process.env.TLX_USER;
  try {
    // 1. Git user.name auto-resolution ("Test User" -> "test-user")
    assert.deepEqual(resolveUser(repo), { user: "test-user", source: "git" });

    // Non-ASCII git user.name falls back to git user.email local-part
    execFileSync("git", ["config", "user.name", "张三"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "zhangsan@example.com"], { cwd: repo, stdio: "ignore" });
    assert.deepEqual(resolveUser(repo), { user: "zhangsan", source: "git" });

    // Local override beats git, TLX_USER beats local, --user beats env; "archive" is reserved
    assert.throws(() => setLocalUser(repo, "archive"), /reserved/);
    setLocalUser(repo, "Alice");
    assert.deepEqual(resolveUser(repo), { user: "alice", source: "local" });
    process.env.TLX_USER = "env-bob";
    assert.deepEqual(resolveUser(repo), { user: "env-bob", source: "env" });
    assert.deepEqual(resolveUser(repo, "flag-carol"), { user: "flag-carol", source: "flag" });
    delete process.env.TLX_USER;
    assert.equal(clearLocalUser(repo), true);
    assert.deepEqual(resolveUser(repo), { user: "zhangsan", source: "git" });

    // 2. Alice and Bob can create the SAME slug concurrently without colliding
    const aliceTask = createTask(repo, "fix-auth", "Alice Auth", "sess-a", "alice");
    const bobTask = createTask(repo, "fix-auth", "Bob Auth", "sess-b", "bob");
    assert.match(aliceTask.relDir, /^\.trellis\/tasks\/alice\/\d{4}-\d{2}-\d{2}-fix-auth$/);
    assert.match(bobTask.relDir, /^\.trellis\/tasks\/bob\/\d{4}-\d{2}-\d{2}-fix-auth$/);

    // Filtered listing vs --all
    assert.equal(listActiveTasks(repo, { owner: "alice" }).length, 1);
    assert.equal(listActiveTasks(repo, { owner: "bob" }).length, 1);
    assert.equal(listActiveTasks(repo).length, 2);

    // Disambiguation: owner preference, owner/slug, and ambiguity error for third user
    assert.equal(resolveActiveTask(repo, "fix-auth", undefined, "alice")?.relDir, aliceTask.relDir);
    assert.equal(resolveActiveTask(repo, "bob/fix-auth", undefined, "alice")?.relDir, bobTask.relDir);
    assert.throws(() => resolveActiveTask(repo, "fix-auth", undefined, "charlie"), /Ambiguous task/);

    // Unique teammate slug resolves directly for effortless handoff
    const bobOnly = createTask(repo, "solo-bob", "Bob Solo", "sess-b2", "bob");
    assert.equal(resolveActiveTask(repo, "solo-bob", undefined, "alice")?.relDir, bobOnly.relDir);

    // Per-user archive index eliminates merge conflicts
    const archivedAlice = archiveTask(repo, "alice/fix-auth", "sess-a", "alice");
    const archivedBob = archiveTask(repo, "bob/fix-auth", "sess-b", "bob");
    assert.equal(archivedAlice.indexRelPath, ".trellis/tasks/archive/alice/index.md");
    assert.equal(archivedBob.indexRelPath, ".trellis/tasks/archive/bob/index.md");
    assert.equal(fs.existsSync(path.join(repo, archivedAlice.indexRelPath)), true);
    assert.equal(fs.existsSync(path.join(repo, archivedBob.indexRelPath)), true);

    // 3. Legacy flat `.trellis/tasks/<date>-<slug>/` remains readable & usable
    const legacyDir = path.join(repo, ".trellis/tasks/2026-01-01-legacy-fix");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, "task.json"),
      JSON.stringify({
        slug: "legacy-fix",
        dirName: "2026-01-01-legacy-fix",
        title: "Legacy Fix",
        status: "building",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8",
    );
    assert.equal(
      resolveActiveTask(repo, "legacy-fix", undefined, "alice")?.relDir,
      ".trellis/tasks/2026-01-01-legacy-fix",
    );
    assert.equal(
      listActiveTasks(repo, { owner: "alice", includeUnowned: true }).some((t) => t.record.slug === "legacy-fix"),
      true,
    );
  } finally {
    if (prevEnvUser === undefined) delete process.env.TLX_USER;
    else process.env.TLX_USER = prevEnvUser;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("useTask binds Handoff session without overwriting startedAt and clears lastInjectedStatusSig", () => {
  const repo = makeTempRepo(false);
  try {
    const created = createTask(repo, "handoff-demo", "Handoff Demo", "sess-A");
    const sessBefore = readSessionState(repo, "sess-A");
    sessBefore.lastInjectedStatusSig = "stale-sig";
    fs.writeFileSync(
      path.join(repo, ".trellis/.runtime/sessions/sess-A.json"),
      JSON.stringify(sessBefore, null, 2),
      "utf8",
    );
    useTask(repo, "handoff-demo", "sess-A");
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, null);

    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nReady.\n", "utf8");
    const started = startTask(repo, "handoff-demo", { sessionId: "sess-A" });
    const origStartedAt = started.record.startedAt;

    // Session B attaches via useTask
    const bound = useTask(repo, "handoff-demo", "sess-B");
    assert.equal(bound.record.status, "building");
    assert.equal(bound.record.startedAt, origStartedAt);

    const sessB = readSessionState(repo, "sess-B");
    assert.equal(sessB.slug, "handoff-demo");
    assert.equal(sessB.taskDir, bound.relDir);
    assert.equal(sessB.lastInjectedStatusSig, null);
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

test("flags parsing handles minimal/all/clear/-a, createTask rejects legacy unowned slug duplicates, and hints respect minimal repos", () => {
  // 1. Boolean flags do not swallow trailing flags/positionals; `-a` works for `task list -a`
  const minimalForced = parseFlags(["--minimal", "-f"]);
  assert.equal(minimalForced.flags.minimal, true);
  assert.equal(minimalForced.flags.f, true);
  assert.deepEqual(minimalForced.positional, []);

  const clearPos = parseFlags(["--clear", "extra-pos"]);
  assert.equal(clearPos.flags.clear, true);
  assert.deepEqual(clearPos.positional, ["extra-pos"]);

  const shortAll = parseFlags(["-a"]);
  assert.equal(shortAll.flags.a, true);
  assert.deepEqual(shortAll.positional, []);

  const afterDoubleDash = parseFlags(["--force", "--", "--not-a-flag", "slug"]);
  assert.equal(afterDoubleDash.flags.force, true);
  assert.deepEqual(afterDoubleDash.positional, ["--not-a-flag", "slug"]);

  const repo = makeTempRepo(true);
  const minimalRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-minimal-hint-"));
  try {
    // 2. End-to-end `task list -a` via CLI lists tasks from other users
    createTask(repo, "other-user-task", "Other User Task", "sess-other", "teammate-z");
    const listAllOut = execFileSync(process.execPath, [".trellis/bin/cli.js", "task", "list", "-a"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.match(listAllOut, /@teammate-z\s+other-user-task/);

    // 3. createTask blocks creating a duplicate slug when a legacy unowned flat task of the same slug is active
    const legacyDir = path.join(repo, ".trellis/tasks/2026-01-01-legacy-dup");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, "task.json"),
      JSON.stringify({
        slug: "legacy-dup",
        dirName: "2026-01-01-legacy-dup",
        title: "Legacy Dup",
        status: "building",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8",
    );
    assert.throws(
      () => createTask(repo, "legacy-dup", "Duplicate", "sess-dup", "alice"),
      /legacy unowned task/,
    );

    // 4. useTask error hint uses `tlx` in `--minimal` repos and `node .trellis/bin/cli.js` in standalone repos
    initProject(minimalRepo, { minimal: true });
    assert.throws(() => useTask(minimalRepo, "missing-task"), /`tlx task list --all`/);
    assert.throws(() => useTask(repo, "missing-task"), /`node \.trellis\/bin\/cli\.js task list --all`/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(minimalRepo, { recursive: true, force: true });
  }
});
