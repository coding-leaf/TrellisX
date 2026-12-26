#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { filterRiskyModifiedTests, scanTestDiff } from "./core/diff-tests.js";
import { parseFlags } from "./core/flags.js";
import { getGitRepoRoot, isGitRepo, resolveGitCommit } from "./core/git.js";
import { initProject } from "./core/init.js";
import { findRepoRoot, REPO_CLI_CMD, repoCliCommand } from "./core/paths.js";
import { resolveBridgedAgentSessionId, resolveBridgedAgySessionId, resolveCliSession, } from "./core/session.js";
import { ackSpecs, checkSpecs, findArchiveSpecTipAreas, matchSpecs } from "./core/spec.js";
import { archiveTask, createTask, listActiveTasks, resolveActiveTask, startTask, useTask, } from "./core/task.js";
import { clearLocalUser, resolveUser, setLocalUser } from "./core/user.js";
import { recordCliReviewedTestDiff, runAgyHook } from "./hooks/agy.js";
import { runCodexHook } from "./hooks/codex.js";
export { parseFlags };
const HELP_TEXT = `TrellisX (tlx) 0.2.0-beta.8 — Self-contained AI coding harness (clone & run via \`${REPO_CLI_CMD}\` or global \`tlx\`)

Usage:
  tlx init [--hooks] [--bin-only] [--minimal] [--force] [--codex-hooks]
      Default: cross-host self-contained kit (AGENTS.md + .trellis/.gitignore + .trellis/bin/ + .trellis/tasks/ + .agents/skills).
      --hooks        Opt-in thin Antigravity hooks (.agents/hooks.json) in addition to the default kit.
      --codex-hooks  Opt-in thin Codex CLI hooks (.codex/hooks.json) in addition to the default kit.
      --bin-only     Force-sync .trellis/bin/ runtime only without touching AGENTS.md, skills, or hooks.
      --minimal      Only write AGENTS.md and .trellis/.gitignore.
      --force        Overwrite managed files (never clobbers AGENTS.md).

  tlx user [<name> | --clear]
      Show, override (.trellis/.runtime/user), or clear the local developer user identity.
      Auto-resolves: --user / TLX_USER -> .trellis/.runtime/user -> git config -> OS user -> default.

  tlx task <create|use|start|current|list|archive> [--user <name>] [--all]
      Per-user task & plan.md workflow (.trellis/tasks/<user>/<date>-<slug>/ + per-user archive index).
      start  Plan size warnings are advisory. Split by independently verifiable outcomes.

  tlx spec [match|check|ack|--help]
      Optional path-bound Spec routing & content-hash staleness checks (run \`tlx spec --help\`)

  tlx diff-tests [--base <ref>] [--strict] [--session <id>]
      Deterministic scan of modified/deleted existing test assertions (resolves merge-base vs working tree)

  tlx hook <pre-invocation|pre-tool-use|stop|codex>
      Optional Antigravity or Codex CLI hook runner (enabled via \`tlx init --hooks\` / \`tlx init --codex-hooks\`)
`;
const SPEC_HELP_TEXT = `TrellisX Spec — Optional path-bound gotchas, external contracts & architectural decisions (.trellis/spec/*.md)

Only write Specs for non-obvious external contracts, path-bound gotchas, or counter-intuitive architectural decisions (include rejected alternatives & re-evaluation triggers) that cannot be inferred from reading source code.
When no Specs exist under .trellis/spec/, \`tlx spec check\` / \`match\` short-circuit in O(1).

Usage:
  tlx spec match [paths...] [--base <ref>] [--session <id>]
      Route relevant Specs via covers: (explicit paths in Plan, or task/git diff when omitted)
  tlx spec check [--base <ref>] [--strict] [--session <id>]
      Check stale Specs via watch: (fallback covers:) content hash / git fallback + unmapped areas.
      With --strict (CI), exits non-zero if any watched Spec is stale, unacked, or modified without re-ack.
  tlx spec ack <spec-path> [spec-path...]
      Record normalized watch: (fallback covers:) hashes in .trellis/spec/.ack.json (works before commit;
      bridged AI sessions cannot ack a stale Spec without editing its body — do not pad filler text on pure refactors, let the user ack in a standalone terminal)

Frontmatter format (.trellis/spec/<domain>.md):
  ---
  covers:                 # wide routing globs for \`tlx spec match\` (include consumers/impls that must read this Spec; omit for global cross-cutting Spec)
    - src/api/**/*.{ts,tsx}
  watch:                  # narrow staleness globs for contract/schema sources only (omit -> defaults to covers; keep pure consumers/impls out of watch; use \`watch: []\` for route-only decisions/ADR)
    - src/api/types.ts
  ignore:                 # optional exclusions
    - "**/*.test.ts"
  ---
`;
function requireRepoRoot() {
    const root = findRepoRoot(process.cwd());
    if (!root) {
        throw new Error("Not inside a TrellisX project (.trellis/ not found). Run `tlx init` first.");
    }
    return root;
}
function resolveDiffTestsRepoRoot() {
    const trellisRoot = findRepoRoot(process.cwd());
    if (trellisRoot) {
        return { repoRoot: trellisRoot, hasTrellis: true };
    }
    const gitRoot = getGitRepoRoot(process.cwd());
    if (gitRoot) {
        return { repoRoot: gitRoot, hasTrellis: false };
    }
    throw new Error("Not inside a git or TrellisX repository.");
}
function readAllStdin() {
    try {
        return fs.readFileSync(0, "utf8");
    }
    catch {
        return "";
    }
}
export function resolveDefaultBaseCommit(repoRoot, explicitBase, sessionId) {
    if (typeof explicitBase === "string" && explicitBase.trim()) {
        const ref = explicitBase.trim();
        if (!isGitRepo(repoRoot)) {
            throw new Error(`Cannot use --base "${ref}" outside a git repository.`);
        }
        const resolved = resolveGitCommit(repoRoot, ref);
        if (!resolved) {
            throw new Error(`Invalid --base ref "${ref}": not a valid git commit.`);
        }
        return { baseCommit: resolved };
    }
    const active = resolveActiveTask(repoRoot, undefined, sessionId);
    const taskBase = active?.record.baseCommit ?? null;
    if (!taskBase || !isGitRepo(repoRoot)) {
        return { baseCommit: null };
    }
    const resolved = resolveGitCommit(repoRoot, taskBase);
    if (!resolved) {
        return {
            baseCommit: null,
            warning: `Task baseCommit ${taskBase.slice(0, 8)} no longer exists (rebased/amended); fell back to HEAD working tree.`,
        };
    }
    return { baseCommit: resolved };
}
function main() {
    const argv = process.argv.slice(2);
    if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
        process.stdout.write(HELP_TEXT);
        return;
    }
    const cmd = argv[0];
    const rest = argv.slice(1);
    if (cmd === "spec" && (!rest[0] || rest[0] === "--help" || rest[0] === "-h" || rest[0] === "help")) {
        process.stdout.write(SPEC_HELP_TEXT);
        return;
    }
    if (cmd === "hook") {
        const mode = (rest[0] || "").trim().toLowerCase();
        const stdin = readAllStdin();
        const out = mode === "codex" ? runCodexHook(stdin) : runAgyHook(mode, stdin);
        process.stdout.write(out + "\n");
        return;
    }
    if (cmd === "init") {
        const { flags } = parseFlags(rest);
        const targetDir = process.cwd();
        const minimal = Boolean(flags.minimal);
        const hooks = Boolean(flags.hooks);
        const codexHooks = Boolean(flags["codex-hooks"]);
        const binOnly = Boolean(flags["bin-only"]);
        const res = initProject(targetDir, {
            force: Boolean(flags.force || flags.f),
            minimal,
            hooks,
            codexHooks,
            binOnly,
        });
        console.log(`Initialized TrellisX in ${path.resolve(targetDir)}`);
        if (res.created.length > 0)
            console.log(`  Created/Updated: ${res.created.join(", ")}`);
        if (res.skipped.length > 0)
            console.log(`  Skipped (exists): ${res.skipped.join(", ")}`);
        for (const w of res.warnings) {
            console.warn(`  Warning: ${w}`);
        }
        if (!minimal && fs.existsSync(path.join(targetDir, ".trellis/bin/cli.js"))) {
            console.log(`  Repo CLI (zero global install): ${REPO_CLI_CMD} <cmd>`);
        }
        if (res.hooksPath && res.created.includes(res.hooksPath)) {
            console.log(`  Note: ${res.hooksPath} changed — run /hooks to re-trust and open a new Agent session so the updated hooks take effect.`);
        }
        if (res.codexHooksPath && res.created.includes(res.codexHooksPath)) {
            console.log(`  Note: ${res.codexHooksPath} changed — in a trusted project, review/trust changes with /hooks and open a new Codex session so the updated hooks take effect.`);
        }
        return;
    }
    if (cmd === "diff-tests") {
        const { flags } = parseFlags(rest);
        const strict = Boolean(flags.strict);
        const { repoRoot, hasTrellis } = resolveDiffTestsRepoRoot();
        const resolvedSession = resolveCliSession(hasTrellis ? repoRoot : undefined, typeof flags.session === "string" ? flags.session : undefined);
        const sessionId = resolvedSession.sessionId;
        let baseCommit = null;
        if (hasTrellis) {
            const resolved = resolveDefaultBaseCommit(repoRoot, flags.base, sessionId);
            if (resolved.warning)
                console.warn(`Warning: ${resolved.warning}`);
            baseCommit = resolved.baseCommit;
        }
        else if (typeof flags.base === "string" && flags.base.trim()) {
            const ref = flags.base.trim();
            const resolved = resolveGitCommit(repoRoot, ref);
            if (!resolved) {
                throw new Error(`Invalid --base ref "${ref}": not a valid git commit.`);
            }
            baseCommit = resolved;
        }
        const res = scanTestDiff(repoRoot, baseCommit);
        const riskyTests = filterRiskyModifiedTests(res);
        const baseLabel = res.baseRef ? ` (base: ${res.baseRef.slice(0, 8)})` : "";
        console.log(`Test Assertion Diff Audit${baseLabel}:`);
        if (res.modifiedExistingTests.length === 0) {
            console.log("  Modified/deleted existing tests: none");
        }
        else {
            console.log("  WARNING — Modified/deleted existing tests:");
            for (const item of res.modifiedExistingTests) {
                const tag = item.deletedEntireFile ? " [DELETED FILE]" : "";
                console.log(`  - ${item.file}${tag} (removed lines: ${item.removedLineCount})`);
                for (const line of item.suspectedAssertionLines) {
                    console.log(`      - ${line}`);
                }
            }
            console.log("  Review: verify each change is an equivalent contract-evolution migration with full assertion coverage.");
        }
        if (res.addedTestFiles.length > 0) {
            console.log(`  Added new test files: ${res.addedTestFiles.join(", ")}`);
        }
        if (hasTrellis && resolvedSession.hasExplicitOrMapped) {
            recordCliReviewedTestDiff(repoRoot, sessionId, riskyTests);
        }
        if (strict && riskyTests.length > 0) {
            console.error(`Strict check failed: ${riskyTests.length} existing test file(s) modified/removed assertions or were deleted. Verify each change is an equivalent contract-evolution migration with full assertion coverage (use --strict for test-freeze gates).`);
            process.exitCode = 1;
        }
        return;
    }
    const repoRoot = requireRepoRoot();
    const cliHint = repoCliCommand(repoRoot);
    if (cmd === "user") {
        const { positional, flags } = parseFlags(rest);
        if (flags.clear) {
            const removed = clearLocalUser(repoRoot);
            const resolved = resolveUser(repoRoot);
            console.log(removed
                ? `Cleared local user override. Active user: ${resolved.user} (source: ${resolved.source})`
                : `No local user override set. Active user: ${resolved.user} (source: ${resolved.source})`);
            return;
        }
        if (positional.length > 0) {
            const rawName = positional[0] === "set" ? positional[1] : positional[0];
            if (!rawName) {
                throw new Error(`Usage: ${cliHint} user [<name> | --clear]`);
            }
            const user = setLocalUser(repoRoot, rawName);
            console.log(`Local user set to: ${user} (.trellis/.runtime/user)`);
            return;
        }
        const explicitUser = typeof flags.user === "string" ? flags.user : undefined;
        const resolved = resolveUser(repoRoot, explicitUser);
        console.log(`${resolved.user} (source: ${resolved.source})`);
        return;
    }
    if (cmd === "task") {
        const sub = rest[0];
        const { positional, flags } = parseFlags(rest.slice(1));
        const sessionId = resolveCliSession(repoRoot, typeof flags.session === "string" ? flags.session : undefined).sessionId;
        const explicitUser = typeof flags.user === "string" ? flags.user : undefined;
        if (sub === "create") {
            const slug = positional[0];
            if (!slug)
                throw new Error(`Usage: ${cliHint} task create <slug> [--title "..."] [--user <name>]`);
            const title = typeof flags.title === "string" ? flags.title : undefined;
            const created = createTask(repoRoot, slug, title, sessionId, explicitUser);
            console.log(`Created task: ${created.relDir} (owner: ${created.record.owner}, status: ${created.record.status})`);
            console.log(`Edit ${created.relDir}/plan.md, present it to the user, then run \`${cliHint} task start ${created.record.slug}\`. Only ${created.relDir}/** may be edited now.`);
            return;
        }
        if (sub === "use") {
            const slug = positional[0];
            if (!slug)
                throw new Error(`Usage: ${cliHint} task use <slug | owner/slug>`);
            const bound = useTask(repoRoot, slug, sessionId, explicitUser);
            const ownerTag = bound.record.owner ? `@${bound.record.owner} ` : "";
            console.log(`Attached session (${sessionId}) to: ${ownerTag}${bound.relDir} [${bound.record.status}]`);
            if (bound.record.status === "planning") {
                console.log(`Next: finish ${bound.relDir}/plan.md, present it to the user, then run \`${cliHint} task start ${bound.record.slug}\`. Only ${bound.relDir}/** may be edited now.`);
            }
            else if (bound.record.status === "building") {
                console.log(`Next: implement per ${bound.relDir}/plan.md (tlx-build) -> read-only tlx-verify (run \`${cliHint} diff-tests\` / \`${cliHint} spec check\`) -> commit & \`${cliHint} task archive ${bound.record.slug}\`.`);
            }
            return;
        }
        if (sub === "start") {
            const started = startTask(repoRoot, positional[0], {
                sessionId,
                bridgedSessionId: resolveBridgedAgySessionId() ?? undefined,
                owner: explicitUser,
                large: Boolean(flags.large),
            });
            if (started.scopeWarning)
                console.warn(started.scopeWarning);
            console.log(`Started task: ${started.relDir} (status: ${started.record.status})`);
            console.log(`Next: implement per ${started.relDir}/plan.md (tlx-build) -> read-only tlx-verify (run \`${cliHint} diff-tests\` / \`${cliHint} spec check\`) -> commit & \`${cliHint} task archive ${started.record.slug}\`.`);
            return;
        }
        if (sub === "current") {
            const cur = resolveActiveTask(repoRoot, undefined, sessionId, explicitUser);
            if (!cur) {
                console.log(`No active task (session: ${sessionId})`);
                return;
            }
            const ownerTag = cur.record.owner ? `[@${cur.record.owner}]  ` : "";
            console.log(`${ownerTag}${cur.relDir}  [${cur.record.status}]  ${cur.record.title}`);
            return;
        }
        if (sub === "list") {
            const showAll = Boolean(flags.all || flags.a);
            if (showAll) {
                const list = listActiveTasks(repoRoot);
                if (list.length === 0) {
                    console.log("No active tasks.");
                    return;
                }
                for (const item of list) {
                    const ownerTag = item.record.owner ? `@${item.record.owner}  ` : "";
                    console.log(`- ${ownerTag}${item.record.slug}  [${item.record.status}]  ${item.relDir}  (${item.record.title})`);
                }
                return;
            }
            const targetUser = resolveUser(repoRoot, explicitUser).user;
            const list = listActiveTasks(repoRoot, {
                owner: targetUser,
                includeUnowned: !explicitUser,
            });
            if (list.length === 0) {
                const allCount = listActiveTasks(repoRoot).length;
                if (allCount > 0) {
                    console.log(`No active tasks for "${targetUser}" (${allCount} task(s) from other users — run \`${cliHint} task list --all\` to view).`);
                }
                else {
                    console.log(`No active tasks for "${targetUser}".`);
                }
                return;
            }
            for (const item of list) {
                const ownerTag = item.record.owner ? `@${item.record.owner}  ` : "";
                console.log(`- ${ownerTag}${item.record.slug}  [${item.record.status}]  ${item.relDir}  (${item.record.title})`);
            }
            return;
        }
        if (sub === "archive") {
            const archived = archiveTask(repoRoot, positional[0], sessionId, explicitUser);
            console.log(`Archived: ${archived.archivedRelDir}`);
            console.log(`Index updated: ${archived.indexRelPath}`);
            for (const warning of archived.warnings) {
                console.log(`Audit: ${warning}`);
            }
            const tipAreas = findArchiveSpecTipAreas(repoRoot, archived.record.baseCommit);
            if (tipAreas.length > 0) {
                const preview = tipAreas.slice(0, 4).join(", ") + (tipAreas.length > 4 ? ", ..." : "");
                console.log(`Tip: Changed areas without a covering Spec: ${preview}. If this slice settled cross-module contracts or non-obvious gotchas, draft a thin .trellis/spec/<domain>.md via tlx-distill after user confirmation.`);
            }
            return;
        }
        throw new Error(`Unknown task subcommand "${sub || ""}". Expected: create | use | start | current | list | archive`);
    }
    if (cmd === "spec") {
        const sub = rest[0];
        const { positional, flags } = parseFlags(rest.slice(1));
        const sessionId = resolveCliSession(repoRoot, typeof flags.session === "string" ? flags.session : undefined).sessionId;
        if (sub === "match") {
            let baseCommit = null;
            if (positional.length === 0 || typeof flags.base === "string") {
                const resolved = resolveDefaultBaseCommit(repoRoot, flags.base, sessionId);
                if (resolved.warning)
                    console.warn(`Warning: ${resolved.warning}`);
                baseCommit = resolved.baseCommit;
            }
            const res = matchSpecs(repoRoot, positional, { baseCommit });
            const baseLabel = res.mode === "git-diff" && res.baseCommit ? `, base: ${res.baseCommit.slice(0, 8)}` : "";
            console.log(`Spec Match (mode: ${res.mode}, targets: ${res.targets.length}${baseLabel})`);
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
            const strict = Boolean(flags.strict);
            const resolved = resolveDefaultBaseCommit(repoRoot, flags.base, sessionId);
            if (resolved.warning)
                console.warn(`Warning: ${resolved.warning}`);
            const res = checkSpecs(repoRoot, { baseCommit: resolved.baseCommit });
            if (res.stale.length === 0 && res.unacked.length === 0) {
                if (res.checkedCount === 0 && res.routeOnlySpecs.length === 0 && res.globalSpecs.length === 0) {
                    console.log("Spec Check: no specs configured.");
                }
                else {
                    console.log(`Spec Check: all ${res.checkedCount} watched spec(s) are up to date.`);
                }
            }
            else {
                if (res.stale.length > 0) {
                    console.log(`Spec Check: ${res.stale.length}/${res.checkedCount} watched spec(s) may be stale:`);
                    for (const entry of res.stale) {
                        const basisLabel = entry.basis === "content-hash"
                            ? "content-hash"
                            : `git:${entry.baseCommit ? entry.baseCommit.slice(0, 8) : "working-tree"}`;
                        console.log(`- ${entry.spec} (${basisLabel})`);
                        if (entry.note)
                            console.log(`    note: ${entry.note}`);
                        console.log(`    changed: ${entry.changedFiles.join(", ")}`);
                    }
                    console.log("Action: update affected Spec(s) minimally only when external contracts or non-obvious gotchas changed (do not mirror source code); for pure refactors/comments/tests, confirm with the user and let the developer acknowledge in a standalone terminal.");
                }
                if (res.unacked.length > 0) {
                    console.log(`Spec Check: ${res.unacked.length}/${res.checkedCount} watched spec(s) missing or outdated in .trellis/spec/.ack.json:`);
                    for (const entry of res.unacked) {
                        console.log(`- ${entry.spec} (${entry.reason})`);
                    }
                    console.log(`Action: run \`${cliHint} spec ack ${res.unacked.map((e) => e.spec).join(" ")}\` and commit .trellis/spec/.ack.json.`);
                }
            }
            if (res.unmappedAreas.length > 0) {
                console.log(`FYI 未关联 Spec 的改动区域（仅供参考）：${res.unmappedAreas.join(", ")}`);
            }
            if (res.routeOnlySpecs.length > 0) {
                console.log(`仅路由 Spec（watch: []，不参与标脏）：${res.routeOnlySpecs.join(", ")}`);
            }
            if (res.globalSpecs.length > 0) {
                console.log(`全局横切 Spec（不参与标脏）：${res.globalSpecs.join(", ")}`);
            }
            if (strict && (res.stale.length > 0 || res.unacked.length > 0)) {
                process.exitCode = 1;
            }
            return;
        }
        if (sub === "ack") {
            if (positional.length === 0)
                throw new Error(`Usage: ${cliHint} spec ack <spec-path> [spec-path...]`);
            const bridgedAgentSession = resolveBridgedAgentSessionId();
            const ackedList = ackSpecs(repoRoot, positional, {
                requireSpecChanged: Boolean(bridgedAgentSession),
            });
            for (const acked of ackedList) {
                console.log(`Acked ${acked.specRelPath} (specHash=${acked.specHash.slice(0, 8)}, files=${acked.fileCount}) -> .trellis/spec/.ack.json`);
            }
            return;
        }
        throw new Error(`Unknown spec subcommand "${sub || ""}". Expected: match | check | ack`);
    }
    throw new Error(`Unknown command "${cmd}". Run \`${cliHint} --help\` for usage.`);
}
function isDirectCliRun() {
    const entry = process.argv[1];
    if (!entry)
        return false;
    try {
        return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
    }
    catch {
        return pathToFileURL(path.resolve(entry)).href === import.meta.url;
    }
}
if (isDirectCliRun()) {
    try {
        main();
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`tlx error: ${msg}\n`);
        process.exit(1);
    }
}
