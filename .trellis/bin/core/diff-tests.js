import crypto from "node:crypto";
import { getHeadCommit, getMergeBase, getUnifiedDiff, getWorkingTreeChangedFiles, isGitRepo, resolveGitCommit, } from "./git.js";
import { toPosix } from "./paths.js";
const TEST_FILE_PATTERNS = [
    /(^|\/)__tests__\//i,
    /(^|\/)tests?\//i,
    /(^|\/)src\/test\//i,
    /\.(test|spec)\.[a-z0-9]+$/i,
    /(^|\/)test_[^/]+\.py$/i,
    /_test\.(go|py|rs|ts|js)$/i,
    /(Test|Tests|Spec)\.(java|kt|cs|swift|scala)$/,
];
const ASSERTION_OR_CASE_RE = /\b(expect|assert|assert\w+|should|it|test|describe|xit|xtest|fit|ftest|skip|only|t\.Error\w*|t\.Fatal\w*|pytest\.raises|self\.assert\w*|assertEquals|assertTrue|assertFalse|assertThrows|assert_eq!|assert_ne!|assert!)\b|@Test\b|\bdef test_|\bfunc Test/i;
export function isTestFilePath(relPath) {
    const norm = toPosix(relPath);
    if (!norm || norm.startsWith(".trellis/"))
        return false;
    return TEST_FILE_PATTERNS.some((re) => re.test(norm));
}
export function scanTestDiff(repoRoot, baseRef) {
    const rawBase = baseRef || null;
    if (!isGitRepo(repoRoot)) {
        return { baseRef: rawBase, modifiedExistingTests: [], addedTestFiles: [] };
    }
    let effectiveBase = null;
    if (rawBase) {
        const resolved = resolveGitCommit(repoRoot, rawBase);
        if (!resolved) {
            throw new Error(`Invalid git base ref "${rawBase}": not a valid commit in this repository.`);
        }
        const head = getHeadCommit(repoRoot);
        effectiveBase = head ? (getMergeBase(repoRoot, resolved, "HEAD") ?? resolved) : resolved;
    }
    const rawDiff = getUnifiedDiff(repoRoot, effectiveBase ?? undefined);
    const modifiedMap = new Map();
    const addedSet = new Set();
    const seenInDiff = new Set();
    let currentFile = null;
    let isNewFile = false;
    let isDeletedFile = false;
    for (const line of rawDiff.split(/\r?\n/)) {
        if (line.startsWith("diff --git ")) {
            currentFile = null;
            isNewFile = false;
            isDeletedFile = false;
            const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
            if (m) {
                currentFile = toPosix(m[2]);
                seenInDiff.add(toPosix(m[1]));
                seenInDiff.add(toPosix(m[2]));
            }
            continue;
        }
        if (line.startsWith("--- ")) {
            if (line.trim() === "--- /dev/null") {
                isNewFile = true;
            }
            else {
                const aPath = toPosix(line.slice(4).replace(/^a\//, "").trim());
                if (aPath) {
                    currentFile = aPath;
                    seenInDiff.add(aPath);
                }
            }
            continue;
        }
        if (line.startsWith("+++ ")) {
            if (line.trim() === "+++ /dev/null") {
                isDeletedFile = true;
                if (currentFile && isTestFilePath(currentFile)) {
                    let entry = modifiedMap.get(currentFile);
                    if (!entry) {
                        entry = {
                            file: currentFile,
                            deletedEntireFile: true,
                            removedLineCount: 0,
                            suspectedAssertionLines: [],
                        };
                        modifiedMap.set(currentFile, entry);
                    }
                    else {
                        entry.deletedEntireFile = true;
                    }
                }
            }
            else {
                const bPath = toPosix(line.slice(4).replace(/^b\//, "").trim());
                if (bPath) {
                    currentFile = bPath;
                    seenInDiff.add(bPath);
                }
                if (currentFile && isNewFile && isTestFilePath(currentFile)) {
                    addedSet.add(currentFile);
                }
            }
            continue;
        }
        if (!currentFile || isNewFile || !isTestFilePath(currentFile))
            continue;
        if (line.startsWith("-") && !line.startsWith("---")) {
            const removedContent = line.slice(1).trim();
            if (!removedContent)
                continue;
            let entry = modifiedMap.get(currentFile);
            if (!entry) {
                entry = {
                    file: currentFile,
                    deletedEntireFile: isDeletedFile,
                    removedLineCount: 0,
                    suspectedAssertionLines: [],
                };
                modifiedMap.set(currentFile, entry);
            }
            entry.removedLineCount += 1;
            if (ASSERTION_OR_CASE_RE.test(removedContent) && entry.suspectedAssertionLines.length < 15) {
                entry.suspectedAssertionLines.push(removedContent);
            }
        }
    }
    // Capture untracked new test files not yet staged/committed
    for (const f of getWorkingTreeChangedFiles(repoRoot)) {
        if (isTestFilePath(f) && !modifiedMap.has(f) && !seenInDiff.has(f)) {
            addedSet.add(f);
        }
    }
    return {
        baseRef: effectiveBase,
        modifiedExistingTests: Array.from(modifiedMap.values()).sort((a, b) => a.file.localeCompare(b.file)),
        addedTestFiles: Array.from(addedSet).sort(),
    };
}
export function filterRiskyModifiedTests(res) {
    return res.modifiedExistingTests.filter((item) => item.deletedEntireFile || item.suspectedAssertionLines.length > 0);
}
export function computeTestDiffFingerprint(riskyTests) {
    if (riskyTests.length === 0)
        return null;
    const payload = JSON.stringify(riskyTests
        .map((t) => ({
        file: t.file,
        del: t.deletedEntireFile,
        cnt: t.removedLineCount,
        lines: t.suspectedAssertionLines,
    }))
        .sort((a, b) => a.file.localeCompare(b.file)));
    return crypto.createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 16);
}
