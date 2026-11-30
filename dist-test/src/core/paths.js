import fs from "node:fs";
import path from "node:path";
export const DIR_TRELLIS = ".trellis";
export const DIR_RUNTIME = ".runtime";
export function toPosix(p) {
    const replaced = p.replace(/\\/g, "/");
    if (replaced === "./" || replaced === ".")
        return "";
    return replaced.startsWith("./") ? replaced.slice(2) : replaced;
}
export function findRepoRoot(startDir = process.cwd()) {
    let cur = path.resolve(startDir);
    while (true) {
        if (fs.existsSync(path.join(cur, DIR_TRELLIS)) && fs.statSync(path.join(cur, DIR_TRELLIS)).isDirectory()) {
            return cur;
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
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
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
    if (rel.startsWith("..") || path.isAbsolute(rel))
        return false;
    return true;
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
