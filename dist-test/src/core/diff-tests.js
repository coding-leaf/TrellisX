import { getUnifiedDiff, getWorkingTreeChangedFiles, isGitRepo } from "./git.js";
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
    if (!isGitRepo(repoRoot)) {
        return { modifiedExistingTests: [], addedTestFiles: [] };
    }
    const rawDiff = getUnifiedDiff(repoRoot, baseRef);
    const modifiedMap = new Map();
    const addedSet = new Set();
    let currentFile = null;
    let isNewFile = false;
    for (const line of rawDiff.split(/\r?\n/)) {
        if (line.startsWith("diff --git ")) {
            currentFile = null;
            isNewFile = false;
            const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
            if (m) {
                currentFile = toPosix(m[2]);
            }
            continue;
        }
        if (line.startsWith("--- ")) {
            if (line.trim() === "--- /dev/null") {
                isNewFile = true;
            }
            continue;
        }
        if (line.startsWith("+++ ")) {
            if (line.trim() !== "+++ /dev/null") {
                const bPath = toPosix(line.slice(4).replace(/^b\//, "").trim());
                if (bPath)
                    currentFile = bPath;
            }
            if (currentFile && isNewFile && isTestFilePath(currentFile)) {
                addedSet.add(currentFile);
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
                entry = { file: currentFile, removedLineCount: 0, suspectedAssertionLines: [] };
                modifiedMap.set(currentFile, entry);
            }
            entry.removedLineCount += 1;
            if (ASSERTION_OR_CASE_RE.test(removedContent) && entry.suspectedAssertionLines.length < 15) {
                entry.suspectedAssertionLines.push(removedContent);
            }
        }
    }
    // Also capture untracked new test files
    if (!baseRef) {
        for (const f of getWorkingTreeChangedFiles(repoRoot)) {
            if (isTestFilePath(f) && !modifiedMap.has(f)) {
                // Only mark as added if not already modified in diff
                if (!rawDiff.includes(`a/${f} `)) {
                    addedSet.add(f);
                }
            }
        }
    }
    return {
        modifiedExistingTests: Array.from(modifiedMap.values()).sort((a, b) => a.file.localeCompare(b.file)),
        addedTestFiles: Array.from(addedSet).sort(),
    };
}
