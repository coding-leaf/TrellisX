import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
import { archiveTask, createTask, startTask } from "../src/core/task.js";
import { AGY_PRE_TOOL_USE_MATCHER } from "../src/hooks/agy-guard.js";
import { runAgyHook } from "../src/hooks/agy.js";
import { TEMPLATE_AGY_HOOKS_JSON } from "../src/templates/content.js";

const REPO_ROOT = process.cwd();

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(abs));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(abs);
    }
  }
  return out.sort();
}

function extractModuleSpecifiers(source: string): string[] {
  // Strip line/block comments conservatively so commented examples don't trigger false positives
  const cleaned = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const specs: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of cleaned.matchAll(re)) {
      if (match[1]) specs.push(match[1]);
    }
  }
  return specs;
}

function toPosixRel(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join("/");
}

test("repo invariant: zero runtime dependencies in package.json and Node-builtin-only imports in src/", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], "package.json dependencies must stay empty");
  assert.deepEqual(
    Object.keys(pkg.optionalDependencies ?? {}),
    [],
    "package.json optionalDependencies must stay empty",
  );

  const srcFiles = listTsFiles(path.join(REPO_ROOT, "src"));
  assert.ok(srcFiles.length > 0);
  const violations: string[] = [];

  for (const abs of srcFiles) {
    const rel = toPosixRel(abs);
    const content = fs.readFileSync(abs, "utf8");
    for (const spec of extractModuleSpecifiers(content)) {
      const isRelative = spec.startsWith("./") || spec.startsWith("../");
      const isNodeBuiltin = spec.startsWith("node:");
      if (!isRelative && !isNodeBuiltin) {
        violations.push(`${rel} -> ${spec}`);
      }
    }
  }

  assert.deepEqual(violations, [], `Non-builtin runtime imports found in src/: ${violations.join(", ")}`);
});

test("repo invariant: src/ module import graph is strictly acyclic and enforces hook layering DAG", () => {
  const srcRoot = path.join(REPO_ROOT, "src");
  const srcFiles = listTsFiles(srcRoot);
  const graph = new Map<string, string[]>();

  for (const abs of srcFiles) {
    const rel = toPosixRel(abs);
    const content = fs.readFileSync(abs, "utf8");
    const deps: string[] = [];
    for (const spec of extractModuleSpecifiers(content)) {
      if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
      const resolvedJs = path.resolve(path.dirname(abs), spec);
      const resolvedTs = resolvedJs.endsWith(".js")
        ? resolvedJs.slice(0, -3) + ".ts"
        : resolvedJs + ".ts";
      assert.equal(fs.existsSync(resolvedTs), true, `Broken relative import in ${rel}: ${spec}`);
      deps.push(toPosixRel(resolvedTs));
    }
    graph.set(rel, deps);
  }

  // 1. Assert entire src/ graph has zero cycles
  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];
  function dfs(node: string): void {
    state.set(node, "visiting");
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const st = state.get(next);
      if (st === "visiting") {
        const cycleStart = stack.indexOf(next);
        const cycle = [...stack.slice(cycleStart), next].join(" -> ");
        assert.fail(`Circular dependency detected in src/: ${cycle}`);
      }
      if (!st) dfs(next);
    }
    stack.pop();
    state.set(node, "visited");
  }
  for (const node of graph.keys()) {
    if (!state.has(node)) dfs(node);
  }

  // 2. Assert layering: agy-guard.ts never reaches task.ts or agy.ts; shell.ts never reaches agy-guard/agy/task
  function reachableFrom(start: string): Set<string> {
    const seen = new Set<string>();
    const queue = [...(graph.get(start) ?? [])];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const next of graph.get(cur) ?? []) queue.push(next);
    }
    return seen;
  }

  const guardDeps = reachableFrom("src/hooks/agy-guard.ts");
  assert.equal(guardDeps.has("src/core/task.ts"), false, "agy-guard.ts must not depend on src/core/task.ts");
  assert.equal(guardDeps.has("src/hooks/agy.ts"), false, "agy-guard.ts must not depend on src/hooks/agy.ts");

  const shellDeps = reachableFrom("src/hooks/shell.ts");
  assert.equal(shellDeps.has("src/hooks/agy-guard.ts"), false, "shell.ts must not depend on agy-guard.ts");
  assert.equal(shellDeps.has("src/hooks/agy.ts"), false, "shell.ts must not depend on agy.ts");
  assert.equal(shellDeps.has("src/core/task.ts"), false, "shell.ts must not depend on task.ts");
});

test("repo invariant: .agents/hooks.json stays in exact sync with TEMPLATE_AGY_HOOKS_JSON and AGY_PRE_TOOL_USE_MATCHER", () => {
  const repoHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".agents/hooks.json"), "utf8")) as {
    trellisx: { PreToolUse: Array<{ matcher: string }> };
  };
  const templateHooks = JSON.parse(TEMPLATE_AGY_HOOKS_JSON) as unknown;
  assert.deepEqual(repoHooks, templateHooks);
  assert.equal(repoHooks.trellisx.PreToolUse[0]?.matcher, AGY_PRE_TOOL_USE_MATCHER);
});

test("repo invariant: runAgyHook fails open with exact fallback payloads on malformed or crashing inputs", () => {
  const malformedInputs = ["{ invalid json", "null", "42", '["unexpected"]'];
  for (const raw of malformedInputs) {
    assert.equal(runAgyHook("pre-invocation", raw), "{}");
    assert.equal(runAgyHook("pre-tool-use", raw), JSON.stringify({ decision: "allow" }));
    assert.equal(runAgyHook("stop", raw), "{}");
  }
  assert.equal(runAgyHook("unknown-mode", "{}"), "{}");
});

test("repo invariant: archiveTask renames directory before writing status=archived (Windows EBUSY safety)", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-archive-atomic-"));
  try {
    initProject(repo);
    const created = createTask(repo, "busy-lock", "Busy Lock Test", "sess-busy");
    fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan\n\nFilled.\n", "utf8");
    startTask(repo, "busy-lock", { sessionId: "sess-busy" });

    t.mock.method(fs, "renameSync", () => {
      const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
      err.code = "EBUSY";
      throw err;
    });

    assert.throws(() => archiveTask(repo, "busy-lock", "sess-busy"), /EBUSY/);

    // Active task directory must still exist and retain status="building" (never half-archived)
    assert.equal(fs.existsSync(created.absDir), true);
    const taskJson = JSON.parse(fs.readFileSync(path.join(created.absDir, "task.json"), "utf8")) as {
      status: string;
      archivedAt?: string;
    };
    assert.equal(taskJson.status, "building");
    assert.equal(taskJson.archivedAt, undefined);
  } finally {
    t.mock.restoreAll();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("repo invariant: root AGENTS.md stays within minimal context budget (<= 600 bytes)", () => {
  const agentsPath = path.join(REPO_ROOT, "AGENTS.md");
  const size = fs.statSync(agentsPath).size;
  assert.ok(size > 0 && size <= 600, `AGENTS.md is ${size} bytes; keep root instructions <= 600 bytes`);
});
