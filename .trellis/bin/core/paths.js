import fs from "node:fs";
import path from "node:path";
export const DIR_TRELLIS = ".trellis";
export const DIR_RUNTIME = ".runtime";
export const REPO_CLI_REL_PATH = `${DIR_TRELLIS}/bin/cli.js`;
export const REPO_CLI_CMD = `node ${REPO_CLI_REL_PATH}`;
export function repoCliCommand(repoRoot) {
    return fs.existsSync(path.join(repoRoot, REPO_CLI_REL_PATH)) ? REPO_CLI_CMD : "tlx";
}
export function toPosix(p) {
    const replaced = p.replace(/\\/g, "/");
    if (replaced === "./" || replaced === ".")
        return "";
    return replaced.startsWith("./") ? replaced.slice(2) : replaced;
}
function isRelativeEscape(rel) {
    return rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../") || path.isAbsolute(rel);
}
export function findRepoRoot(startDir = process.cwd()) {
    let cur = path.resolve(startDir);
    try {
        if (fs.existsSync(cur) && fs.statSync(cur).isFile()) {
            cur = path.dirname(cur);
        }
    }
    catch {
        // ignore
    }
    while (true) {
        const trellisDir = path.join(cur, DIR_TRELLIS);
        try {
            if (fs.existsSync(trellisDir) && fs.statSync(trellisDir).isDirectory()) {
                return cur;
            }
        }
        catch {
            // ignore
        }
        const parent = path.dirname(cur);
        if (parent === cur)
            return null;
        cur = parent;
    }
}
export function relPosix(root, target) {
    const absRoot = path.resolve(root);
    const absTarget = path.isAbsolute(target) ? path.resolve(target) : path.resolve(absRoot, target);
    const rel = path.relative(absRoot, absTarget);
    if (isRelativeEscape(rel)) {
        return null;
    }
    return toPosix(rel);
}
export function isPathInside(parent, child) {
    const absParent = path.resolve(parent);
    const absChild = path.resolve(child);
    const rel = path.relative(absParent, absChild);
    if (rel === "")
        return true;
    return !isRelativeEscape(rel);
}
export function equalsRelPath(a, b) {
    const pa = toPosix(a).replace(/\/+$/, "");
    const pb = toPosix(b).replace(/\/+$/, "");
    if (process.platform === "win32") {
        return pa.toLowerCase() === pb.toLowerCase();
    }
    return pa === pb;
}
export function readJson(filePath) {
    try {
        if (!fs.existsSync(filePath))
            return null;
        const raw = fs.readFileSync(filePath, "utf8");
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
export function writeJsonAtomic(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const content = JSON.stringify(data, null, 2) + "\n";
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, content, "utf8");
    try {
        fs.renameSync(tmpPath, filePath);
    }
    catch {
        // Windows fallback when destination is briefly locked
        fs.writeFileSync(filePath, content, "utf8");
        try {
            fs.unlinkSync(tmpPath);
        }
        catch {
            // ignore
        }
    }
}
export function sanitizeSessionId(raw) {
    const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
    return cleaned || "default";
}
