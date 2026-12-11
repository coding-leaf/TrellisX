import { toPosix } from "./paths.js";
const MAX_BRACE_EXPANSIONS = 64;
function escapeRegexChar(ch) {
    return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}
// Expands brace groups like `src/**/*.{ts,tsx}` into concrete glob patterns.
export function expandBraces(pattern) {
    const norm = toPosix(pattern.trim());
    if (!norm)
        return [];
    const queue = [norm];
    const expanded = [];
    while (queue.length > 0 && expanded.length < MAX_BRACE_EXPANSIONS) {
        const cur = queue.shift();
        let depth = 0;
        let openIdx = -1;
        let closeIdx = -1;
        const commas = [];
        for (let i = 0; i < cur.length; i += 1) {
            const ch = cur[i];
            if (ch === "{") {
                if (depth === 0)
                    openIdx = i;
                depth += 1;
            }
            else if (ch === "}") {
                depth -= 1;
                if (depth === 0 && openIdx !== -1) {
                    closeIdx = i;
                    break;
                }
            }
            else if (ch === "," && depth === 1) {
                commas.push(i);
            }
        }
        if (openIdx === -1 || closeIdx === -1 || commas.length === 0) {
            expanded.push(cur);
            continue;
        }
        const prefix = cur.slice(0, openIdx);
        const suffix = cur.slice(closeIdx + 1);
        const parts = [];
        let start = openIdx + 1;
        for (const cIdx of commas) {
            parts.push(cur.slice(start, cIdx));
            start = cIdx + 1;
        }
        parts.push(cur.slice(start, closeIdx));
        for (const part of parts) {
            if (queue.length + expanded.length >= MAX_BRACE_EXPANSIONS)
                break;
            queue.push(`${prefix}${part}${suffix}`);
        }
    }
    return expanded.length > 0 ? expanded : [norm];
}
function compileSingleGlob(rawPattern) {
    let pattern = toPosix(rawPattern.trim());
    if (pattern.endsWith("/")) {
        pattern += "**";
    }
    let out = "^";
    let i = 0;
    while (i < pattern.length) {
        const ch = pattern[i];
        if (ch === "*") {
            if (pattern[i + 1] === "*") {
                if (pattern[i + 2] === "/") {
                    out += "(?:.*/)?";
                    i += 3;
                    continue;
                }
                out += ".*";
                i += 2;
                continue;
            }
            out += "[^/]*";
            i += 1;
            continue;
        }
        if (ch === "?") {
            out += "[^/]";
            i += 1;
            continue;
        }
        if (ch === "[") {
            const closeIdx = pattern.indexOf("]", i + 1);
            if (closeIdx > i + 1) {
                let body = pattern.slice(i + 1, closeIdx);
                if (body.startsWith("!")) {
                    body = "^" + body.slice(1);
                }
                // Validate character class safely before embedding
                try {
                    new RegExp(`[${body}]`);
                    out += `[${body}]`;
                    i = closeIdx + 1;
                    continue;
                }
                catch {
                    // Malformed character class -> treat `[` as literal
                }
            }
        }
        out += escapeRegexChar(ch);
        i += 1;
    }
    out += "$";
    try {
        return new RegExp(out);
    }
    catch {
        return new RegExp(`^${pattern.split("").map(escapeRegexChar).join("")}$`);
    }
}
export function globToRegex(rawPattern) {
    return compileSingleGlob(rawPattern);
}
export function matchesGlob(filePath, pattern) {
    const normFile = toPosix(filePath.trim()).replace(/\/+$/, "");
    if (!normFile || !pattern.trim())
        return false;
    return expandBraces(pattern).some((exp) => compileSingleGlob(exp).test(normFile));
}
export function matchesAnyGlob(filePath, patterns) {
    return patterns.some((pat) => matchesGlob(filePath, pat));
}
function segmentMatches(seg, patSeg) {
    return compileSingleGlob(patSeg).test(seg);
}
function singlePatternIntersectsDir(expandedPat, cleanDir) {
    const normPat = expandedPat.endsWith("/") ? `${expandedPat}**` : expandedPat;
    const patSegs = normPat.split("/").filter(Boolean);
    const dirSegs = cleanDir.split("/").filter(Boolean);
    if (patSegs.length === 0 || dirSegs.length === 0)
        return false;
    const memo = new Map();
    function dp(pi, di) {
        if (di === dirSegs.length) {
            // Consumed entire directory prefix; pattern intersects iff remaining segment(s) can match inside it.
            return pi < patSegs.length;
        }
        if (pi === patSegs.length) {
            return false;
        }
        const key = `${pi}:${di}`;
        const cached = memo.get(key);
        if (cached !== undefined)
            return cached;
        let res = false;
        const pSeg = patSegs[pi];
        if (pSeg === "**") {
            // `**` matches zero segments OR consumes current dir segment and stays on `**`
            res = dp(pi + 1, di) || dp(pi, di + 1);
        }
        else if (segmentMatches(dirSegs[di], pSeg)) {
            res = dp(pi + 1, di + 1);
        }
        memo.set(key, res);
        return res;
    }
    return dp(0, 0);
}
/**
 * Checks whether a glob pattern matches a file OR can match any file inside a directory target.
 */
export function patternIntersectsTarget(pattern, targetPath, isDirHint) {
    const normTarget = toPosix(targetPath.trim());
    if (!normTarget || !pattern.trim())
        return false;
    const isDir = isDirHint || normTarget.endsWith("/");
    const cleanTarget = normTarget.replace(/\/+$/, "");
    if (!cleanTarget)
        return false;
    for (const exp of expandBraces(pattern)) {
        if (isDir) {
            if (singlePatternIntersectsDir(exp, cleanTarget))
                return true;
        }
        else if (compileSingleGlob(exp).test(cleanTarget)) {
            return true;
        }
    }
    return false;
}
// Returns true if an entire directory target is completely excluded by an ignore pattern
// (e.g. target `src/api/internal/` vs ignore `src/api/internal/**`), while NOT falsely
// excluding `src/api/` when ignore is only `**/*.test.ts`.
export function isTargetIgnored(targetPath, isDirHint, ignorePatterns) {
    if (ignorePatterns.length === 0)
        return false;
    const normTarget = toPosix(targetPath.trim());
    const isDir = isDirHint || normTarget.endsWith("/");
    const cleanTarget = normTarget.replace(/\/+$/, "");
    if (!cleanTarget)
        return false;
    if (!isDir) {
        return matchesAnyGlob(cleanTarget, ignorePatterns);
    }
    return ignorePatterns.some((pat) => {
        if (matchesGlob(cleanTarget, pat))
            return true;
        return (matchesGlob(`${cleanTarget}/__probe_file__`, pat) &&
            matchesGlob(`${cleanTarget}/__probe_sub__/__probe_file__`, pat));
    });
}
