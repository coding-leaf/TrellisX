import fs from "node:fs";
import path from "node:path";
import { filterRiskyModifiedTests, isTestFilePath, scanTestDiff } from "./diff-tests.js";
import { getHeadCommit, isGitRepo, resolveGitCommit } from "./git.js";
import { parseApprovedGovernancePaths } from "./governance.js";
import { DIR_TRELLIS, readJson, repoCliCommand, toPosix, writeJsonAtomic } from "./paths.js";
import { checkSpecs } from "./spec.js";
import { assertPlanTurnReadyForStart, generateTaskInstanceId, hasUntouchedPlanPlaceholder, PLAN_PLACEHOLDER_MARKER, } from "./plan-turn.js";
import { bindSessionToTask, readSessionState, resetSessionsForArchivedTask, resolveSessionId, sessionFilePath, writeSessionState, } from "./session.js";
import { renderPlanTemplate } from "../templates/content.js";
import { resolveUser } from "./user.js";
export { readSessionState, resolveSessionId, sessionFilePath, writeSessionState };
export class AmbiguousTaskError extends Error {
    constructor(message) {
        super(message);
        this.name = "AmbiguousTaskError";
    }
}
export { PLAN_PLACEHOLDER_MARKER };
export const MAX_SLICE_FILES = 12;
export const MAX_SLICE_TREE_ENTRIES = 12;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
export function tasksRootDir(repoRoot) {
    return path.join(repoRoot, DIR_TRELLIS, "tasks");
}
function formatDatePrefix(d = new Date()) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}
export function listActiveTasks(repoRoot, options = {}) {
    const root = tasksRootDir(repoRoot);
    if (!fs.existsSync(root))
        return [];
    const out = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === "archive" || entry.name.startsWith("."))
            continue;
        const entryAbs = path.join(root, entry.name);
        const directRec = readJson(path.join(entryAbs, "task.json"));
        if (directRec && directRec.slug && directRec.status) {
            // Legacy flat layout: `.trellis/tasks/<YYYY-MM-DD>-<slug>/`
            if (directRec.status !== "archived") {
                out.push({
                    relDir: toPosix(path.join(DIR_TRELLIS, "tasks", entry.name)),
                    absDir: entryAbs,
                    record: directRec,
                });
            }
            continue;
        }
        // Per-user layout: `.trellis/tasks/<owner>/<YYYY-MM-DD>-<slug>/`
        for (const child of fs.readdirSync(entryAbs, { withFileTypes: true })) {
            if (!child.isDirectory() || child.name.startsWith("."))
                continue;
            const childAbs = path.join(entryAbs, child.name);
            const rec = readJson(path.join(childAbs, "task.json"));
            if (rec && rec.slug && rec.status && rec.status !== "archived") {
                out.push({
                    relDir: toPosix(path.join(DIR_TRELLIS, "tasks", entry.name, child.name)),
                    absDir: childAbs,
                    record: rec.owner ? rec : { ...rec, owner: entry.name },
                });
            }
        }
    }
    const filtered = options.owner
        ? out.filter((item) => {
            if (item.record.owner === options.owner)
                return true;
            return Boolean(options.includeUnowned && !item.record.owner);
        })
        : out;
    return filtered.sort((a, b) => a.relDir.localeCompare(b.relDir));
}
function matchByOwnerQualified(all, clean) {
    const parts = clean.split("/").filter(Boolean);
    if (parts.length !== 2)
        return null;
    const [ownerPart, taskPart] = parts;
    return (all.find((t) => t.record.owner === ownerPart &&
        (t.record.slug === taskPart || t.record.dirName === taskPart)) ?? null);
}
export function resolveActiveTask(repoRoot, slugOrDir, sessionId, owner) {
    const all = listActiveTasks(repoRoot);
    if (slugOrDir) {
        const clean = toPosix(slugOrDir).replace(/\/+$/, "");
        // 1. Exact relDir match (e.g. `.trellis/tasks/alice/2026-12-11-fix-auth`)
        const exactRel = all.find((t) => t.relDir === clean);
        if (exactRel)
            return exactRel;
        // 2. Owner-qualified match (e.g. `alice/fix-auth` or `alice/2026-12-11-fix-auth`)
        const qualified = matchByOwnerQualified(all, clean);
        if (qualified)
            return qualified;
        // 3. Match by slug or dirName, preferring current/explicit owner (+ legacy unowned)
        const base = path.posix.basename(clean);
        const matchesSlugOrDir = (t) => t.record.slug === clean ||
            t.record.dirName === clean ||
            t.record.slug === base ||
            t.record.dirName === base;
        const preferredOwner = resolveUser(repoRoot, owner).user;
        const ownMatches = all.filter((t) => (t.record.owner === preferredOwner || !t.record.owner) && matchesSlugOrDir(t));
        if (ownMatches.length === 1)
            return ownMatches[0];
        if (ownMatches.length > 1) {
            const exactOwn = ownMatches.find((t) => t.record.owner === preferredOwner);
            if (exactOwn)
                return exactOwn;
        }
        const anyMatches = all.filter(matchesSlugOrDir);
        if (anyMatches.length === 1)
            return anyMatches[0];
        if (anyMatches.length > 1) {
            const labels = anyMatches.map((t) => (t.record.owner ? `${t.record.owner}/${t.record.slug}` : t.relDir));
            throw new AmbiguousTaskError(`Ambiguous task "${slugOrDir}" matches multiple owners: ${labels.join(", ")}. Specify <owner>/<slug>.`);
        }
        return null;
    }
    const sid = resolveSessionId(sessionId);
    const sess = readSessionState(repoRoot, sid);
    if (!sess.taskDir)
        return null;
    const norm = toPosix(sess.taskDir);
    const exact = all.find((t) => t.relDir === norm);
    if (exact)
        return exact;
    const baseMatches = all.filter((t) => t.record.dirName === path.posix.basename(norm));
    return baseMatches.length === 1 ? baseMatches[0] : null;
}
export function createTask(repoRoot, rawSlug, title, sessionId, owner) {
    const slug = rawSlug.trim().toLowerCase();
    if (!SLUG_RE.test(slug)) {
        throw new Error(`Invalid slug "${rawSlug}". Use lowercase letters, digits, '-' or '_' (e.g. "fix-auth-timeout").`);
    }
    const effectiveOwner = resolveUser(repoRoot, owner).user;
    const existing = listActiveTasks(repoRoot, { owner: effectiveOwner, includeUnowned: true }).find((t) => t.record.slug === slug);
    if (existing) {
        const scope = existing.record.owner ? ` for user "${existing.record.owner}"` : " (legacy unowned task)";
        throw new Error(`Active task with slug "${slug}" already exists${scope} at ${existing.relDir}`);
    }
    const dirName = `${formatDatePrefix()}-${slug}`;
    const absDir = path.join(tasksRootDir(repoRoot), effectiveOwner, dirName);
    const relDir = toPosix(path.join(DIR_TRELLIS, "tasks", effectiveOwner, dirName));
    fs.mkdirSync(absDir, { recursive: true });
    const finalTitle = (title && title.trim()) || slug;
    const baseCommit = isGitRepo(repoRoot) ? getHeadCommit(repoRoot) : null;
    const record = {
        slug,
        dirName,
        title: finalTitle,
        owner: effectiveOwner,
        status: "planning",
        createdAt: new Date().toISOString(),
        instanceId: generateTaskInstanceId(),
        baseCommit,
    };
    writeJsonAtomic(path.join(absDir, "task.json"), record);
    fs.writeFileSync(path.join(absDir, "plan.md"), renderPlanTemplate(finalTitle), "utf8");
    bindSessionToTask(repoRoot, sessionId, relDir, slug, record.status);
    return { relDir, absDir, record };
}
/**
 * Binds an existing active task to the current session for Handoff continuation.
 * Deliberately does NOT alter task.json (preserves status & startedAt).
 */
export function useTask(repoRoot, slugOrDir, sessionId, owner) {
    const found = resolveActiveTask(repoRoot, slugOrDir, undefined, owner);
    if (!found) {
        throw new Error(`Active task "${slugOrDir}" not found under .trellis/tasks/. Run \`${repoCliCommand(repoRoot)} task list --all\` to inspect.`);
    }
    bindSessionToTask(repoRoot, sessionId, found.relDir, found.record.slug, found.record.status);
    return found;
}
export function isPlanPlaceholderUntouched(taskAbsDir) {
    const planPath = path.join(taskAbsDir, "plan.md");
    if (!fs.existsSync(planPath))
        return true;
    return hasUntouchedPlanPlaceholder(fs.readFileSync(planPath, "utf8"));
}
const SKIP_SECTION_HEADING_RE = /不动区|风险|决策与(?:理由|取舍)|已确认决策|^决策(?:$|[\s:：—–\-（(]|记录|说明|背景|取舍)|关联\s*Spec|后续切片|留待后续|暂不做|out\s+of\s+scope|deferred|non-goals|^decisions?\b/i;
const SKIP_DEFERRED_LINE_RE = /^\s*(?:[-*+]|\d+\.)\s*(?:\*\*)?(?:留待后续|后续切片|暂不做|本片不做|决策与(?:理由|取舍)|已确认决策|(?:deferred|out\s+of\s+scope|confirmed\s+decisions?|decisions?\s*(?:&|and)\s*rationale)\b)/i;
const PLAN_FILE_PATH_RE = /(?:^|[\s`("['├└│─、，,])([A-Za-z0-9_.\-\/]+\.(?:ts|tsx|js|jsx|mjs|cjs|java|kt|py|go|rs|sql|xml|yml|yaml|json|md|html|css|scss|vue|svelte|sh|ps1|http|example|properties|toml|gradle))\b/g;
const META_PLAN_FILE_RE = /(?:^|\/)(?:plan|delivery)\.md$|(?:^|\/)task\.json$|(?:^|\/)cli\.js$|(?:^|\/)\.trellis\/spec\//i;
const TREE_ENTRY_RE = /[├└]──\s+([^\s#（(]+)/;
const TEST_TREE_DIR_RE = /^(?:.*\/)?(?:tests?|__tests__)\/?$/i;
function countLeadingIndent(line) {
    let cols = 0;
    for (const ch of line) {
        if (ch === " ")
            cols += 1;
        else if (ch === "\t")
            cols += 2;
        else
            break;
    }
    return cols;
}
export function analyzePlanScope(planText) {
    const lines = planText.split(/\r?\n/);
    const rawPaths = new Set();
    let treeEntryCount = 0;
    let fenceChar = null;
    let fenceLen = 0;
    let fenceLang = "";
    let skipHeadingLevel = null;
    let skipItemIndent = null;
    let skipTreePrefixLen = null;
    for (const line of lines) {
        const trimmed = line.trim();
        const fenceMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
        if (fenceMatch) {
            const marker = fenceMatch[1];
            if (!fenceChar) {
                if (skipItemIndent !== null && countLeadingIndent(line) <= skipItemIndent) {
                    skipItemIndent = null;
                }
                fenceChar = marker[0];
                fenceLen = marker.length;
                fenceLang = (fenceMatch[2].trim().split(/\s+/)[0] ?? "").toLowerCase();
                skipTreePrefixLen = null;
                continue;
            }
            if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed === marker) {
                fenceChar = null;
                fenceLen = 0;
                fenceLang = "";
                skipTreePrefixLen = null;
                continue;
            }
        }
        if (!fenceChar) {
            if (/^#\s+/.test(line)) {
                skipHeadingLevel = null;
                skipItemIndent = null;
                skipTreePrefixLen = null;
            }
            const headingMatch = line.match(/^(#{2,4})\s+(.+)$/);
            if (headingMatch) {
                skipItemIndent = null;
                skipTreePrefixLen = null;
                const level = headingMatch[1].length;
                if (skipHeadingLevel !== null && level <= skipHeadingLevel) {
                    skipHeadingLevel = null;
                }
                if (skipHeadingLevel === null && SKIP_SECTION_HEADING_RE.test(headingMatch[2].trim())) {
                    skipHeadingLevel = level;
                }
                continue;
            }
            if (skipHeadingLevel !== null) {
                continue;
            }
            if (trimmed === "") {
                skipTreePrefixLen = null;
                continue;
            }
            const indent = countLeadingIndent(line);
            if (skipItemIndent !== null) {
                if (indent > skipItemIndent) {
                    continue;
                }
                skipItemIndent = null;
            }
            if (SKIP_DEFERRED_LINE_RE.test(line)) {
                skipItemIndent = indent;
                skipTreePrefixLen = null;
                continue;
            }
        }
        else if (skipHeadingLevel !== null || skipItemIndent !== null || fenceLang === "mermaid") {
            skipTreePrefixLen = null;
            continue;
        }
        const treeMatch = TREE_ENTRY_RE.exec(line);
        if (treeMatch) {
            const markerCol = treeMatch.index;
            if (skipTreePrefixLen !== null && markerCol > skipTreePrefixLen) {
                continue;
            }
            skipTreePrefixLen = null;
            const rawEntry = treeMatch[1].replace(/^[`'"(]+|[`'",;：:)]+$/g, "").replace(/^(?:\.\.?\/)+/, "");
            const isTestDir = TEST_TREE_DIR_RE.test(rawEntry);
            if (isTestDir || isTestFilePath(rawEntry)) {
                if (isTestDir) {
                    skipTreePrefixLen = markerCol;
                }
                continue;
            }
            treeEntryCount += 1;
        }
        else {
            skipTreePrefixLen = null;
        }
        for (const m of line.matchAll(PLAN_FILE_PATH_RE)) {
            const candidate = m[1].replace(/^(?:\.\.?\/)+/, "");
            if (!candidate || META_PLAN_FILE_RE.test(candidate) || isTestFilePath(candidate)) {
                continue;
            }
            rawPaths.add(candidate);
        }
    }
    // Deduplicate bare filenames / shorter suffixes when a longer path ending with `/${p}` exists
    const sorted = [...rawPaths].sort((a, b) => b.length - a.length || a.localeCompare(b));
    const filePaths = [];
    for (const candidate of sorted) {
        const suffix = `/${candidate}`;
        if (filePaths.some((existing) => existing.endsWith(suffix))) {
            continue;
        }
        filePaths.push(candidate);
    }
    filePaths.sort();
    const reasons = [];
    if (filePaths.length > MAX_SLICE_FILES) {
        reasons.push(`references ${filePaths.length} distinct core file paths (excluding tests; soft limit: ${MAX_SLICE_FILES})`);
    }
    if (treeEntryCount > MAX_SLICE_TREE_ENTRIES) {
        reasons.push(`contains ${treeEntryCount} directory-tree entries (soft limit: ${MAX_SLICE_TREE_ENTRIES})`);
    }
    return {
        filePaths,
        treeEntryCount,
        exceedsLimit: reasons.length > 0,
        reasons,
    };
}
export function startTask(repoRoot, slugOrDir, options = {}) {
    const found = resolveActiveTask(repoRoot, slugOrDir, options.sessionId, options.owner);
    if (!found) {
        const cli = repoCliCommand(repoRoot);
        throw new Error(slugOrDir
            ? `Task "${slugOrDir}" not found under .trellis/tasks/.`
            : `No active task in this session. Pass a slug or run \`${cli} task create <slug>\` / \`${cli} task use <slug>\` first.`);
    }
    if (isPlanPlaceholderUntouched(found.absDir)) {
        throw new Error(`Cannot start "${found.record.slug}": ${found.relDir}/plan.md still contains the untouched template placeholder (${PLAN_PLACEHOLDER_MARKER}). Fill in plan.md, present it to the user, and remove the placeholder first.`);
    }
    const planPath = path.join(found.absDir, "plan.md");
    const planText = fs.existsSync(planPath) ? fs.readFileSync(planPath, "utf8") : "";
    if (!options.large) {
        const scope = analyzePlanScope(planText);
        if (scope.exceedsLimit) {
            throw new Error(`Slice scope gate blocked "${found.record.slug}": ${found.relDir}/plan.md ${scope.reasons.join(" and ")}. ` +
                `Split into smaller independently verifiable slices (keep this plan to Slice 1), ` +
                `or present the scope to the user to decide whether to split or explicitly approve a large slice.`);
        }
    }
    const wasPlanning = found.record.status === "planning";
    if (wasPlanning && options.bridgedSessionId) {
        assertPlanTurnReadyForStart(repoRoot, options.bridgedSessionId, found);
    }
    if (wasPlanning) {
        found.record.approvedGovernancePaths = parseApprovedGovernancePaths(planText);
        found.record.largeSliceApproved = Boolean(options.large);
    }
    found.record.status = "building";
    if (!found.record.startedAt) {
        found.record.startedAt = new Date().toISOString();
    }
    writeJsonAtomic(path.join(found.absDir, "task.json"), found.record);
    bindSessionToTask(repoRoot, options.sessionId, found.relDir, found.record.slug, found.record.status);
    return found;
}
function unwrapBalancedOuter(s, open, close) {
    if (!s.startsWith(open) || !s.endsWith(close) || s.length <= 2)
        return null;
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        if (s[i] === open)
            depth += 1;
        else if (s[i] === close) {
            depth -= 1;
            if (depth === 0 && i < s.length - 1)
                return null;
            if (depth < 0)
                return null;
        }
    }
    return depth === 0 ? s.slice(1, -1).trim() : null;
}
export function extractPlanHeadingTitle(planPath, slug) {
    if (!fs.existsSync(planPath))
        return null;
    const lines = fs.readFileSync(planPath, "utf8").split(/\r?\n/);
    let fenceChar = null;
    let fenceLen = 0;
    for (const line of lines) {
        const trimmed = line.trim();
        const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
        if (fenceMatch) {
            const marker = fenceMatch[1];
            if (!fenceChar) {
                fenceChar = marker[0];
                fenceLen = marker.length;
                continue;
            }
            if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed === marker) {
                fenceChar = null;
                fenceLen = 0;
                continue;
            }
        }
        if (fenceChar || !trimmed)
            continue;
        const h1Match = trimmed.match(/^#\s+(.+)$/);
        if (!h1Match)
            continue;
        let raw = h1Match[1].trim().replace(/\s+#+\s*$/, "").trim();
        if (/^plan$/i.test(raw))
            return null;
        raw = raw.replace(/^plan\s*[:：—–\-]\s*/i, "").trim();
        if (!raw)
            return null;
        const unquoted = raw.replace(/^`([^`]+)`$/, "$1").trim();
        if (!unquoted || unquoted.toLowerCase() === slug.toLowerCase() || /^plan$/i.test(unquoted)) {
            return null;
        }
        const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const slugPrefixMatch = raw.match(new RegExp(`^(?:\`${escapedSlug}\`|${escapedSlug}(?![a-z0-9_-]))\\s*(.+)$`, "i"));
        if (slugPrefixMatch) {
            const rest = slugPrefixMatch[1].trim();
            const unwrapped = (unwrapBalancedOuter(rest, "(", ")") ??
                unwrapBalancedOuter(rest, "（", "）") ??
                rest.match(/^[—–\-:：]\s*(.+)$/)?.[1] ??
                "").trim();
            if (unwrapped && unwrapped.toLowerCase() !== slug.toLowerCase()) {
                return unwrapped;
            }
        }
        return raw;
    }
    return null;
}
function resolveArchiveDest(archiveRoot, baseDirName) {
    let candidate = baseDirName;
    let suffix = 2;
    while (fs.existsSync(path.join(archiveRoot, candidate))) {
        candidate = `${baseDirName}-${suffix}`;
        suffix += 1;
    }
    return { destName: candidate, destAbs: path.join(archiveRoot, candidate) };
}
function collectArchiveAuditWarnings(repoRoot, record) {
    const warnings = [];
    const cli = repoCliCommand(repoRoot);
    // 1. Spec staleness / unacked audit (works in both git and non-git repos; Fail-Open)
    try {
        const specRes = checkSpecs(repoRoot);
        if (specRes.stale.length > 0) {
            const staleList = specRes.stale.map((entry) => entry.spec).join(", ");
            warnings.push(`🟡 Stale Spec(s) detected: ${staleList}. Verify whether external contracts or gotchas changed (run \`${cli} spec check\` for details).`);
        }
        if (specRes.unacked.length > 0) {
            const unackedList = specRes.unacked.map((entry) => `${entry.spec} (${entry.reason})`).join(", ");
            const ackTargets = specRes.unacked.map((entry) => entry.spec).join(" ");
            warnings.push(`🟡 Unacked Spec(s) detected: ${unackedList}. Run \`${cli} spec ack ${ackTargets}\` before pushing so strict CI checks pass.`);
        }
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`🟡 Spec audit skipped due to unexpected error: ${msg}`);
    }
    // 2. Test assertion modification/deletion audit (Fail-Open; neutral factual notice)
    try {
        if (!isGitRepo(repoRoot)) {
            warnings.push("🟡 Not a git repository; skipped git-based test diff audit.");
        }
        else {
            const rawBase = record.baseCommit ?? null;
            const resolvedBase = rawBase ? resolveGitCommit(repoRoot, rawBase) : null;
            if (!rawBase || !resolvedBase) {
                const reason = rawBase
                    ? `baseCommit ${rawBase.slice(0, 8)} is not resolvable (rebased/amended)`
                    : "task has no recorded baseCommit";
                warnings.push(`🟡 Skipped git-based test diff audit: ${reason}.`);
            }
            else {
                const diffRes = scanTestDiff(repoRoot, resolvedBase);
                const riskyTests = filterRiskyModifiedTests(diffRes);
                if (riskyTests.length > 0) {
                    const fileList = riskyTests
                        .map((item) => (item.deletedEntireFile ? `${item.file} [DELETED]` : item.file))
                        .join(", ");
                    warnings.push(`🟡 Existing test assertions were modified or deleted (${fileList}). Confirm each change is an equivalent contract-evolution migration (run \`${cli} diff-tests --base ${resolvedBase.slice(0, 8)}\` to inspect).`);
                }
            }
        }
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`🟡 Test diff audit skipped due to unexpected error: ${msg}`);
    }
    return warnings;
}
export function archiveTask(repoRoot, slugOrDir, sessionId, owner) {
    const found = resolveActiveTask(repoRoot, slugOrDir, sessionId, owner);
    if (!found) {
        throw new Error(slugOrDir
            ? `Task "${slugOrDir}" not found under .trellis/tasks/.`
            : "No active task in this session. Pass a slug to archive.");
    }
    const warnings = found.record.status === "building" ? collectArchiveAuditWarnings(repoRoot, found.record) : [];
    const archiveOwner = found.record.owner || resolveUser(repoRoot, owner).user;
    const archiveRoot = path.join(tasksRootDir(repoRoot), "archive", archiveOwner);
    fs.mkdirSync(archiveRoot, { recursive: true });
    const { destName, destAbs } = resolveArchiveDest(archiveRoot, found.record.dirName);
    // Move directory FIRST so an EPERM/EBUSY lock on Windows never leaves an active task corrupted as status=archived
    fs.renameSync(found.absDir, destAbs);
    if (!found.record.title || found.record.title === found.record.slug) {
        const extractedTitle = extractPlanHeadingTitle(path.join(destAbs, "plan.md"), found.record.slug);
        if (extractedTitle) {
            found.record.title = extractedTitle;
        }
    }
    found.record.owner = archiveOwner;
    found.record.status = "archived";
    found.record.archivedAt = new Date().toISOString();
    writeJsonAtomic(path.join(destAbs, "task.json"), found.record);
    // Append 1-line per-user index entry (prevents cross-developer merge conflicts)
    const indexAbs = path.join(archiveRoot, "index.md");
    const hasDelivery = fs.existsSync(path.join(destAbs, "delivery.md"));
    const docLink = hasDelivery ? `[delivery.md](${destName}/delivery.md)` : `[plan.md](${destName}/plan.md)`;
    const safeTitle = found.record.title.replace(/[\r\n]+/g, " ").replace(/\\?\|/g, "\\|");
    const dateStr = formatDatePrefix();
    const row = `| ${dateStr} | ${found.record.slug} | ${safeTitle} | ${docLink} |\n`;
    if (!fs.existsSync(indexAbs)) {
        const header = `# Archived Tasks Index (${archiveOwner})\n\n| Date | Slug | Title | Artifact |\n| :--- | :--- | :--- | :--- |\n`;
        fs.writeFileSync(indexAbs, header + row, "utf8");
    }
    else {
        fs.appendFileSync(indexAbs, row, "utf8");
    }
    // Clear any session pointers referencing the archived task
    resetSessionsForArchivedTask(repoRoot, found.relDir);
    return {
        archivedRelDir: toPosix(path.relative(repoRoot, destAbs)),
        indexRelPath: toPosix(path.relative(repoRoot, indexAbs)),
        record: found.record,
        warnings,
    };
}
