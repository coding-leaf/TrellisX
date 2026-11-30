import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isTargetIgnored, matchesGlob, patternIntersectsTarget } from "../src/core/glob.js";
import { initProject } from "../src/core/init.js";
import { ackSpec, checkSpecs, matchSpecs } from "../src/core/spec.js";
import { createTask } from "../src/core/task.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8" }).trim();
}

function makeGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-spec-test-"));
  git(dir, "init");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
  initProject(dir);

  fs.writeFileSync(path.join(dir, ".gitignore"), "src/api/routes/ignored.ts\n", "utf8");
  fs.mkdirSync(path.join(dir, ".trellis/spec/backend"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".trellis/spec/backend/api.md"),
    `---\ncovers:\n  - src/api/**/*.{ts,tsx}\n  - src/middleware/auth.ts\nignore:\n  - "**/*.test.ts"\n  - "src/api/internal/**"\n---\n# API Spec\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, ".trellis/spec/logging.md"),
    `# Global Logging Spec\n\nNo covers frontmatter.\n`,
    "utf8",
  );

  fs.mkdirSync(path.join(dir, "src/api/routes"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src/api/internal"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src/middleware"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/api/routes/user.ts"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "src/api/internal/secret.ts"), "export const s = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "src/middleware/auth.ts"), "export const auth = true;\n", "utf8");

  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial commit");
  return dir;
}

test("glob engine handles brace expansion, recursive extension dir-intersection, dir ignore, and malformed brackets", () => {
  assert.equal(matchesGlob("src/a.ts", "src/**/*.{ts,tsx}"), true);
  assert.equal(matchesGlob("src/sub/b.tsx", "src/**/*.{ts,tsx}"), true);
  assert.equal(matchesGlob("src/sub/b.js", "src/**/*.{ts,tsx}"), false);

  // Recursive extension glob MUST intersect subdirectory targets in Plan phase; single-level globs MUST NOT over-match subdirs
  assert.equal(patternIntersectsTarget("src/**/*.ts", "src/api/", true), true);
  assert.equal(patternIntersectsTarget("src/api/**/*.{ts,tsx}", "src/api/routes/", true), true);
  assert.equal(patternIntersectsTarget("src/*.ts", "src/api/", true), false);
  assert.equal(patternIntersectsTarget("src/*", "src/api/", true), false);
  assert.equal(patternIntersectsTarget("src/api/auth.ts", "src/api/auth.ts/", true), false);

  // Directory ignore works for directory globs without over-ignoring file-extension ignores
  assert.equal(isTargetIgnored("src/api/internal/", true, ["src/api/internal/**"]), true);
  assert.equal(isTargetIgnored("src/api/", true, ["**/*.test.ts"]), false);

  // Malformed character class must not throw
  assert.doesNotThrow(() => matchesGlob("src/[abc.ts", "src/[abc.ts"));
});

test("spec match: Plan dir intersection, dir ignore, multi-commit baseCommit, and Chinese filenames", () => {
  const repo = makeGitRepo();
  try {
    // Plan phase: subdirectory intersects `src/api/**/*.{ts,tsx}`, ignored dir is excluded
    const planRes = matchSpecs(repo, ["src/api/routes/", "src/api/internal/"]);
    assert.equal(planRes.mode, "explicit");
    assert.equal(planRes.matched.length, 1);
    assert.equal(planRes.matched[0].spec, ".trellis/spec/backend/api.md");
    assert.deepEqual(planRes.matched[0].matchedBy, ["src/api/routes/"]);
    assert.deepEqual(planRes.globalSpecs, [".trellis/spec/logging.md"]);

    // Multi-commit task: create task (captures baseCommit), edit + commit Chinese filename
    const task = createTask(repo, "multi-commit", "Multi commit", "s1");
    fs.writeFileSync(path.join(repo, "src/api/routes/用户.ts"), "export const u = 1;\n", "utf8");
    git(repo, "add", "src/api/routes/用户.ts");
    git(repo, "commit", "-m", "mid-task commit");

    // Working tree is clean now, but passing task.baseCommit OR relative git ref (`HEAD~1`) MUST still match!
    const multiRes = matchSpecs(repo, undefined, { baseCommit: task.record.baseCommit });
    assert.equal(multiRes.matched.length, 1);
    assert.ok(multiRes.matched[0].matchedBy.includes("src/api/routes/用户.ts"));

    const refRes = matchSpecs(repo, undefined, { baseCommit: "HEAD~1" });
    assert.equal(refRes.matched.length, 1);
    assert.ok(refRes.matched[0].matchedBy.includes("src/api/routes/用户.ts"));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("2B content-hash .ack.json: pre-commit ack stays clean after commit, CRLF-safe, specHash invalidates on spec edit, respects .gitignore", () => {
  const repo = makeGitRepo();
  try {
    // Clean initially
    assert.equal(checkSpecs(repo).stale.length, 0);

    // Create a gitignored file matching covers -> must be ignored by ack & check
    fs.writeFileSync(path.join(repo, "src/api/routes/ignored.ts"), "export const ignored = 1;\n", "utf8");

    // 1. Modify covered file (UNCOMMITTED) -> stale
    fs.writeFileSync(path.join(repo, "src/api/routes/user.ts"), "export const v = 2;\n", "utf8");
    assert.equal(checkSpecs(repo).stale.length, 1);

    // 2. Ack BEFORE commit -> immediately clean BEFORE commit!
    const acked = ackSpec(repo, "backend/api.md");
    assert.equal(acked.fileCount, 2); // user.ts + auth.ts (ignored.ts & internal/ excluded!)
    assert.equal(checkSpecs(repo).stale.length, 0);

    // 3. Commit code + .ack.json together in ONE commit -> STILL clean AFTER commit!
    git(repo, "add", "src/api/routes/user.ts", ".trellis/spec/.ack.json");
    git(repo, "commit", "-m", "refactor user route and ack spec");
    assert.equal(checkSpecs(repo).stale.length, 0);

    // 4. CRLF vs LF difference must NOT trigger false staleness
    fs.writeFileSync(path.join(repo, "src/api/routes/user.ts"), "export const v = 2;\r\n", "utf8");
    assert.equal(checkSpecs(repo).stale.length, 0);

    // 5. Edit BOTH code and Spec together and commit -> specHash changed, old ack auto-invalidates -> falls back to git log -1 -> CLEAN!
    fs.writeFileSync(path.join(repo, "src/api/routes/user.ts"), "export const v = 3;\n", "utf8");
    fs.appendFileSync(path.join(repo, ".trellis/spec/backend/api.md"), "\n- v3 contract added.\n", "utf8");
    git(repo, "add", "src/api/routes/user.ts", ".trellis/spec/backend/api.md");
    git(repo, "commit", "-m", "update user route and spec together");
    assert.equal(checkSpecs(repo).stale.length, 0);

    // 6. Unmapped areas across arbitrary nesting depths use pure parent dir
    fs.mkdirSync(path.join(repo, "internal/billing"), { recursive: true });
    fs.writeFileSync(path.join(repo, "internal/billing/charge.go"), "package billing\n", "utf8");
    fs.mkdirSync(path.join(repo, "web/src/views/billing"), { recursive: true });
    fs.writeFileSync(path.join(repo, "web/src/views/billing/index.vue"), "<template />\n", "utf8");
    const withUnmapped = checkSpecs(repo);
    assert.ok(withUnmapped.unmappedAreas.includes("internal/billing/"));
    assert.ok(withUnmapped.unmappedAreas.includes("web/src/views/billing/"));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
