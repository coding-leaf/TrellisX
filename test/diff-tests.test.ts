import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
