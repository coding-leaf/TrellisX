import { toPosix } from "./paths.js";
function escapeRegexChar(ch) {
    return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}
export function globToRegex(rawPattern) {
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
                // Handle **/ or /** or standalone **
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
                out += `[${body}]`;
                i = closeIdx + 1;
                continue;
            }
        }
        out += escapeRegexChar(ch);
        i += 1;
    }
    out += "$";
    return new RegExp(out);
}
export function matchesGlob(filePath, pattern) {
    const normFile = toPosix(filePath.trim()).replace(/\/+$/, "");
    const normPat = toPosix(pattern.trim());
    if (!normFile || !normPat)
        return false;
    return globToRegex(normPat).test(normFile);
}
export function matchesAnyGlob(filePath, patterns) {
    return patterns.some((pat) => matchesGlob(filePath, pat));
}
function staticPrefix(pattern) {
    const norm = toPosix(pattern.trim());
    const wildcardIdx = norm.search(/[*?[]/);
    if (wildcardIdx === -1)
        return norm;
    const before = norm.slice(0, wildcardIdx);
    const slashIdx = before.lastIndexOf("/");
    return slashIdx === -1 ? "" : before.slice(0, slashIdx);
}
/**
 * Checks whether a glob pattern matches a file OR intersects a directory path
 * (useful in Plan phase when running `tlx spec match src/middleware/`).
 */
export function patternIntersectsTarget(pattern, targetPath, isDirHint) {
    const normTarget = toPosix(targetPath.trim());
    if (!normTarget)
        return false;
    const isDir = isDirHint || normTarget.endsWith("/");
    const cleanTarget = normTarget.replace(/\/+$/, "");
    if (matchesGlob(cleanTarget, pattern))
        return true;
    if (!isDir)
        return false;
    // Directory target: match if pattern covers files inside it, OR pattern's static root lives inside it.
    if (matchesGlob(`${cleanTarget}/__probe__`, pattern))
        return true;
    const prefix = staticPrefix(pattern);
    if (prefix && (prefix === cleanTarget || prefix.startsWith(`${cleanTarget}/`))) {
        return true;
    }
    return false;
}
