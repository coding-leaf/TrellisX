import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseFlags } from "../src/cli.js";
import {
  isGovernancePathApproved,
  isProtectedGovernanceRelPath,
  parseApprovedGovernancePaths,
} from "../src/core/governance.js";
import { initProject } from "../src/core/init.js";
import { isPathInside, relPosix } from "../src/core/paths.js";
import { bindSessionToTask } from "../src/core/session.js";
import { ackSpecs } from "../src/core/spec.js";
import {
  analyzePlanScope,
  archiveTask,
  createTask,
  extractPlanHeadingTitle,
  listActiveTasks,
  MAX_SLICE_FILES,
  MAX_SLICE_TREE_ENTRIES,
  readSessionState,
  resolveActiveTask,
  startTask,
  useTask,
} from "../src/core/task.js";
import { clearLocalUser, resolveUser, setLocalUser } from "../src/core/user.js";
import { renderPlanTemplate } from "../src/templates/content.js";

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

test("useTask binds Handoff session without overwriting startedAt and presets lastInjectedStatusSig", () => {
  const repo = makeTempRepo(false);
  try {
    const created = createTask(repo, "handoff-demo", "Handoff Demo", "sess-A");
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, "handoff-demo:planning");

    const sessBefore = readSessionState(repo, "sess-A");
    sessBefore.lastInjectedStatusSig = "stale-sig";
    fs.writeFileSync(
      path.join(repo, ".trellis/.runtime/sessions/sess-A.json"),
      JSON.stringify(sessBefore, null, 2),
      "utf8",
    );
    useTask(repo, "handoff-demo", "sess-A");
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, "handoff-demo:planning");

    // Blocked startTask (placeholder gate) must NOT pollute planning status signature
    assert.throws(() => startTask(repo, "handoff-demo", { sessionId: "sess-A" }), /template placeholder/);
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, "handoff-demo:planning");

    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nReady.\n", "utf8");
    const started = startTask(repo, "handoff-demo", { sessionId: "sess-A" });
    const origStartedAt = started.record.startedAt;
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, "handoff-demo:building");

    // Session B attaches via useTask
    const bound = useTask(repo, "handoff-demo", "sess-B");
    assert.equal(bound.record.status, "building");
    assert.equal(bound.record.startedAt, origStartedAt);

    const sessB = readSessionState(repo, "sess-B");
    assert.equal(sessB.slug, "handoff-demo");
    assert.equal(sessB.taskDir, bound.relDir);
    assert.equal(sessB.lastInjectedStatusSig, "handoff-demo:building");
    assert.equal(resolveActiveTask(repo, undefined, "sess-B")?.record.slug, "handoff-demo");

    // bindSessionToTask clears lastInjectedStatusSig for omitted or archived status
    bindSessionToTask(repo, "sess-B", bound.relDir, "handoff-demo");
    assert.equal(readSessionState(repo, "sess-B").lastInjectedStatusSig, null);
    bindSessionToTask(repo, "sess-B", bound.relDir, "handoff-demo", "archived");
    assert.equal(readSessionState(repo, "sess-B").lastInjectedStatusSig, null);
    bindSessionToTask(repo, "sess-B", bound.relDir, "handoff-demo", "building");
    assert.equal(readSessionState(repo, "sess-B").lastInjectedStatusSig, "handoff-demo:building");

    // archiveTask clears lastInjectedStatusSig across bound sessions
    archiveTask(repo, "handoff-demo", "sess-A");
    assert.equal(readSessionState(repo, "sess-A").lastInjectedStatusSig, null);
    assert.equal(readSessionState(repo, "sess-B").lastInjectedStatusSig, null);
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

test("slice scope warns once without blocking start and ignores untouched/deferred sections", () => {
  // 1. Excluded sections/lines (不动区, 留待后续切片, mermaid, .trellis/spec/) must NOT trigger false positives
  const focusedPlan = [
    "# Plan: Focused Slice",
    "",
    "## 本片目标与改动",
    "- Modify `src/core/task.ts` (short ref: `core/task.ts`), `src/cli.ts`, `http/server.ts`, and `test/task.test.ts`.",
    "- Reference `.trellis/spec/backend-standards.md` and `../../../../.trellis/spec/guide.md`.",
    "- **留待后续切片**：`a1.ts`, `a2.ts`, `a3.ts`, `a4.ts`, `a5.ts`, `a6.ts`, `a7.ts`, `a8.ts`, `a9.ts`, `a10.ts`, `a11.ts`, `a12.ts`, `a13.ts`",
    "",
    "```mermaid title=flow",
    "flowchart LR",
    "  A[\"f1.java f2.java f3.java f4.java f5.java f6.java f7.java f8.java f9.java f10.java f11.java f12.java f13.java\"] --> B",
    "```",
    "",
    "## 不动区与风险",
    "### 风险项",
    "- Do not touch `u1.ts`, `u2.ts`.",
    "### 兼容说明",
    "- Still untouched: `u3.ts`, `u4.ts`, `u5.ts`, `u6.ts`, `u7.ts`, `u8.ts`, `u9.ts`, `u10.ts`, `u11.ts`, `u12.ts`, `u13.ts`.",
    "",
    "## 验证方式",
    "- Run `pnpm test` (`node .trellis/bin/cli.js diff-tests`).",
    "",
  ].join("\n");
  const focusedScope = analyzePlanScope(focusedPlan);
  assert.equal(focusedScope.exceedsLimit, false);
  assert.deepEqual(focusedScope.filePaths, ["http/server.ts", "src/cli.ts", "src/core/task.ts"]);
  assert.equal(focusedScope.treeEntryCount, 0);

  // 1b. Test files and test/tests tree entries are exempted from slice scope counts via isTestFilePath()
  const corePlusTestsPlan = [
    "# Plan: Core Slice With Migrated Tests",
    "",
    "## 目标与改动",
    ...Array.from({ length: MAX_SLICE_FILES }, (_, i) => `- Edit \`src/mod${i + 1}.ts\``),
    "- Migrate `test/mod1.test.ts`, `src/mod2.spec.ts`, `tests/test_mod3.py`, `src/test/Mod4Test.java`, `pkg/mod5_test.go`",
    "```text",
    "repo/",
    ...Array.from({ length: MAX_SLICE_TREE_ENTRIES - 1 }, (_, i) => `├── mod-${i + 1}/`),
    "├── test/",
    "│   ├── mod1.test.ts",
    "│   └── fixtures.ts",
    "├── tests/",
    "│   └── test_mod3.py",
    "├── Mod4Test.java",
    "└── mod-last/",
    "```",
    "",
  ].join("\n");
  const corePlusTestsScope = analyzePlanScope(corePlusTestsPlan);
  assert.equal(corePlusTestsScope.exceedsLimit, false);
  assert.equal(corePlusTestsScope.filePaths.length, MAX_SLICE_FILES);
  assert.equal(corePlusTestsScope.treeEntryCount, MAX_SLICE_TREE_ENTRIES);

  // 2. Each threshold independently triggers a warning.
  const manyFilesPlan = [
    "# Plan: Too Many Files",
    "",
    "## 目标与改动",
    ...Array.from({ length: MAX_SLICE_FILES + 1 }, (_, i) => `- Edit \`src/mod${i + 1}.ts\``),
    "",
  ].join("\n");
  const manyFilesScope = analyzePlanScope(manyFilesPlan);
  assert.equal(manyFilesScope.exceedsLimit, true);
  assert.equal(manyFilesScope.filePaths.length, MAX_SLICE_FILES + 1);

  const manyTreePlan = [
    "# Plan: Giant Scaffold Tree",
    "",
    "## 目标与改动",
    "```text",
    "backend/",
    ...Array.from({ length: MAX_SLICE_TREE_ENTRIES + 1 }, (_, i) => `├── module-${i + 1}/`),
    "```",
    "",
  ].join("\n");
  const manyTreeScope = analyzePlanScope(manyTreePlan);
  assert.equal(manyTreeScope.exceedsLimit, true);
  assert.equal(manyTreeScope.treeEntryCount, MAX_SLICE_TREE_ENTRIES + 1);

  // 3. Verify CLI output, persisted state, legacy flag compatibility and re-entry.
  const repo = makeTempRepo(false);
  try {
    const env = { ...process.env };
    delete env.TLX_SESSION_ID;
    delete env.CODEX_THREAD_ID;
    const start = (slug: string, ...args: string[]) => {
      const result = spawnSync(process.execPath,
        [".trellis/bin/cli.js", "task", "start", slug, "--session", slug, ...args],
        { cwd: repo, env, encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes("Started task: "));
      assert.ok(result.stdout.includes(slug + " (status: building)"));
      assert.doesNotMatch(result.stdout, /Slice scope warning/);
      return result.stderr;
    };
    for (const [slug, plan, files, tree, legacy] of [
      ["at-limit", corePlusTestsPlan, false, false, false],
      ["mega-files", manyFilesPlan, true, false, false],
      ["mega-tree", manyTreePlan, false, true, false],
      ["mega-both", manyFilesPlan + manyTreePlan, true, true, false],
      ["mega-legacy", manyFilesPlan, true, false, true],
    ] as const) {
      const task = createTask(repo, slug, slug, slug);
      fs.writeFileSync(path.join(task.absDir, "plan.md"), plan, "utf8");
      assert.equal(readSessionState(repo, slug).lastInjectedStatusSig, slug + ":planning");
      const warning = start(slug, ...(legacy ? ["--large"] : []));
      if (files || tree) {
        assert.equal(warning.match(/Slice scope warning/g)?.length, 1, warning);
        assert.equal(warning.includes("13 distinct core file paths"), files);
        assert.equal(warning.includes("13 directory-tree entries"), tree);
        assert.match(warning, /threshold: 12/);
        assert.match(warning, /independently verifiable/);
        assert.doesNotMatch(warning, /--large/);
      } else {
        assert.equal(warning, "");
      }
      assert.equal(resolveActiveTask(repo, slug)?.record.status, "building");
      assert.equal(readSessionState(repo, slug).lastInjectedStatusSig, slug + ":building");
      assert.equal(resolveActiveTask(repo, slug)?.record.largeSliceApproved, legacy);
      if (legacy) assert.equal(start(slug), "");
      const reentered = startTask(repo, slug, { sessionId: slug });
      assert.equal(reentered.record.largeSliceApproved, legacy);
      assert.deepEqual(reentered.record.approvedGovernancePaths, []);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("analyzePlanScope skips multi-line 决策与理由 bullets/sections while preserving sibling key-file bullets", () => {
  const planWithDecisions = [
    "# Plan: Decision Scope Isolation",
    "",
    "## 本片目标与改动",
    "- Modify `src/core/task.ts`.",
    "- **留待后续切片**：无",
    "```text",
    "├── active-dir-1/",
    "└── active-dir-2/",
    "```",
    "",
    "## 决策",
    ...Array.from({ length: MAX_SLICE_FILES + 2 }, (_, i) => `- Rejected alternative \`legacy/opt${i + 1}.java\``),
    "",
    "## 关键文件与接力",
    "- **关键文件**：`src/templates/content.ts`",
    "- **决策与理由**：",
    ...Array.from({ length: MAX_SLICE_FILES + 2 }, (_, i) => `  - 弃选 \`rejected/alt${i + 1}.ts\`（待 Boot4Starter.java 发布后重评）`),
    "",
    "  ```text",
    ...Array.from({ length: MAX_SLICE_TREE_ENTRIES + 3 }, (_, i) => `  ├── skipped-tree-${i + 1}/`),
    "  ```",
    "- **已确认决策**：不触碰 `old/a.ts`, `old/b.ts`",
    "- **下一步**：补齐 `test/task.test.ts`",
    "",
  ].join("\n");

  const scope = analyzePlanScope(planWithDecisions);
  assert.equal(scope.exceedsLimit, false);
  assert.equal(scope.treeEntryCount, 2);
  assert.deepEqual(scope.filePaths, ["src/core/task.ts", "src/templates/content.ts"]);
});

test("archiveTask backfills readable title from plan.md # Plan heading when --title was omitted, handling non-regular headings safely", () => {
  const repo = makeTempRepo(false);
  try {
    // 1. Standard `# Plan: <slug> (<Title with nested parens>)` unwraps outer parens cleanly
    const t1 = createTask(repo, "m0-2-auth-context", undefined, "sess-t1");
    assert.equal(t1.record.title, "m0-2-auth-context");
    fs.writeFileSync(
      path.join(t1.absDir, "plan.md"),
      [
        "```markdown",
        "# Fake fenced heading",
        "```",
        "# Plan: m0-2-auth-context (M0.2 — 极简 JWT (HS256) | 即时吊销)",
        "",
        "Body.",
      ].join("\n"),
      "utf8",
    );
    const a1 = archiveTask(repo, "m0-2-auth-context", "sess-t1");
    assert.equal(a1.record.title, "M0.2 — 极简 JWT (HS256) | 即时吊销");
    const archivedJson1 = JSON.parse(fs.readFileSync(path.join(repo, a1.archivedRelDir, "task.json"), "utf8")) as {
      title: string;
    };
    assert.equal(archivedJson1.title, "M0.2 — 极简 JWT (HS256) | 即时吊销");

    // 2. Non-wrapping dual parens `(M0.2) — 极简 JWT (HS256)` must NOT strip mismatched outer parens
    const pDual = path.join(repo, "dual-parens-plan.md");
    fs.writeFileSync(pDual, "# Plan: m0-2-auth-context (M0.2) — 极简 JWT (HS256)\n", "utf8");
    assert.equal(
      extractPlanHeadingTitle(pDual, "m0-2-auth-context"),
      "m0-2-auth-context (M0.2) — 极简 JWT (HS256)",
    );

    // 3. Separator prefix `# Plan: <slug> — <Title>` unwraps; bare `# Plan: <slug>` or `# Plan` returns null
    const pSep = path.join(repo, "sep-plan.md");
    fs.writeFileSync(pSep, "# Plan: `fix-login` — 修复登录态续期\n", "utf8");
    assert.equal(extractPlanHeadingTitle(pSep, "fix-login"), "修复登录态续期");

    const pSame = path.join(repo, "same-plan.md");
    fs.writeFileSync(pSame, "# Plan: fix-login\n", "utf8");
    assert.equal(extractPlanHeadingTitle(pSame, "fix-login"), null);

    // 3b. Hyphenated prefix collision: `slug = "pre-tool"` must NOT slice `# Plan: pre-tool-use hook 优化` into `use hook 优化`
    const pPrefix = path.join(repo, "prefix-plan.md");
    fs.writeFileSync(pPrefix, "# Plan: pre-tool-use hook 优化\n", "utf8");
    assert.equal(extractPlanHeadingTitle(pPrefix, "pre-tool"), "pre-tool-use hook 优化");

    // 4. Explicit `--title` passed at createTask is never overwritten by plan.md H1
    const tExplicit = createTask(repo, "explicit-slug", "Explicit CLI Title", "sess-t2");
    fs.writeFileSync(path.join(tExplicit.absDir, "plan.md"), "# Plan: Plan Heading Title\n", "utf8");
    const aExplicit = archiveTask(repo, "explicit-slug", "sess-t2");
    assert.equal(aExplicit.record.title, "Explicit CLI Title");

    const idx = fs.readFileSync(path.join(repo, a1.indexRelPath), "utf8");
    assert.match(idx, /\| m0-2-auth-context \| M0\.2 — 极简 JWT \(HS256\) \\\| 即时吊销 \|/);
    assert.match(idx, /\| explicit-slug \| Explicit CLI Title \|/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("startTask enforces turn snapshot only for bridged Antigravity sessions; standalone terminal and Codex stay compatible", () => {
  const repo = makeTempRepo(false);
  try {
    const cliPath = path.resolve(process.cwd(), "dist/cli.js");

    // 1. Standalone terminal (no TLX_SESSION_ID) starts directly without a turn snapshot
    const tStandalone = createTask(repo, "standalone-start", "Standalone Start", "term-sess");
    fs.writeFileSync(path.join(tStandalone.absDir, "plan.md"), "# Plan: Standalone\n\n- Edit `src/a.ts`\n", "utf8");
    const envClean = { ...process.env };
    delete envClean.TLX_SESSION_ID;
    delete envClean.CODEX_THREAD_ID;
    const standaloneOut = execFileSync(process.execPath, [cliPath, "task", "start", "standalone-start"], {
      cwd: repo,
      env: envClean,
      encoding: "utf8",
    });
    assert.match(standaloneOut, /Started task: .*standalone-start \(status: building\)/);

    // 2. Codex CLI session (CODEX_THREAD_ID without TLX_SESSION_ID) starts directly without a turn snapshot
    const tCodex = createTask(repo, "codex-start", "Codex Start", "codex-thread-1");
    fs.writeFileSync(path.join(tCodex.absDir, "plan.md"), "# Plan: Codex\n\n- Edit `src/b.ts`\n", "utf8");
    const codexOut = execFileSync(process.execPath, [cliPath, "task", "start", "codex-start"], {
      cwd: repo,
      env: { ...envClean, CODEX_THREAD_ID: "codex-thread-1" },
      encoding: "utf8",
    });
    assert.match(codexOut, /Started task: .*codex-start \(status: building\)/);

    // 3. Direct API startTask with bridgedSessionId rejects when snapshot is missing and keeps planning
    const tBridged = createTask(repo, "bridged-api", "Bridged API", "agy-conv-1");
    fs.writeFileSync(path.join(tBridged.absDir, "plan.md"), "# Plan: Bridged\n\n- Edit `src/c.ts`\n", "utf8");
    assert.throws(
      () => startTask(repo, "bridged-api", { sessionId: "agy-conv-1", bridgedSessionId: "agy-conv-1" }),
      /Cannot start "bridged-api" in the same turn/,
    );
    assert.equal(resolveActiveTask(repo, "bridged-api")?.record.status, "planning");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("startTask snapshots approvedGovernancePaths & largeSliceApproved once on planning->building and preserves snapshot on building re-entry", () => {
  const repo = makeTempRepo(false);
  try {
    const task = createTask(repo, "gov-snap", "Gov Snap", "sess-gov");
    fs.writeFileSync(
      path.join(task.absDir, "plan.md"),
      [
        "# Plan: Gov Snap",
        "",
        "- **治理变更**：`.agents/skills/tlx-plan/SKILL.md`, `.trellis/spec/api/`（同步文档）",
        "- 实跑 `AGENTS.md` 中的命令，遵守 `.trellis/spec/other.md`",
        "```markdown",
        "- **治理变更**：AGENTS.md",
        "```",
        "- Edit `src/core/app.ts`",
        "",
      ].join("\n"),
      "utf8",
    );

    const started = startTask(repo, "gov-snap", { sessionId: "sess-gov" });
    assert.equal(started.record.status, "building");
    assert.equal(started.record.largeSliceApproved, false);
    assert.deepEqual(started.record.approvedGovernancePaths, [
      ".agents/skills/tlx-plan/SKILL.md",
      ".trellis/spec/api/",
    ]);

    // Mutating plan.md during building and re-running startTask --large must NOT expand snapshot or flip largeSliceApproved
    fs.writeFileSync(
      path.join(task.absDir, "plan.md"),
      "# Plan: Gov Snap\n\n- **治理变更**：`AGENTS.md`, `.agents/`\n- Edit `src/core/app.ts`\n",
      "utf8",
    );
    const reentered = startTask(repo, "gov-snap", { sessionId: "sess-gov", large: true });
    assert.equal(reentered.record.status, "building");
    assert.equal(reentered.record.largeSliceApproved, false);
    assert.deepEqual(reentered.record.approvedGovernancePaths, [
      ".agents/skills/tlx-plan/SKILL.md",
      ".trellis/spec/api/",
    ]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("governance parser & matcher handle Markdown links, bold-colon variants, traversal/none rejection, dir-prefix non-bleed, and CLI-managed state protection", () => {
  const parsed = parseApprovedGovernancePaths(
    [
      "# Plan",
      "- **治理变更**：[tlx-plan](.agents/skills/tlx-plan/SKILL.md), [api spec](.trellis/spec/api.md)（同步）",
      "- **治理变更：** `AGENTS.md`、`.trellis/spec/`",
      "- 治理文件变更: 无, none, N/A, -, ../AGENTS.md, .trellis/spec/../bin/cli.js, /etc/passwd, C:\\Windows\\win.ini",
      "```markdown",
      "- **治理变更**：.codex/hooks.json",
      "```",
    ].join("\n"),
  );
  assert.deepEqual(parsed, [
    ".agents/skills/tlx-plan/SKILL.md",
    ".trellis/spec/",
    ".trellis/spec/api.md",
    "AGENTS.md",
  ]);

  // Exact file & trailing '/' dir prefix match cleanly without sibling bleed
  assert.equal(isGovernancePathApproved(".agents/skills/tlx-plan/SKILL.md", parsed), true);
  assert.equal(isGovernancePathApproved(".trellis/spec/auth.md", [".trellis/spec/"]), true);
  assert.equal(isGovernancePathApproved(".trellis/spec2/auth.md", [".trellis/spec/"]), false);
  assert.equal(isGovernancePathApproved(".trellis/spec/auth.md", [".trellis/spec"]), false);

  // CLI-managed state files (.ack.json and task.json) are never unlocked even by directory prefix or explicit path
  assert.equal(isProtectedGovernanceRelPath(".trellis/spec/.ack.json"), true);
  assert.equal(isGovernancePathApproved(".trellis/spec/.ack.json", [".trellis/spec/", ".trellis/spec/.ack.json"]), false);
  assert.equal(
    isGovernancePathApproved(".trellis/tasks/alice/2026-12-25-demo/task.json", [
      ".trellis/tasks/",
      ".trellis/tasks/alice/2026-12-25-demo/task.json",
    ]),
    false,
  );

  // Default plan template governance slot parses to empty whitelist, and parenthetical notes with commas/semicolons stay intact
  const defaultTemplate = renderPlanTemplate("Demo");
  assert.match(defaultTemplate, /独立验收/);
  assert.doesNotMatch(defaultTemplate, /<= 12/);
  assert.match(defaultTemplate, /- \*\*治理变更\*\*：无（/);
  assert.deepEqual(parseApprovedGovernancePaths(defaultTemplate), []);
  assert.deepEqual(
    parseApprovedGovernancePaths(
      [
        "- **治理变更**：无（仅本片拟改对外契约或治理文件时显式列路径，常规改动保持“无”）",
        "- **治理变更**：`.trellis/spec/api.md`（同步字段、状态码；仅契约），`AGENTS.md`（精简红线，勿超限）",
      ].join("\n"),
    ),
    [".trellis/spec/api.md", "AGENTS.md"],
  );

  // Windows case-insensitivity parity
  if (process.platform === "win32") {
    assert.equal(isProtectedGovernanceRelPath("agents.md"), true);
    assert.equal(isGovernancePathApproved("agents.md", ["AGENTS.md"]), true);
  }
});

test("CLI task archive prints a non-blocking Spec tip for multi-area 0-spec slices and stays silent for single-area or non-git repos", () => {
  const gitRepo = makeTempRepo(true);
  const nonGitRepo = makeTempRepo(false);
  try {
    const cliPath = path.resolve(process.cwd(), "dist/cli.js");
    const standaloneEnv = { ...process.env };
    delete standaloneEnv.TLX_SESSION_ID;
    delete standaloneEnv.CODEX_THREAD_ID;

    // 1. Non-git repo: archives cleanly with no Tip
    const ng = createTask(nonGitRepo, "ng-task", "NG Task", "s-ng");
    fs.writeFileSync(path.join(ng.absDir, "plan.md"), "# Plan: NG\n\nDone.\n", "utf8");
    const ngOut = execFileSync(process.execPath, [cliPath, "task", "archive", "ng-task"], {
      cwd: nonGitRepo,
      env: standaloneEnv,
      encoding: "utf8",
    });
    assert.match(ngOut, /Archived:/);
    assert.doesNotMatch(ngOut, /^Tip:/m);

    // 2. Git 0-Spec repo, single-dir change: archives cleanly with no Tip
    const t1 = createTask(gitRepo, "single-area", "Single Area", "s-1");
    fs.mkdirSync(path.join(gitRepo, "server/app"), { recursive: true });
    fs.writeFileSync(path.join(gitRepo, "server/app/a.py"), "a = 1\n", "utf8");
    const singleOut = execFileSync(process.execPath, [cliPath, "task", "archive", "single-area"], {
      cwd: gitRepo,
      env: standaloneEnv,
      encoding: "utf8",
    });
    assert.match(singleOut, /Archived:/);
    assert.doesNotMatch(singleOut, /^Tip:/m);
    assert.ok(t1.record.baseCommit);

    // 3. Git 0-Spec repo, multi-area change committed since task baseCommit: prints 1-line Tip
    execFileSync("git", ["add", "."], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: gitRepo, stdio: "ignore" });
    createTask(gitRepo, "cross-area", "Cross Area", "s-2");
    fs.mkdirSync(path.join(gitRepo, "android/app"), { recursive: true });
    fs.writeFileSync(path.join(gitRepo, "android/app/Ui.kt"), "val ui = 1\n", "utf8");
    fs.writeFileSync(path.join(gitRepo, "server/app/a.py"), "a = 2\n", "utf8");
    execFileSync("git", ["add", "android/app/Ui.kt", "server/app/a.py"], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "cross-module slice"], { cwd: gitRepo, stdio: "ignore" });

    const multiOut = execFileSync(process.execPath, [cliPath, "task", "archive", "cross-area"], {
      cwd: gitRepo,
      env: standaloneEnv,
      encoding: "utf8",
    });
    assert.match(multiOut, /Archived:/);
    assert.match(multiOut, /^Tip: Changed areas without a covering Spec: android\/app\/, server\/app\/\. .*tlx-distill/m);
  } finally {
    fs.rmSync(gitRepo, { recursive: true, force: true });
    fs.rmSync(nonGitRepo, { recursive: true, force: true });
  }
});

test("archiveTask emits deterministic Fail-Open audit warnings for building tasks and skips audit for planning drafts", (t) => {
  const gitRepo = makeTempRepo(true);
  const nonGitRepo = makeTempRepo(false);
  try {
    // Seed gitRepo with two watched specs + an existing test file
    fs.mkdirSync(path.join(gitRepo, ".trellis/spec"), { recursive: true });
    fs.mkdirSync(path.join(gitRepo, "src"), { recursive: true });
    fs.mkdirSync(path.join(gitRepo, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(gitRepo, ".trellis/spec/core.md"),
      "---\ncovers:\n  - src/core.ts\n---\n# Core Spec\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(gitRepo, ".trellis/spec/auth.md"),
      "---\ncovers:\n  - src/auth.ts\n---\n# Auth Spec\n",
      "utf8",
    );
    fs.writeFileSync(path.join(gitRepo, "src/core.ts"), "export const core = 1;\n", "utf8");
    fs.writeFileSync(path.join(gitRepo, "src/auth.ts"), "export const auth = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(gitRepo, "test/core.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(1, 1);\nassert.equal(2, 2);\n',
      "utf8",
    );
    ackSpecs(gitRepo, ["core.md", "auth.md"]);
    execFileSync("git", ["add", "."], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "seed specs and test"], { cwd: gitRepo, stdio: "ignore" });

    // 1. Planning draft skips audit completely even when stale spec and test edits exist
    const draft = createTask(gitRepo, "planning-draft", "Draft", "sess-draft");
    fs.writeFileSync(path.join(gitRepo, "src/core.ts"), "export const core = 2;\n", "utf8");
    fs.writeFileSync(
      path.join(gitRepo, "test/core.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
      "utf8",
    );
    const archivedDraft = archiveTask(gitRepo, draft.record.slug, "sess-draft");
    assert.deepEqual(archivedDraft.warnings, []);

    // 2. Building task surfaces stale spec, unacked spec-modified, and neutral modified-test warning
    execFileSync("git", ["checkout", "--", "src/core.ts", "test/core.test.ts"], { cwd: gitRepo, stdio: "ignore" });
    const buildTask = createTask(gitRepo, "build-audit", "Build Audit", "sess-build");
    fs.writeFileSync(path.join(buildTask.absDir, "plan.md"), "# Plan: Build Audit\n\nFilled.\n", "utf8");
    startTask(gitRepo, "build-audit", { sessionId: "sess-build" });

    fs.writeFileSync(path.join(gitRepo, "src/core.ts"), "export const core = 3;\n", "utf8");
    fs.appendFileSync(path.join(gitRepo, ".trellis/spec/auth.md"), "\n- updated auth contract\n", "utf8");
    fs.writeFileSync(
      path.join(gitRepo, "test/core.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
      "utf8",
    );

    const archivedBuild = archiveTask(gitRepo, "build-audit", "sess-build");
    assert.equal(archivedBuild.record.status, "archived");
    assert.equal(archivedBuild.warnings.length, 3);
    assert.match(archivedBuild.warnings[0], /🟡 Stale Spec\(s\) detected: \.trellis\/spec\/core\.md/);
    assert.doesNotMatch(archivedBuild.warnings[0], /\bspec ack\b/);
    assert.match(archivedBuild.warnings[1], /🟡 Unacked Spec\(s\) detected: \.trellis\/spec\/auth\.md \(spec-modified\)/);
    assert.match(archivedBuild.warnings[2], /🟡 Existing test assertions were modified or deleted \(test\/core\.test\.ts\)/);
    assert.doesNotMatch(archivedBuild.warnings[2], /unreviewed|未复核/i);

    // 3. Invalid/rebased baseCommit skips diff audit gracefully while STILL running checkSpecs (missing-ack)
    execFileSync("git", ["checkout", "--", "."], { cwd: gitRepo, stdio: "ignore" });
    fs.writeFileSync(
      path.join(gitRepo, ".trellis/spec/new-unacked.md"),
      "---\ncovers:\n  - src/core.ts\n---\n# Unacked\n",
      "utf8",
    );
    const badBaseTask = createTask(gitRepo, "bad-base", "Bad Base", "sess-bad");
    fs.writeFileSync(path.join(badBaseTask.absDir, "plan.md"), "# Plan: Bad Base\n\nFilled.\n", "utf8");
    startTask(gitRepo, "bad-base", { sessionId: "sess-bad" });
    const badTaskJsonPath = path.join(badBaseTask.absDir, "task.json");
    const badJson = JSON.parse(fs.readFileSync(badTaskJsonPath, "utf8")) as Record<string, unknown>;
    badJson.baseCommit = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
    fs.writeFileSync(badTaskJsonPath, JSON.stringify(badJson, null, 2), "utf8");

    const archivedBadBase = archiveTask(gitRepo, "bad-base", "sess-bad");
    assert.equal(archivedBadBase.record.status, "archived");
    assert.ok(archivedBadBase.warnings.some((w) => /missing-ack/.test(w)));
    assert.ok(archivedBadBase.warnings.some((w) => /Skipped git-based test diff audit: baseCommit deadbeef/.test(w)));

    // 4. Non-git repo building task still runs checkSpecs (content-hash stale) and notes non-git diff skip
    fs.mkdirSync(path.join(nonGitRepo, ".trellis/spec"), { recursive: true });
    fs.mkdirSync(path.join(nonGitRepo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(nonGitRepo, ".trellis/spec/app.md"),
      "---\ncovers:\n  - src/app.ts\n---\n# App\n",
      "utf8",
    );
    fs.writeFileSync(path.join(nonGitRepo, "src/app.ts"), "export const app = 1;\n", "utf8");
    ackSpecs(nonGitRepo, ["app.md"]);
    const ngBuild = createTask(nonGitRepo, "ng-build", "NG Build", "sess-ng");
    fs.writeFileSync(path.join(ngBuild.absDir, "plan.md"), "# Plan: NG Build\n\nFilled.\n", "utf8");
    startTask(nonGitRepo, "ng-build", { sessionId: "sess-ng" });
    fs.writeFileSync(path.join(nonGitRepo, "src/app.ts"), "export const app = 2;\n", "utf8");

    const archivedNg = archiveTask(nonGitRepo, "ng-build", "sess-ng");
    assert.equal(archivedNg.record.status, "archived");
    assert.ok(archivedNg.warnings.some((w) => /Stale Spec\(s\) detected: \.trellis\/spec\/app\.md/.test(w)));
    assert.ok(archivedNg.warnings.some((w) => /Not a git repository; skipped git-based test diff audit/.test(w)));

    // 5. Fail-Open: unexpected Spec I/O error inside audit never blocks archiving
    const failOpenTask = createTask(nonGitRepo, "fail-open", "Fail Open", "sess-fo");
    fs.writeFileSync(path.join(failOpenTask.absDir, "plan.md"), "# Plan: Fail Open\n\nFilled.\n", "utf8");
    startTask(nonGitRepo, "fail-open", { sessionId: "sess-fo" });
    const origReadFileSync = fs.readFileSync;
    t.mock.method(fs, "readFileSync", ((filePath: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof filePath === "string" && filePath.replace(/\\/g, "/").endsWith(".trellis/spec/app.md")) {
        throw new Error("simulated EACCES on spec");
      }
      return (origReadFileSync as (...args: unknown[]) => unknown)(filePath, ...rest);
    }) as typeof fs.readFileSync);

    const archivedFailOpen = archiveTask(nonGitRepo, "fail-open", "sess-fo");
    assert.equal(archivedFailOpen.record.status, "archived");
    assert.ok(archivedFailOpen.warnings.some((w) => /Spec audit skipped due to unexpected error: simulated EACCES/.test(w)));
  } finally {
    t.mock.restoreAll();
    fs.rmSync(gitRepo, { recursive: true, force: true });
    fs.rmSync(nonGitRepo, { recursive: true, force: true });
  }
});

test("CLI task archive prints Audit: lines for building task warnings", () => {
  const repo = makeTempRepo(true);
  const cliPath = path.resolve(process.cwd(), "dist-test", "src", "cli.js");
  const standaloneEnv = { ...process.env };
  delete standaloneEnv.TLX_SESSION_ID;
  delete standaloneEnv.CODEX_THREAD_ID;

  try {
    fs.mkdirSync(path.join(repo, ".trellis/spec"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".trellis/spec/api.md"),
      "---\ncovers:\n  - src/api.ts\n---\n# API\n",
      "utf8",
    );
    fs.writeFileSync(path.join(repo, "src/api.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(repo, "test/api.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(1, 1);\nassert.equal(2, 2);\n',
      "utf8",
    );
    ackSpecs(repo, ["api.md"]);
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: repo, stdio: "ignore" });

    const created = createTask(repo, "cli-audit", "CLI Audit", "sess-cli");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan: CLI Audit\n\nFilled.\n", "utf8");
    startTask(repo, "cli-audit", { sessionId: "sess-cli" });

    fs.writeFileSync(path.join(repo, "src/api.ts"), "export const a = 2;\n", "utf8");
    fs.writeFileSync(
      path.join(repo, "test/api.test.ts"),
      'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
      "utf8",
    );

    const out = execFileSync(process.execPath, [cliPath, "task", "archive", "cli-audit"], {
      cwd: repo,
      env: standaloneEnv,
      encoding: "utf8",
    });
    assert.match(out, /^Archived:/m);
    assert.match(out, /^Index updated:/m);
    assert.match(out, /^Audit: 🟡 Stale Spec\(s\) detected: \.trellis\/spec\/api\.md/m);
    assert.match(out, /^Audit: 🟡 Existing test assertions were modified or deleted \(test\/api\.test\.ts\)/m);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
