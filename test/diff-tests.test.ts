import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { scanTestDiff } from "../src/core/diff-tests.js";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

test("diff-tests flags modified/deleted existing assertions and separates new test files", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-difftests-"));
  try {
    git(repo, "init");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test User");

    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "src/calc.test.ts"),
      `test("adds", () => {\n  expect(add(1, 2)).toBe(3);\n});\n`,
      "utf8",
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");

    // Weaken existing test assertion + add a brand new test file
    fs.writeFileSync(
      path.join(repo, "src/calc.test.ts"),
      `test("adds", () => {\n  expect(add(1, 2)).toBeTruthy();\n});\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(repo, "src/new.test.ts"), `test("new", () => { expect(1).toBe(1); });\n`, "utf8");

    const res = scanTestDiff(repo);
    assert.equal(res.modifiedExistingTests.length, 1);
    assert.equal(res.modifiedExistingTests[0].file, "src/calc.test.ts");
    assert.ok(res.modifiedExistingTests[0].suspectedAssertionLines.some((l) => l.includes("expect(add(1, 2))")));
    assert.deepEqual(res.addedTestFiles, ["src/new.test.ts"]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
