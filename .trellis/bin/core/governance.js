import fs from "node:fs";
import path from "node:path";
import { toPosix } from "./paths.js";
const GOVERNANCE_BULLET_RE = /^\s*(?:[-*+]\s*)?(?:\*\*)?治理(?:文件)?变更(?:\*\*)?\s*[:：]\s*(?:\*\*)?\s*(.+)$/;
const NONE_TOKEN_RE = /^(?:无|none|n\/a|-)$/i;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const MARKDOWN_LINK_RE = /^\[[^\]]*\]\(([^)]+)\)(?:\s*[（(][^）)]*[）)])?$/;
function normalizeRel(raw) {
    const posix = toPosix(raw.trim()).replace(/\/{2,}/g, "/");
    return posix.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
}
function compareKey(rel) {
    return process.platform === "win32" ? rel.toLowerCase() : rel;
}
function isCliManagedStateKey(key) {
    return key === ".trellis/spec/.ack.json" || (key.startsWith(".trellis/tasks/") && key.endsWith("/task.json"));
}
export function isProtectedGovernanceRelPath(relPath) {
    const norm = normalizeRel(relPath).replace(/\/+$/, "");
    if (!norm)
        return false;
    const key = compareKey(norm);
    const agentsExact = compareKey("AGENTS.md");
    if (key === agentsExact || key.endsWith(`/${agentsExact}`))
        return true;
    if (key === ".trellis/spec" || key.startsWith(".trellis/spec/"))
        return true;
    if (key === ".trellis/bin" || key.startsWith(".trellis/bin/"))
        return true;
    if (key === ".agents" || key.startsWith(".agents/"))
        return true;
    if (key === ".agent" || key.startsWith(".agent/"))
        return true;
    if (key === ".codex" || key.startsWith(".codex/"))
        return true;
    if (isCliManagedStateKey(key))
        return true;
    return false;
}
function cleanDeclaredPathToken(rawToken) {
    let token = rawToken.trim();
    if (!token)
        return null;
    // Unwrap markdown link `[label](target)` (with optional trailing note) BEFORE stripping generic trailing notes
    const mdLink = MARKDOWN_LINK_RE.exec(token);
    if (mdLink) {
        token = mdLink[1].trim();
    }
    else {
        token = token.replace(/\s*[（(][^）)]*[）)]\s*$/, "").trim();
    }
    token = token.replace(/^[`"'‘’“”*]+|[`"'‘’“”*]+$/g, "").trim();
    if (!token || NONE_TOKEN_RE.test(token))
        return null;
    if (DRIVE_PREFIX_RE.test(token) || token.startsWith("/") || token.startsWith("\\"))
        return null;
    const hasTrailingSlash = token.endsWith("/") || token.endsWith("\\");
    const norm = normalizeRel(token).replace(/\/+$/, "");
    if (!norm)
        return null;
    const segments = norm.split("/");
    if (segments.some((seg) => seg === ".."))
        return null;
    return hasTrailingSlash ? `${norm}/` : norm;
}
function splitGovernanceParts(raw) {
    const parts = [];
    let buf = "";
    let i = 0;
    while (i < raw.length) {
        const ch = raw[i];
        if (ch === "(" || ch === "（") {
            const closeCh = ch === "(" ? ")" : "）";
            const closeIdx = raw.indexOf(closeCh, i + 1);
            if (closeIdx !== -1) {
                buf += raw.slice(i, closeIdx + 1);
                i = closeIdx + 1;
                continue;
            }
        }
        if (ch === "," || ch === "，" || ch === "、" || ch === ";" || ch === "；") {
            if (buf.trim())
                parts.push(buf);
            buf = "";
            i += 1;
            continue;
        }
        buf += ch;
        i += 1;
    }
    if (buf.trim())
        parts.push(buf);
    return parts;
}
/**
 * Extracts explicitly declared governance paths from `- **治理变更**：...` lines in `plan.md`,
 * ignoring fenced code blocks. Defaults to an empty list when omitted.
 */
export function parseApprovedGovernancePaths(planText) {
    const lines = planText.split(/\r?\n/);
    let fenceChar = null;
    let fenceLen = 0;
    const seen = new Set();
    const results = [];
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
        if (fenceChar)
            continue;
        const match = GOVERNANCE_BULLET_RE.exec(line);
        if (!match)
            continue;
        for (const part of splitGovernanceParts(match[1])) {
            const cleaned = cleanDeclaredPathToken(part);
            if (!cleaned)
                continue;
            const key = compareKey(cleaned);
            if (seen.has(key))
                continue;
            seen.add(key);
            results.push(cleaned);
        }
    }
    return results.sort();
}
export function isGovernancePathApproved(relPath, approvedPaths) {
    const normTarget = normalizeRel(relPath).replace(/\/+$/, "");
    if (!normTarget)
        return false;
    const targetKey = compareKey(normTarget);
    // CLI-managed machine-state files are never unlocked via file-write tool whitelists
    if (isCliManagedStateKey(targetKey))
        return false;
    for (const rawEntry of approvedPaths) {
        if (typeof rawEntry !== "string")
            continue;
        const hasTrailingSlash = rawEntry.trim().endsWith("/") || rawEntry.trim().endsWith("\\");
        const normEntry = normalizeRel(rawEntry).replace(/\/+$/, "");
        if (!normEntry)
            continue;
        const entryKey = compareKey(normEntry);
        if (hasTrailingSlash) {
            if (targetKey.startsWith(`${entryKey}/`))
                return true;
        }
        else if (targetKey === entryKey) {
            return true;
        }
    }
    return false;
}
export function resolveTaskApprovedGovernancePaths(task) {
    if (Array.isArray(task.record.approvedGovernancePaths)) {
        return task.record.approvedGovernancePaths.filter((p) => typeof p === "string" && p.trim().length > 0);
    }
    const planPath = path.join(task.absDir, "plan.md");
    if (!fs.existsSync(planPath))
        return [];
    try {
        return parseApprovedGovernancePaths(fs.readFileSync(planPath, "utf8"));
    }
    catch {
        return [];
    }
}
export function formatGovernanceGateReason(active, blockedPaths) {
    const targetsLabel = blockedPaths.length === 1 ? `"${blockedPaths[0]}"` : blockedPaths.map((p) => `"${p}"`).join(", ");
    return (`[tlx governance gate] Task "${active.record.slug}" is in building phase; editing governance file ${targetsLabel} is blocked ` +
        `because it was not explicitly declared under "- **治理变更**：" in ${active.relDir}/plan.md. ` +
        `Focus on current task scope; report any proposed draft to the user, then update governance files after \`task archive\` upon confirmation (no new task required; for pure refactors, let the user acknowledge in a standalone terminal).`);
}
