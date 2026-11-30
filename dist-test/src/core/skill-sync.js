import fs from "node:fs";
import path from "node:path";
import { DIR_TRELLIS, toPosix } from "./paths.js";
const MANAGED_MARKER = ".tlx-managed";
const DEFAULT_TARGETS = [".agents/skills", ".agent/skills"];
function copyDirRecursive(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const srcPath = path.join(src, entry.name);
        const destPath = path.join(dest, entry.name);
        if (entry.isDirectory()) {
            copyDirRecursive(srcPath, destPath);
        }
        else if (entry.isFile()) {
            fs.copyFileSync(srcPath, destPath);
        }
    }
}
export function listEnabledSkills(repoRoot) {
    const skillsRoot = path.join(repoRoot, DIR_TRELLIS, "skills");
    if (!fs.existsSync(skillsRoot))
        return [];
    const enabled = [];
    for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        if (entry.name.startsWith("_") || entry.name.startsWith("."))
            continue;
        const skillMd = path.join(skillsRoot, entry.name, "SKILL.md");
        if (fs.existsSync(skillMd)) {
            enabled.push(entry.name);
        }
    }
    return enabled.sort();
}
export function syncSkills(repoRoot, targets = DEFAULT_TARGETS) {
    const skillsRoot = path.join(repoRoot, DIR_TRELLIS, "skills");
    const enabled = listEnabledSkills(repoRoot);
    const enabledSet = new Set(enabled);
    const removedStale = [];
    for (const relTarget of targets) {
        const targetAbs = path.join(repoRoot, relTarget);
        fs.mkdirSync(targetAbs, { recursive: true });
        // Remove only stale projections that carry `.tlx-managed` (never touch user-installed skills)
        for (const entry of fs.readdirSync(targetAbs, { withFileTypes: true })) {
            if (!entry.isDirectory())
                continue;
            const projDir = path.join(targetAbs, entry.name);
            const marker = path.join(projDir, MANAGED_MARKER);
            if (fs.existsSync(marker) && !enabledSet.has(entry.name)) {
                fs.rmSync(projDir, { recursive: true, force: true });
                removedStale.push(toPosix(path.join(relTarget, entry.name)));
            }
        }
        // Project all enabled skills cleanly
        for (const skillName of enabled) {
            const srcDir = path.join(skillsRoot, skillName);
            const destDir = path.join(targetAbs, skillName);
            if (fs.existsSync(destDir)) {
                fs.rmSync(destDir, { recursive: true, force: true });
            }
            copyDirRecursive(srcDir, destDir);
            fs.writeFileSync(path.join(destDir, MANAGED_MARKER), `managed by trellisx from .trellis/skills/${skillName}\n`, "utf8");
        }
    }
    return {
        syncedSkills: enabled,
        targets,
        removedStale,
    };
}
