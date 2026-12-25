import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { BOOLEAN_FLAGS, parseFlags, SHORT_BOOLEAN_FLAGS, VALUE_FLAGS } from "../src/core/flags.js";
import { initProject } from "../src/core/init.js";
import { resolveBridgedAgentSessionId, resolveBridgedAgySessionId } from "../src/core/session.js";
import { archiveTask, createTask, startTask } from "../src/core/task.js";
import { runAgyHook } from "../src/hooks/agy.js";
import { AGY_PRE_TOOL_USE_MATCHER, CORE_SKILLS, TEMPLATE_AGY_HOOKS_JSON } from "../src/templates/content.js";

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

function parseTsFile(absPath: string): ts.SourceFile {
  const source = fs.readFileSync(absPath, "utf8");
  return ts.createSourceFile(absPath, source, ts.ScriptTarget.Latest, true);
}

function stripCommentsTs(absPath: string): string {
  const sf = parseTsFile(absPath);
  return ts.createPrinter({ removeComments: true }).printFile(sf);
}

function extractModuleSpecifiers(absPath: string): string[] {
  const sf = parseTsFile(absPath);
  const specs: string[] = [];

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0];
      if (arg0 && ts.isStringLiteral(arg0)) {
        if (
          node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require")
        ) {
          specs.push(arg0.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return specs;
}

function listJsFilesRel(dir: string, baseDir: string = dir): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listJsFilesRel(abs, baseDir));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      out.push(path.relative(baseDir, abs).split(path.sep).join("/"));
    }
  }
  return out.sort();
}

function normalizeLf(raw: string): string {
  return raw.replace(/\r\n/g, "\n");
}

function buildSrcImportGraph(): Map<string, string[]> {
  const srcRoot = path.join(REPO_ROOT, "src");
  const srcFiles = listTsFiles(srcRoot);
  const graph = new Map<string, string[]>();

  for (const abs of srcFiles) {
    const rel = toPosixRel(abs);
    const deps: string[] = [];
    for (const spec of extractModuleSpecifiers(abs)) {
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
  return graph;
}

function reachableFrom(graph: Map<string, string[]>, start: string): Set<string> {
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
    for (const spec of extractModuleSpecifiers(abs)) {
      const isRelative = spec.startsWith("./") || spec.startsWith("../");
      const isNodeBuiltin = spec.startsWith("node:");
      if (!isRelative && !isNodeBuiltin) {
        violations.push(`${rel} -> ${spec}`);
      }
    }
  }

  assert.deepEqual(violations, [], `Non-builtin runtime imports found in src/: ${violations.join(", ")}`);
});

test("repo invariant: src/ module import graph is strictly acyclic and enforces unidirectional core/template/hook layering", () => {
  const graph = buildSrcImportGraph();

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

  // 2. Assert unidirectional core/templates layering: core/* and templates/* must NEVER reach hooks/*
  for (const node of graph.keys()) {
    if (!node.startsWith("src/core/") && !node.startsWith("src/templates/")) continue;
    const reachable = reachableFrom(graph, node);
    const leakedHooks = [...reachable].filter((dep) => dep.startsWith("src/hooks/"));
    assert.deepEqual(
      leakedHooks,
      [],
      `Layering violation: ${node} transitively depends on hooks: ${leakedHooks.join(", ")}`,
    );
  }
});

test("repo invariant: pure strategy modules perform zero disk or child-process I/O", () => {
  const pureModules = [
    "src/core/flags.ts",
    "src/core/glob.ts",
  ];
  const allowedInternalDeps = new Set([...pureModules, "src/core/paths.ts"]);
  const allowedPureBuiltins = new Set(["node:path"]);
  const allowedPathsExports = new Set([
    "DIR_TRELLIS",
    "DIR_RUNTIME",
    "REPO_CLI_REL_PATH",
    "REPO_CLI_CMD",
    "toPosix",
    "relPosix",
    "isPathInside",
    "equalsRelPath",
    "sanitizeSessionId",
  ]);
  const graph = buildSrcImportGraph();

  for (const rel of pureModules) {
    const abs = path.join(REPO_ROOT, rel);
    const specs = extractModuleSpecifiers(abs);
    for (const spec of specs) {
      if (spec.startsWith("node:")) {
        assert.equal(
          allowedPureBuiltins.has(spec),
          true,
          `Pure module ${rel} must only import pure Node builtins (${[...allowedPureBuiltins].join(", ")}), got "${spec}"`,
        );
      }
    }

    const reachable = reachableFrom(graph, rel);
    const forbiddenDeps = [...reachable].filter((dep) => !allowedInternalDeps.has(dep));
    assert.deepEqual(
      forbiddenDeps,
      [],
      `Pure module ${rel} must not reach stateful/I/O modules: ${forbiddenDeps.join(", ")}`,
    );

    // AST check: any import or re-export from core/paths.js may only reference allowlisted pure path helpers
    const sf = parseTsFile(abs);
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
        const resolvedJs = path.resolve(path.dirname(abs), spec);
        const resolvedRel = toPosixRel(
          resolvedJs.endsWith(".js") ? resolvedJs.slice(0, -3) + ".ts" : resolvedJs + ".ts",
        );
        if (resolvedRel !== "src/core/paths.ts") continue;

        const bindings = stmt.importClause?.namedBindings;
        assert.ok(
          bindings && ts.isNamedImports(bindings),
          `Pure module ${rel} must use named imports from core/paths.js (no namespace import)`,
        );
        for (const el of bindings.elements) {
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          assert.equal(
            allowedPathsExports.has(importedName),
            true,
            `Pure module ${rel} imports non-pure helper "${importedName}" from core/paths.ts`,
          );
        }
      } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
        const resolvedJs = path.resolve(path.dirname(abs), spec);
        const resolvedRel = toPosixRel(
          resolvedJs.endsWith(".js") ? resolvedJs.slice(0, -3) + ".ts" : resolvedJs + ".ts",
        );
        if (resolvedRel !== "src/core/paths.ts") continue;

        assert.ok(
          stmt.exportClause && ts.isNamedExports(stmt.exportClause),
          `Pure module ${rel} must not star-re-export from core/paths.js`,
        );
        for (const el of stmt.exportClause.elements) {
          const exportedName = el.propertyName ? el.propertyName.text : el.name.text;
          assert.equal(
            allowedPathsExports.has(exportedName),
            true,
            `Pure module ${rel} re-exports non-pure helper "${exportedName}" from core/paths.ts`,
          );
        }
      }
    }
  }
});

test("repo invariant: .trellis/bin/ stays in exact sync with compiled src/ (LF-normalized, zero orphans)", () => {
  const expectedJs = listTsFiles(path.join(REPO_ROOT, "src"))
    .map((abs) => toPosixRel(abs).replace(/^src\//, "").replace(/\.ts$/, ".js"))
    .sort();
  const binDir = path.join(REPO_ROOT, ".trellis/bin");
  const actualBinJs = listJsFilesRel(binDir);
  assert.deepEqual(
    actualBinJs,
    expectedJs,
    ".trellis/bin/ .js file list diverges from src/. Run `pnpm build && node dist/cli.js init --bin-only`.",
  );

  const binPkgPath = path.join(binDir, "package.json");
  assert.equal(fs.existsSync(binPkgPath), true, ".trellis/bin/package.json must exist for ESM boundary");
  assert.deepEqual(JSON.parse(fs.readFileSync(binPkgPath, "utf8")), { type: "module" });

  const distTestSrcDir = path.join(REPO_ROOT, "dist-test/src");
  assert.equal(fs.existsSync(distTestSrcDir), true, "dist-test/src must exist when running tests");

  const distDir = path.join(REPO_ROOT, "dist");
  const checkDist = fs.existsSync(distDir);
  const mismatched: string[] = [];

  for (const relJs of expectedJs) {
    const binContent = normalizeLf(fs.readFileSync(path.join(binDir, relJs), "utf8"));
    const distTestPath = path.join(distTestSrcDir, relJs);
    assert.equal(fs.existsSync(distTestPath), true, `Missing compiled file in dist-test/src/: ${relJs}`);
    const distTestContent = normalizeLf(fs.readFileSync(distTestPath, "utf8"));
    if (binContent !== distTestContent) {
      mismatched.push(`${relJs} (vs dist-test/src)`);
      continue;
    }
    if (checkDist) {
      const distPath = path.join(distDir, relJs);
      if (!fs.existsSync(distPath)) {
        mismatched.push(`${relJs} (missing in dist/)`);
      } else if (binContent !== normalizeLf(fs.readFileSync(distPath, "utf8"))) {
        mismatched.push(`${relJs} (vs dist/)`);
      }
    }
  }

  assert.deepEqual(
    mismatched,
    [],
    `Stale .trellis/bin/ file(s): ${mismatched.join(", ")}. Run \`pnpm build && node dist/cli.js init --bin-only\`.`,
  );
});

test("repo invariant: CLI flag declarations in flags.ts stay in exact sync with cli.ts consumption", () => {
  // 1. Flag registries must be pairwise disjoint
  for (const f of BOOLEAN_FLAGS) {
    assert.equal(SHORT_BOOLEAN_FLAGS.has(f), false, `Flag "${f}" duplicated in BOOLEAN_FLAGS and SHORT_BOOLEAN_FLAGS`);
    assert.equal(VALUE_FLAGS.has(f), false, `Flag "${f}" duplicated in BOOLEAN_FLAGS and VALUE_FLAGS`);
  }
  for (const s of SHORT_BOOLEAN_FLAGS) {
    assert.equal(VALUE_FLAGS.has(s), false, `Flag "${s}" duplicated in SHORT_BOOLEAN_FLAGS and VALUE_FLAGS`);
  }

  // 2. AST scan src/cli.ts for all `flags.<name>` and `flags["<name>"]` accesses
  const cliSf = parseTsFile(path.join(REPO_ROOT, "src/cli.ts"));
  const consumed = new Set<string>();
  function visitFlags(node: ts.Node): void {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "flags") {
      consumed.add(node.name.text);
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "flags" &&
      ts.isStringLiteral(node.argumentExpression)
    ) {
      consumed.add(node.argumentExpression.text);
    }
    ts.forEachChild(node, visitFlags);
  }
  visitFlags(cliSf);
  assert.ok(consumed.size > 0, "Expected to find flag references in src/cli.ts");

  const registered = new Set([...BOOLEAN_FLAGS, ...SHORT_BOOLEAN_FLAGS, ...VALUE_FLAGS]);
  const unregistered = [...consumed].filter((f) => !registered.has(f)).sort();
  assert.deepEqual(
    unregistered,
    [],
    `Unregistered CLI flag(s) consumed in src/cli.ts: ${unregistered.join(", ")}. Register in src/core/flags.ts.`,
  );

  // `help` and `h` are handled directly before parseFlags in cli.ts; every other registered flag must be consumed
  const directHelpFlags = new Set(["help", "h"]);
  const unused = [...registered].filter((f) => !directHelpFlags.has(f) && !consumed.has(f)).sort();
  assert.deepEqual(
    unused,
    [],
    `Unused/dead CLI flag(s) registered in src/core/flags.ts: ${unused.join(", ")}`,
  );

  // 3. Runtime contract: boolean flags never swallow following tokens; short flags & value flags parse accurately
  for (const flag of BOOLEAN_FLAGS) {
    const parsed = parseFlags([`--${flag}`, "pos-arg", "-f"]);
    assert.equal(parsed.flags[flag], true, `--${flag} must parse as boolean true`);
    assert.equal(parsed.flags.f, true, `--${flag} must not swallow trailing short flags`);
    assert.deepEqual(parsed.positional, ["pos-arg"], `--${flag} must not swallow following positional arg`);
  }
  for (const short of SHORT_BOOLEAN_FLAGS) {
    const parsed = parseFlags([`-${short}`, "pos-arg"]);
    assert.equal(parsed.flags[short], true, `-${short} must parse as boolean true`);
    assert.deepEqual(parsed.positional, ["pos-arg"], `-${short} must not swallow following positional arg`);
  }
  for (const valFlag of VALUE_FLAGS) {
    const parsed = parseFlags([`--${valFlag}`, "val-1", "pos-arg"]);
    assert.equal(parsed.flags[valFlag], "val-1", `--${valFlag} must capture its value`);
    assert.deepEqual(parsed.positional, ["pos-arg"], `--${valFlag} must leave remaining positional args intact`);
  }
});

test("repo invariant: core/ and hooks/ avoid hardcoded CLI command hints", () => {
  const targets = [
    ...listTsFiles(path.join(REPO_ROOT, "src/core")),
    ...listTsFiles(path.join(REPO_ROOT, "src/hooks")),
  ];
  const hardcodedTlxRe = /\btlx\s+(?:task|spec|diff-tests|user)\b/i;
  const hardcodedLocalCliRe = /\bnode\s+\.trellis\/bin\/cli\.js\s+(?:task|spec|diff-tests|user)\b/i;
  const violations: string[] = [];

  for (const abs of targets) {
    const rel = toPosixRel(abs);
    const cleaned = stripCommentsTs(abs);
    if (rel === "src/hooks/agy.ts") {
      // Guard against comment-stripping blind spots erasing code after `/**` inside template literals
      assert.match(cleaned, /function handlePreToolUse/, "stripCommentsTs must preserve handlePreToolUse in agy.ts");
    }
    if (hardcodedTlxRe.test(cleaned)) {
      violations.push(`${rel} contains hardcoded "tlx <subcmd>"`);
    }
    if (hardcodedLocalCliRe.test(cleaned)) {
      violations.push(`${rel} contains hardcoded "node .trellis/bin/cli.js <subcmd>"`);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Hardcoded CLI hints found (use repoCliCommand / injected cliCmd instead): ${violations.join("; ")}`,
  );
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

test("repo invariant: .agents/skills/tlx-*/SKILL.md stays in exact sync with CORE_SKILLS (LF-normalized)", () => {
  const skillsRoot = path.join(REPO_ROOT, ".agents/skills");
  assert.equal(fs.existsSync(skillsRoot), true, ".agents/skills directory must exist");

  const actualTlxSkills = fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("tlx-"))
    .map((entry) => entry.name)
    .sort();
  const expectedTlxSkills = Object.keys(CORE_SKILLS).sort();
  assert.deepEqual(
    actualTlxSkills,
    expectedTlxSkills,
    ".agents/skills/tlx-* directories diverge from CORE_SKILLS in src/templates/content.ts",
  );

  for (const [skillName, expectedBody] of Object.entries(CORE_SKILLS)) {
    const skillFile = path.join(skillsRoot, skillName, "SKILL.md");
    assert.equal(fs.existsSync(skillFile), true, `Missing .agents/skills/${skillName}/SKILL.md`);
    const actualBody = normalizeLf(fs.readFileSync(skillFile, "utf8"));
    assert.equal(
      actualBody,
      normalizeLf(expectedBody),
      `.agents/skills/${skillName}/SKILL.md diverges from CORE_SKILLS["${skillName}"] in src/templates/content.ts`,
    );
  }
});

test("repo invariant: bridged session boundary separates AGY-only task start gate from cross-host spec ack gate", () => {
  const prevTlx = process.env.TLX_SESSION_ID;
  const prevCodex = process.env.CODEX_THREAD_ID;
  try {
    // 1. Behavioral contract: AGY-only resolver ignores CODEX_THREAD_ID; cross-host resolver recognizes both and skips "default"
    delete process.env.TLX_SESSION_ID;
    process.env.CODEX_THREAD_ID = "codex-thread-check";
    assert.equal(resolveBridgedAgySessionId(), null);
    assert.equal(resolveBridgedAgentSessionId(), "codex-thread-check");

    process.env.TLX_SESSION_ID = "default";
    assert.equal(resolveBridgedAgySessionId(), null);
    assert.equal(resolveBridgedAgentSessionId(), "codex-thread-check");

    process.env.TLX_SESSION_ID = "agy-session-check";
    assert.equal(resolveBridgedAgySessionId(), "agy-session-check");
    assert.equal(resolveBridgedAgentSessionId(), "agy-session-check");

    delete process.env.TLX_SESSION_ID;
    delete process.env.CODEX_THREAD_ID;
    assert.equal(resolveBridgedAgySessionId(), null);
    assert.equal(resolveBridgedAgentSessionId(), null);
  } finally {
    if (prevTlx === undefined) delete process.env.TLX_SESSION_ID;
    else process.env.TLX_SESSION_ID = prevTlx;
    if (prevCodex === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = prevCodex;
  }

  // 2. Wiring contract in src/cli.ts: task start MUST keep AGY-only resolver (Codex lacks turnPlanSnapshot),
  // while spec ack MUST use cross-host agent resolver.
  const cliSource = stripCommentsTs(path.join(REPO_ROOT, "src/cli.ts"));
  assert.match(
    cliSource,
    /bridgedSessionId:\s*resolveBridgedAgySessionId\(\)\s*\?\?\s*undefined/,
    "src/cli.ts task start must use resolveBridgedAgySessionId() so Codex task start is never locked out",
  );
  assert.doesNotMatch(
    cliSource,
    /bridgedSessionId:\s*resolveBridgedAgentSessionId\(\)/,
    "src/cli.ts task start must never wire resolveBridgedAgentSessionId()",
  );
  assert.match(
    cliSource,
    /resolveBridgedAgentSessionId\(\)[\s\S]{0,180}ackSpecs\([\s\S]{0,120}requireSpecChanged:/,
    "src/cli.ts spec ack must wire resolveBridgedAgentSessionId() into requireSpecChanged",
  );
});
