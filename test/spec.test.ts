import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getChangedFilesSince } from "../src/core/git.js";
import { isTargetIgnored, matchesGlob, patternIntersectsTarget } from "../src/core/glob.js";
import { initProject } from "../src/core/init.js";
import { ackSpec, ackSpecs, checkSpecs, findArchiveSpecTipAreas, matchSpecs, parseSpecFrontmatter, readAckMap } from "../src/core/spec.js";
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

test("watch: frontmatter decouples routing (covers) from staleness tracking (watch / watch: [])", () => {
  // Frontmatter parsing cases
  assert.equal(parseSpecFrontmatter("---\ncovers:\n  - src/**\n---\n").watch, undefined);
  assert.deepEqual(parseSpecFrontmatter("---\ncovers:\n  - src/**\nwatch: []\n---\n").watch, []);
  assert.deepEqual(
    parseSpecFrontmatter("---\ncovers:\n  - src/**\nwatch:\n  - src/config.ts\n  - src/guard.ts\n---\n").watch,
    ["src/config.ts", "src/guard.ts"],
  );
  assert.deepEqual(parseSpecFrontmatter("---\ncovers: [src/**]\nwatch: [src/a.ts, src/b.ts]\n---\n").watch, [
    "src/a.ts",
    "src/b.ts",
  ]);
  assert.deepEqual(
    parseSpecFrontmatter('---\ncovers: ["src/**/*.{ts,tsx}", src/{a,b}.ts]\nwatch: [src/{a,b}.ts]\n---\n'),
    {
      covers: ["src/**/*.{ts,tsx}", "src/{a,b}.ts"],
      watch: ["src/{a,b}.ts"],
      ignore: [],
    },
  );
  assert.deepEqual(parseSpecFrontmatter("---\ncovers: src/**\nwatch: src/a.ts\n---\n").watch, ["src/a.ts"]);

  const repo = makeGitRepo();
  try {
    // 1. Decoupled spec: covers whole src/app/** for routing, watches only src/app/config.ts
    fs.mkdirSync(path.join(repo, "src/app/pages"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/app/config.ts"), "export const cfg = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src/app/pages/home.ts"), "export const home = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(repo, ".trellis/spec/backend/app-rules.md"),
      `---\ncovers:\n  - "src/app/**"\nwatch:\n  - "src/app/config.ts"\n---\n# App Rules\n`,
      "utf8",
    );

    // 2. Route-only spec: covers src/docs/** for routing, watch: [] excludes from staleness & ack
    fs.mkdirSync(path.join(repo, "src/docs"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/docs/guide.ts"), "export const g = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(repo, ".trellis/spec/backend/route-only.md"),
      `---\ncovers:\n  - "src/docs/**"\nwatch: []\n---\n# Route Only\n`,
      "utf8",
    );

    git(repo, "add", ".");
    git(repo, "commit", "-m", "add watch and route-only specs");

    // Routing uses covers: for both decoupled and route-only specs
    const matchRes = matchSpecs(repo, ["src/app/pages/home.ts", "src/docs/guide.ts"]);
    assert.deepEqual(
      matchRes.matched.map((m) => m.spec).sort(),
      [".trellis/spec/backend/app-rules.md", ".trellis/spec/backend/route-only.md"],
    );

    // Ack decoupled spec -> hashes ONLY watch: files (1 file: config.ts, NOT home.ts)
    const acked = ackSpec(repo, "backend/app-rules.md");
    assert.equal(acked.fileCount, 1);

    // Route-only spec refuses ack with clear error
    assert.throws(() => ackSpec(repo, "backend/route-only.md"), /watch: \[\]/);

    // Editing consumer files (home.ts, guide.ts) MUST NOT mark either spec stale AND MUST NOT trigger unmappedAreas
    fs.writeFileSync(path.join(repo, "src/app/pages/home.ts"), "export const home = 2;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src/docs/guide.ts"), "export const g = 2;\n", "utf8");
    const checkConsumer = checkSpecs(repo);
    assert.equal(checkConsumer.stale.length, 0);
    assert.equal(checkConsumer.checkedCount, 2); // api.md (fallback covers) + app-rules.md (explicit watch)
    assert.deepEqual(checkConsumer.routeOnlySpecs, [".trellis/spec/backend/route-only.md"]);
    assert.equal(checkConsumer.unmappedAreas.includes("src/app/pages/"), false);
    assert.equal(checkConsumer.unmappedAreas.includes("src/docs/"), false);

    // Editing watched definer file (config.ts) MUST mark app-rules.md stale
    fs.writeFileSync(path.join(repo, "src/app/config.ts"), "export const cfg = 2;\n", "utf8");
    const checkDefiner = checkSpecs(repo);
    assert.equal(checkDefiner.stale.length, 1);
    assert.equal(checkDefiner.stale[0].spec, ".trellis/spec/backend/app-rules.md");
    assert.deepEqual(checkDefiner.stale[0].changedFiles, ["src/app/config.ts"]);

    // Switching app-rules.md to watch: [] and acking api.md prunes app-rules.md from .ack.json
    fs.writeFileSync(
      path.join(repo, ".trellis/spec/backend/app-rules.md"),
      `---\ncovers:\n  - "src/app/**"\nwatch: []\n---\n# App Rules\n`,
      "utf8",
    );
    ackSpec(repo, "backend/api.md");
    const ackMap = readAckMap(repo);
    assert.equal(".trellis/spec/backend/app-rules.md" in ackMap, false);
    assert.equal(".trellis/spec/backend/api.md" in ackMap, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("zero-spec repo short-circuits checkSpecs and matchSpecs without emitting unmappedAreas", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-spec-empty-"));
  try {
    git(repo, "init");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test User");
    initProject(repo);

    fs.mkdirSync(path.join(repo, "internal/proxy"), { recursive: true });
    fs.writeFileSync(path.join(repo, "internal/proxy/server.go"), "package proxy\n", "utf8");

    const checkRes = checkSpecs(repo);
    assert.deepEqual(checkRes, {
      stale: [],
      unacked: [],
      unmappedAreas: [],
      checkedCount: 0,
      routeOnlySpecs: [],
      globalSpecs: [],
    });

    const matchDiff = matchSpecs(repo);
    assert.deepEqual(matchDiff, {
      mode: "git-diff",
      baseCommit: null,
      targets: [],
      matched: [],
      globalSpecs: [],
    });

    const matchExplicit = matchSpecs(repo, ["internal/proxy/server.go"]);
    assert.deepEqual(matchExplicit, {
      mode: "explicit",
      baseCommit: null,
      targets: ["internal/proxy/server.go"],
      matched: [],
      globalSpecs: [],
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("ackSpecs supports atomic multi-path ack, deduplicates paths, and rejects all on any invalid spec", () => {
  const repo = makeGitRepo();
  try {
    // Add a second watched spec and establish a clean ack baseline for both
    fs.mkdirSync(path.join(repo, ".trellis/spec/frontend"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".trellis/spec/frontend/ui.md"),
      "---\ncovers:\n  - src/ui/**/*.tsx\n---\n# UI Spec\n",
      "utf8",
    );
    fs.mkdirSync(path.join(repo, "src/ui"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/ui/Button.tsx"), "export const Button = () => null;\n", "utf8");
    ackSpecs(repo, ["backend/api.md", "frontend/ui.md"]);
    assert.equal(checkSpecs(repo).stale.length, 0);

    // Modify both API and UI watched files so both specs become stale
    fs.writeFileSync(path.join(repo, "src/api/routes/user.ts"), "export const v = 2;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src/ui/Button.tsx"), "export const Button = () => <button>ok</button>;\n", "utf8");

    const beforeCheck = checkSpecs(repo);
    assert.equal(beforeCheck.stale.length, 2);

    // Atomic failure: if second path does not exist, neither spec should be acked
    const ackBefore = readAckMap(repo);
    assert.throws(() => ackSpecs(repo, ["backend/api.md", "backend/nonexistent.md"]), /not found/);
    assert.deepEqual(readAckMap(repo), ackBefore);

    // Multi-path ack via CLI (including duplicate path) succeeds in standalone terminal and clears both stale specs
    const cliPath = path.resolve(process.cwd(), "dist-test", "src", "cli.js");
    const standaloneEnv = { ...process.env };
    delete standaloneEnv.TLX_SESSION_ID;
    delete standaloneEnv.CODEX_THREAD_ID;
    const out = execFileSync(
      process.execPath,
      [cliPath, "spec", "ack", ".trellis/spec/backend/api.md", "frontend/ui.md", "backend/api.md"],
      { cwd: repo, env: standaloneEnv, encoding: "utf8" },
    );
    assert.match(out, /Acked \.trellis\/spec\/backend\/api\.md/);
    assert.match(out, /Acked \.trellis\/spec\/frontend\/ui\.md/);
    assert.equal(out.trim().split(/\r?\n/).length, 2);
    assert.equal(checkSpecs(repo).stale.length, 0);

    // Direct API ackSpecs also returns deduplicated results cleanly
    const res = ackSpecs(repo, ["backend/api.md", "frontend/ui.md"]);
    assert.deepEqual(
      res.map((r) => r.specRelPath),
      [".trellis/spec/backend/api.md", ".trellis/spec/frontend/ui.md"],
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("spec check --strict fails on unacked, modified-without-reack, and stale watched specs; passes when acked or zero/route-only specs", () => {
  const repo = makeGitRepo();
  const cliPath = path.resolve(process.cwd(), "dist-test", "src", "cli.js");
  const runCli = (args: string[]) =>
    spawnSync(process.execPath, [cliPath, ...args], { cwd: repo, encoding: "utf8" });

  try {
    // 1. Watched spec exists with NO .ack.json yet (even though git-fallback sees no changed files!) -> --strict MUST fail
    const missingAckCheck = checkSpecs(repo);
    assert.equal(missingAckCheck.stale.length, 0);
    assert.deepEqual(missingAckCheck.unacked, [{ spec: ".trellis/spec/backend/api.md", reason: "missing-ack" }]);

    const nonStrictMissing = runCli(["spec", "check"]);
    assert.equal(nonStrictMissing.status, 0);

    const strictMissing = runCli(["spec", "check", "--strict"]);
    assert.equal(strictMissing.status, 1);
    assert.match(strictMissing.stdout, /missing-ack/);

    // 2. Also add a route-only spec (watch: []) -> must NOT require ack
    fs.writeFileSync(
      path.join(repo, ".trellis/spec/backend/route-only.md"),
      "---\ncovers:\n  - src/api/**\nwatch: []\n---\n# Route Only\n",
      "utf8",
    );

    // 3. Ack the watched spec -> --strict now exits 0
    ackSpec(repo, "backend/api.md");
    const strictClean = runCli(["spec", "check", "--strict"]);
    assert.equal(strictClean.status, 0);

    // 4. Modify watched code without ack -> stale -> --strict exits 1
    fs.writeFileSync(path.join(repo, "src/api/routes/user.ts"), "export const v = 2;\n", "utf8");
    const strictStale = runCli(["spec", "check", "--strict"]);
    assert.equal(strictStale.status, 1);
    assert.match(strictStale.stdout, /may be stale/);

    // 5. Modify Spec + code and commit together WITHOUT re-running ack -> spec-modified -> --strict MUST fail (shallow CI safety)
    fs.appendFileSync(path.join(repo, ".trellis/spec/backend/api.md"), "\n- v2 contract\n", "utf8");
    git(repo, "add", "src/api/routes/user.ts", ".trellis/spec/backend/api.md");
    git(repo, "commit", "-m", "update code and spec without re-ack");

    const modifiedCheck = checkSpecs(repo);
    assert.equal(modifiedCheck.stale.length, 0);
    assert.deepEqual(modifiedCheck.unacked, [{ spec: ".trellis/spec/backend/api.md", reason: "spec-modified" }]);

    const strictModified = runCli(["spec", "check", "--strict"]);
    assert.equal(strictModified.status, 1);
    assert.match(strictModified.stdout, /spec-modified/);

    // 6. Re-ack -> --strict exits 0 again
    ackSpec(repo, "backend/api.md");
    const strictReacked = runCli(["spec", "check", "--strict"]);
    assert.equal(strictReacked.status, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("findArchiveSpecTipAreas emits uncovered areas for 0-spec multi-area slices and scoped-spec repos while keeping checkSpecs O(1) silent", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-spec-tip-"));
  const nonGitRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-spec-tip-nongit-"));
  try {
    initProject(nonGitRepo);
    assert.deepEqual(findArchiveSpecTipAreas(nonGitRepo, null), []);

    git(repo, "init");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test User");
    initProject(repo);
    fs.mkdirSync(path.join(repo, "android/app"), { recursive: true });
    fs.mkdirSync(path.join(repo, "server/app"), { recursive: true });
    fs.writeFileSync(path.join(repo, "android/app/Main.kt"), "fun main() {}\n", "utf8");
    fs.writeFileSync(path.join(repo, "server/app/main.py"), "x = 1\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "initial");
    const baseSha = git(repo, "rev-parse", "HEAD");

    // 1. 0-Spec repo: single-dir + root docs + .codex/ stay silent
    fs.writeFileSync(path.join(repo, "README.md"), "# Doc\n", "utf8");
    fs.mkdirSync(path.join(repo, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".codex/hooks.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(repo, "android/app/Main.kt"), "fun main() { println(1) }\n", "utf8");
    assert.deepEqual(findArchiveSpecTipAreas(repo, baseSha), []);
    assert.deepEqual(checkSpecs(repo, { baseCommit: baseSha }).unmappedAreas, []);

    // 2. 0-Spec repo: changes across >=2 module areas surface tip areas (both working tree and committed)
    fs.writeFileSync(path.join(repo, "server/app/main.py"), "x = 2\n", "utf8");
    assert.deepEqual(findArchiveSpecTipAreas(repo, baseSha), ["android/app/", "server/app/"]);
    git(repo, "add", ".");
    git(repo, "commit", "-m", "cross-module change");
    assert.deepEqual(findArchiveSpecTipAreas(repo, baseSha), ["android/app/", "server/app/"]);
    // checkSpecs still short-circuits with empty unmappedAreas when 0 specs exist
    assert.deepEqual(checkSpecs(repo, { baseCommit: baseSha }).unmappedAreas, []);

    // 3. Invalid baseCommit gracefully falls back to working tree without throwing
    fs.writeFileSync(path.join(repo, "android/app/Main.kt"), "fun main() { println(11) }\n", "utf8");
    fs.writeFileSync(path.join(repo, "server/app/main.py"), "x = 11\n", "utf8");
    assert.deepEqual(
      findArchiveSpecTipAreas(repo, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"),
      ["android/app/", "server/app/"],
    );
    git(repo, "checkout", "--", "android/app/Main.kt", "server/app/main.py");

    // 4. Scoped Spec repo: covered area silent, uncovered single area surfaced
    fs.mkdirSync(path.join(repo, ".trellis/spec"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".trellis/spec/android.md"),
      "---\ncovers:\n  - android/**\n---\n# Android Spec\n",
      "utf8",
    );
    git(repo, "add", ".trellis/spec/android.md");
    git(repo, "commit", "-m", "add android spec");
    const baseAfterSpec = git(repo, "rev-parse", "HEAD");

    fs.writeFileSync(path.join(repo, "android/app/Main.kt"), "fun main() { println(2) }\n", "utf8");
    assert.deepEqual(findArchiveSpecTipAreas(repo, baseAfterSpec), []);

    fs.writeFileSync(path.join(repo, "server/app/main.py"), "x = 3\n", "utf8");
    assert.deepEqual(findArchiveSpecTipAreas(repo, baseAfterSpec), ["server/app/"]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(nonGitRepo, { recursive: true, force: true });
  }
});

test("bridged agent sessions block silent stale spec ack atomically while allowing initial, modified, clean idempotent, and standalone acks", () => {
  const repo = makeGitRepo();
  const cliPath = path.resolve(process.cwd(), "dist-test", "src", "cli.js");
  const baseEnv = { ...process.env };
  delete baseEnv.TLX_SESSION_ID;
  delete baseEnv.CODEX_THREAD_ID;

  const runCli = (args: string[], extraEnv: Record<string, string> = {}) =>
    spawnSync(process.execPath, [cliPath, ...args], {
      cwd: repo,
      env: { ...baseEnv, ...extraEnv },
      encoding: "utf8",
    });

  try {
    fs.mkdirSync(path.join(repo, ".trellis/spec/frontend"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".trellis/spec/frontend/ui.md"),
      "---\ncovers:\n  - src/ui/**/*.tsx\n---\n# UI Spec\n",
      "utf8",
    );
    fs.mkdirSync(path.join(repo, "src/ui"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/ui/Button.tsx"), "export const Button = () => null;\n", "utf8");

    // 1. First-time ack (no existing entry in .ack.json) is allowed under AGY or Codex bridged sessions (even without .codex/hooks.json)
    const firstAgy = runCli(["spec", "ack", "backend/api.md"], { TLX_SESSION_ID: "agy-sess-1" });
    assert.equal(firstAgy.status, 0, firstAgy.stderr);
    const firstCodex = runCli(["spec", "ack", "frontend/ui.md"], { CODEX_THREAD_ID: "codex-thread-1" });
    assert.equal(firstCodex.status, 0, firstCodex.stderr);

    // 2. Clean (non-stale) spec idempotent re-ack is allowed under bridged sessions
    const cleanAgy = runCli(["spec", "ack", "backend/api.md"], { TLX_SESSION_ID: "agy-sess-1" });
    assert.equal(cleanAgy.status, 0, cleanAgy.stderr);
    const cleanCodex = runCli(["spec", "ack", "frontend/ui.md"], { CODEX_THREAD_ID: "codex-thread-1" });
    assert.equal(cleanCodex.status, 0, cleanCodex.stderr);

    // 3. Make backend/api.md stale (Spec unchanged), and edit both frontend/ui.md Spec + code (valid modified Spec)
    fs.writeFileSync(path.join(repo, "src/api/routes/user.ts"), "export const v = 2;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src/ui/Button.tsx"), "export const Button = () => <button>v2</button>;\n", "utf8");
    fs.appendFileSync(path.join(repo, ".trellis/spec/frontend/ui.md"), "\n- Button renders v2 label\n", "utf8");

    // spec check stale output must NOT give a copy-pasteable `spec ack` command; unacked output still keeps `spec ack`
    const checkOut = runCli(["spec", "check"]);
    assert.equal(checkOut.status, 0);
    const staleSection = checkOut.stdout.split("missing or outdated")[0] ?? "";
    assert.match(staleSection, /may be stale/);
    assert.doesNotMatch(staleSection, /\bspec ack\b/);
    assert.match(staleSection, /standalone terminal/);
    assert.match(checkOut.stdout, /spec-modified/);
    assert.match(checkOut.stdout, /spec ack \.trellis\/spec\/frontend\/ui\.md/);

    // 4. Multi-path ack under AGY bridged session rejects atomically without writing .ack.json
    const ackBefore = readAckMap(repo);
    const blockedAgy = runCli(["spec", "ack", "frontend/ui.md", "backend/api.md"], {
      TLX_SESSION_ID: "agy-sess-1",
    });
    assert.notEqual(blockedAgy.status, 0);
    assert.match(blockedAgy.stderr, /Blocked silent ack/);
    assert.match(blockedAgy.stderr, /\.trellis\/spec\/backend\/api\.md/);
    assert.match(blockedAgy.stderr, /src\/api\/routes\/user\.ts/);
    assert.doesNotMatch(blockedAgy.stderr, /edit.*spec.*unlock/i);
    assert.deepEqual(readAckMap(repo), ackBefore);

    // 5. Codex bridged session in default repo (no .codex/hooks.json) also blocks silent stale ack
    assert.equal(fs.existsSync(path.join(repo, ".codex/hooks.json")), false);
    const blockedCodex = runCli(["spec", "ack", "backend/api.md"], {
      CODEX_THREAD_ID: "codex-thread-99",
    });
    assert.notEqual(blockedCodex.status, 0);
    assert.match(blockedCodex.stderr, /Blocked silent ack/);
    assert.deepEqual(readAckMap(repo), ackBefore);

    // 6. Modified Spec ack succeeds under bridged session
    const modifiedAck = runCli(["spec", "ack", "frontend/ui.md"], { TLX_SESSION_ID: "agy-sess-1" });
    assert.equal(modifiedAck.status, 0, modifiedAck.stderr);

    // 7. Standalone human terminal (including explicit --session) succeeds on unchanged stale Spec
    const humanAck = runCli(["spec", "ack", "backend/api.md", "--session", "manual-terminal"]);
    assert.equal(humanAck.status, 0, humanAck.stderr);
    assert.equal(checkSpecs(repo).stale.length, 0);
    assert.equal(checkSpecs(repo).unacked.length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("getChangedFilesSince aligns with merge-base on diverged branches without leaking sibling branch files", () => {
  const repo = makeGitRepo();
  try {
    const defaultBranch = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
    git(repo, "checkout", "-b", "feature/slice");
    fs.writeFileSync(path.join(repo, "src/api/routes/feature.ts"), "export const feature = 1;\n", "utf8");
    git(repo, "add", "src/api/routes/feature.ts");
    git(repo, "commit", "-m", "feature commit");

    git(repo, "checkout", defaultBranch);
    fs.writeFileSync(path.join(repo, "src/api/routes/sibling.ts"), "export const sibling = 1;\n", "utf8");
    git(repo, "add", "src/api/routes/sibling.ts");
    git(repo, "commit", "-m", "sibling commit");
    const siblingHead = git(repo, "rev-parse", "HEAD");

    git(repo, "checkout", "feature/slice");
    const changed = getChangedFilesSince(repo, siblingHead);
    assert.deepEqual(changed, ["src/api/routes/feature.ts"]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
