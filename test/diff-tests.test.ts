import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveDefaultBaseCommit } from "../src/cli.js";
import { scanTestDiff } from "../src/core/diff-tests.js";
import { initProject } from "../src/core/init.js";
import { createTask } from "../src/core/task.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8" }).trim();
}

test("diff-tests catches weakened assertions, deleted test files under diff.noprefix=true, Chinese paths, and multi-commit baseCommit", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-difftests-"));
  try {
    git(repo, "init");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test User");
    // Hostile git config: diff.noprefix = true
    git(repo, "config", "diff.noprefix", "true");

    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "src/calc.test.ts"),
      `test("adds", () => {\n  expect(add(1, 2)).toBe(3);\n});\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, "src/用户.test.ts"),
      `test("zh", () => {\n  expect(true).toBe(true);\n});\n`,
      "utf8",
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    const baseCommit = git(repo, "rev-parse", "HEAD");

    // Mid-task commit: weaken existing assertion AND delete entire Chinese test file
    fs.writeFileSync(
      path.join(repo, "src/calc.test.ts"),
      `test("adds", () => {\n  expect(add(1, 2)).toBeTruthy();\n});\n`,
      "utf8",
    );
    fs.unlinkSync(path.join(repo, "src/用户.test.ts"));
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "mid-task test changes");

    // Also add a brand new untracked test file in working tree
    fs.writeFileSync(path.join(repo, "src/new.test.ts"), `test("new", () => { expect(1).toBe(1); });\n`, "utf8");

    const res = scanTestDiff(repo, baseCommit);
    assert.equal(res.modifiedExistingTests.length, 2);

    const calcEntry = res.modifiedExistingTests.find((m) => m.file === "src/calc.test.ts");
    assert.ok(calcEntry);
    assert.equal(calcEntry.deletedEntireFile, false);
    assert.ok(calcEntry.suspectedAssertionLines.some((l) => l.includes("expect(add(1, 2))")));

    const zhEntry = res.modifiedExistingTests.find((m) => m.file === "src/用户.test.ts");
    assert.ok(zhEntry);
    assert.equal(zhEntry.deletedEntireFile, true);

    assert.deepEqual(res.addedTestFiles, ["src/new.test.ts"]);

    // Invalid explicit baseRef MUST throw (never silently report zero diffs!)
    assert.throws(() => scanTestDiff(repo, "nonexistent-ref-xyz"), /Invalid git base ref/);
    assert.throws(() => resolveDefaultBaseCommit(repo, "nonexistent-ref-xyz", "s1"), /Invalid --base ref/);

    // Valid relative ref (`HEAD~1`) resolves cleanly
    const relResolved = resolveDefaultBaseCommit(repo, "HEAD~1", "s1");
    assert.equal(relResolved.baseCommit, baseCommit);

    // Stale task.baseCommit (e.g. after rebase/amend) warns and falls back to HEAD working tree
    initProject(repo);
    const task = createTask(repo, "rebased-task", "Rebased Task", "s-rebased");
    const taskJsonPath = path.join(task.absDir, "task.json");
    const rec = JSON.parse(fs.readFileSync(taskJsonPath, "utf8")) as Record<string, unknown>;
    rec.baseCommit = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
    fs.writeFileSync(taskJsonPath, JSON.stringify(rec, null, 2), "utf8");
    const fallbackResolved = resolveDefaultBaseCommit(repo, undefined, "s-rebased");
    assert.equal(fallbackResolved.baseCommit, null);
    assert.match(fallbackResolved.warning || "", /no longer exists/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("diff-tests --base resolves merge-base vs working tree, runs without .trellis/, and enforces --strict exit codes", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-difftests-ci-"));
  const cliPath = path.resolve(process.cwd(), "dist-test", "src", "cli.js");
  const runCli = (args: string[]) =>
    spawnSync(process.execPath, [cliPath, ...args], { cwd: repo, encoding: "utf8" });

  try {
    // Plain git repo WITHOUT `.trellis/` directory
    git(repo, "init");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test User");
    git(repo, "checkout", "-b", "main");

    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "src/core.test.ts"),
      `test("core", () => {\n  expect(1 + 1).toBe(2);\n});\n`,
      "utf8",
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "base commit");
    const forkCommit = git(repo, "rev-parse", "HEAD");

    // Create feature branch at forkCommit
    git(repo, "checkout", "-b", "feature");
    fs.writeFileSync(
      path.join(repo, "src/feature.test.ts"),
      `test("feature", () => {\n  expect(true).toBe(true);\n});\n`,
      "utf8",
    );
    git(repo, "add", "src/feature.test.ts");
    git(repo, "commit", "-m", "add feature test");

    // Advance `main` with a new test file AFTER branch fork
    git(repo, "checkout", "main");
    fs.writeFileSync(
      path.join(repo, "src/main-only.test.ts"),
      `test("main only", () => {\n  expect(42).toBe(42);\n});\n`,
      "utf8",
    );
    git(repo, "add", "src/main-only.test.ts");
    git(repo, "commit", "-m", "main adds test after fork");

    // Switch back to `feature`: diff against `main` must use merge-base (forkCommit)
    // so `src/main-only.test.ts` is NOT falsely reported as deleted!
    git(repo, "checkout", "feature");
    const cleanRes = scanTestDiff(repo, "main");
    assert.equal(cleanRes.baseRef, forkCommit);
    assert.deepEqual(cleanRes.modifiedExistingTests, []);
    assert.deepEqual(cleanRes.addedTestFiles, ["src/feature.test.ts"]);

    const strictClean = runCli(["diff-tests", "--base", "main", "--strict"]);
    assert.equal(strictClean.status, 0);

    // Uncommitted working-tree assertion weakening MUST still be caught (merge-base vs working tree, not 3-dot)
    fs.writeFileSync(
      path.join(repo, "src/core.test.ts"),
      `test("core", () => {\n  expect(1 + 1).toBeTruthy();\n});\n`,
      "utf8",
    );
    const dirtyRes = scanTestDiff(repo, "main");
    assert.equal(dirtyRes.modifiedExistingTests.length, 1);
    assert.equal(dirtyRes.modifiedExistingTests[0]?.file, "src/core.test.ts");

    const nonStrictDirty = runCli(["diff-tests", "--base", "main"]);
    assert.equal(nonStrictDirty.status, 0);
    assert.match(nonStrictDirty.stdout, /equivalent contract-evolution migration with full assertion coverage/);

    const strictDirty = runCli(["diff-tests", "--base", "main", "--strict"]);
    assert.equal(strictDirty.status, 1);
    assert.match(strictDirty.stderr, /Strict check failed/);
    assert.match(strictDirty.stderr, /equivalent contract-evolution migration with full assertion coverage/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
