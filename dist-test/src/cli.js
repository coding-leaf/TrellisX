#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { scanTestDiff } from "./core/diff-tests.js";
import { initProject } from "./core/init.js";
import { findRepoRoot } from "./core/paths.js";
import { syncSkills } from "./core/skill-sync.js";
import { ackSpec, checkSpecs, matchSpecs } from "./core/spec.js";
import { archiveTask, createTask, listActiveTasks, resolveActiveTask, resolveSessionId, startTask, } from "./core/task.js";
import { runAgyHook } from "./hooks/agy.js";
const HELP_TEXT = `TrellisX (tlx) — Lean AI-native coding harness (MVP-0)

Usage:
  tlx init [--force]
      Bootstrap .trellis/, AGENTS.md, 4 core skills, and AGY hooks.json

  tlx task create <slug> [--title "..."] [--session <id>]
      Create a new task in planning state with plan.md template
  tlx task start [slug] [--force] [--session <id>]
      Flip task status planning -> building after plan.md approval
  tlx task current [--session <id>]
      Show active task for current session
  tlx task list
      List all active tasks
  tlx task archive [slug] [--session <id>]
      Move task to archive/ and append 1-line entry to archive/index.md

  tlx spec match [paths...]
      Route relevant Specs via covers: (explicit paths in Plan, or git diff when omitted)
  tlx spec check
      Check stale Specs since last git commit / .ack.json + report unmapped areas
  tlx spec ack <spec-path>
      Record current HEAD in .trellis/spec/.ack.json to clear staleness

  tlx diff-tests [--base <ref>]
      Deterministic scan of modified/deleted existing test assertions in git diff

  tlx skill sync
      Project enabled .trellis/skills/* into .agents/skills/ and .agent/skills/

  tlx hook <pre-invocation|pre-tool-use>
      Antigravity hook runner (reads JSON from stdin, writes JSON to stdout)
`;
function parseFlags(args) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i];
        if (tok === "--force" || tok === "-f" || tok === "--help" || tok === "-h" || tok === "--json") {
            flags[tok.replace(/^-+/, "")] = true;
        }
        else if (tok.startsWith("--") && i + 1 < args.length && !args[i + 1].startsWith("--")) {
            flags[tok.slice(2)] = args[i + 1];
            i += 1;
        }
        else if (tok.startsWith("--")) {
            flags[tok.slice(2)] = true;
        }
        else {
            positional.push(tok);
        }
    }
    return { positional, flags };
}
function requireRepoRoot() {
    const root = findRepoRoot(process.cwd());
    if (!root) {
        throw new Error("Not inside a TrellisX project (.trellis/ not found). Run `tlx init` first.");
    }
    return root;
}
function readAllStdin() {
    try {
        return fs.readFileSync(0, "utf8");
    }
    catch {
        return "";
    }
}
function main() {
    const argv = process.argv.slice(2);
    if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
        process.stdout.write(HELP_TEXT);
        return;
    }
    const cmd = argv[0];
    const rest = argv.slice(1);
    if (cmd === "hook") {
        const mode = (rest[0] || "").trim().toLowerCase();
        const stdin = readAllStdin();
        process.stdout.write(runAgyHook(mode, stdin) + "\n");
        return;
    }
    if (cmd === "init") {
        const { flags } = parseFlags(rest);
        const targetDir = process.cwd();
        const res = initProject(targetDir, { force: Boolean(flags.force || flags.f) });
        console.log(`Initialized TrellisX in ${path.resolve(targetDir)}`);
        if (res.created.length > 0)
            console.log(`  Created/Updated: ${res.created.join(", ")}`);
        if (res.skipped.length > 0)
            console.log(`  Skipped (exists): ${res.skipped.join(", ")}`);
        console.log(`  Synced skills (${res.syncedSkills.length}): ${res.syncedSkills.join(", ")}`);
        if (res.created.includes(".agent/hooks.json")) {
            console.log("  Note: .agent/hooks.json changed — open a new Agent session so the updated hooks take effect.");
        }
        return;
    }
    const repoRoot = requireRepoRoot();
    if (cmd === "task") {
        const sub = rest[0];
        const { positional, flags } = parseFlags(rest.slice(1));
        const sessionId = typeof flags.session === "string" ? flags.session : resolveSessionId();
        if (sub === "create") {
            const slug = positional[0];
            if (!slug)
                throw new Error("Usage: tlx task create <slug> [--title \"...\"]");
            const title = typeof flags.title === "string" ? flags.title : undefined;
            const created = createTask(repoRoot, slug, title, sessionId);
            console.log(`Created task: ${created.relDir} (status: ${created.record.status})`);
            console.log(`Edit ${created.relDir}/plan.md, present it to the user, then run \`tlx task start ${created.record.slug}\`.`);
            return;
        }
        if (sub === "start") {
            const started = startTask(repoRoot, positional[0], {
                sessionId,
                force: Boolean(flags.force || flags.f),
            });
            console.log(`Started task: ${started.relDir} (status: ${started.record.status})`);
            return;
        }
        if (sub === "current") {
            const cur = resolveActiveTask(repoRoot, undefined, sessionId);
            if (!cur) {
                console.log(`No active task (session: ${sessionId})`);
                return;
            }
            console.log(`${cur.relDir}  [${cur.record.status}]  ${cur.record.title}`);
            return;
        }
        if (sub === "list") {
            const list = listActiveTasks(repoRoot);
            if (list.length === 0) {
                console.log("No active tasks.");
                return;
            }
            for (const item of list) {
                console.log(`- ${item.record.slug}  [${item.record.status}]  ${item.relDir}  (${item.record.title})`);
            }
            return;
        }
        if (sub === "archive") {
            const archived = archiveTask(repoRoot, positional[0], sessionId);
            console.log(`Archived: ${archived.archivedRelDir}`);
            console.log(`Index updated: ${archived.indexRelPath}`);
            return;
        }
        throw new Error(`Unknown task subcommand "${sub || ""}". Expected: create | start | current | list | archive`);
    }
    if (cmd === "spec") {
        const sub = rest[0];
        const { positional } = parseFlags(rest.slice(1));
        if (sub === "match") {
            const res = matchSpecs(repoRoot, positional);
            console.log(`Spec Match (mode: ${res.mode}, targets: ${res.targets.length})`);
            if (res.matched.length === 0) {
                console.log("  Matched scoped Specs: (none)");
            }
            else {
                console.log("  Matched scoped Specs:");
                for (const item of res.matched) {
                    console.log(`  - ${item.spec}  <- [${item.matchedBy.join(", ")}]`);
                }
            }
            if (res.globalSpecs.length > 0) {
                console.log(`全局横切 Spec（按需自取）：${res.globalSpecs.join(", ")}`);
            }
            return;
        }
        if (sub === "check") {
            const res = checkSpecs(repoRoot);
            if (res.stale.length === 0) {
                console.log(`Spec Check: all ${res.checkedCount} scoped spec(s) are up to date.`);
            }
            else {
                console.log(`Spec Check: ${res.stale.length}/${res.checkedCount} scoped spec(s) may be stale:`);
                for (const entry of res.stale) {
                    const baseLabel = entry.baseCommit ? entry.baseCommit.slice(0, 8) : "working-tree";
                    console.log(`- ${entry.spec} (base: ${baseLabel})`);
                    if (entry.note)
                        console.log(`    note: ${entry.note}`);
                    console.log(`    changed: ${entry.changedFiles.join(", ")}`);
                }
            }
            if (res.unmappedAreas.length > 0) {
                console.log(`FYI 未关联 Spec 的改动区域（仅供参考）：${res.unmappedAreas.join(", ")}`);
            }
            if (res.globalSpecs.length > 0) {
                console.log(`全局横切 Spec（不参与标脏）：${res.globalSpecs.join(", ")}`);
            }
            return;
        }
        if (sub === "ack") {
            const target = positional[0];
            if (!target)
                throw new Error("Usage: tlx spec ack <spec-path>");
            const acked = ackSpec(repoRoot, target);
            console.log(`Acked ${acked.specRelPath} at ${acked.commit.slice(0, 8)} (.trellis/spec/.ack.json)`);
            return;
        }
        throw new Error(`Unknown spec subcommand "${sub || ""}". Expected: match | check | ack`);
    }
    if (cmd === "diff-tests") {
        const { flags } = parseFlags(rest);
        const baseRef = typeof flags.base === "string" ? flags.base : undefined;
        const res = scanTestDiff(repoRoot, baseRef);
        console.log("Test Assertion Diff Audit:");
        if (res.modifiedExistingTests.length === 0) {
            console.log("  Modified/deleted existing tests: none");
        }
        else {
            console.log("  WARNING — Modified/deleted existing tests:");
            for (const item of res.modifiedExistingTests) {
                console.log(`  - ${item.file} (removed lines: ${item.removedLineCount})`);
                for (const line of item.suspectedAssertionLines) {
                    console.log(`      - ${line}`);
                }
            }
        }
        if (res.addedTestFiles.length > 0) {
            console.log(`  Added new test files: ${res.addedTestFiles.join(", ")}`);
        }
        return;
    }
    if (cmd === "skill") {
        const sub = rest[0];
        if (sub === "sync") {
            const res = syncSkills(repoRoot);
            console.log(`Synced ${res.syncedSkills.length} skill(s) to ${res.targets.join(", ")}: ${res.syncedSkills.join(", ")}`);
            if (res.removedStale.length > 0) {
                console.log(`Removed stale projections: ${res.removedStale.join(", ")}`);
            }
            return;
        }
        throw new Error(`Unknown skill subcommand "${sub || ""}". Expected: sync`);
    }
    throw new Error(`Unknown command "${cmd}". Run \`tlx --help\` for usage.`);
}
try {
    main();
}
catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`tlx error: ${msg}\n`);
    process.exit(1);
}
