import crypto from "node:crypto";
import path from "node:path";
import { computeTestDiffFingerprint, filterRiskyModifiedTests, scanTestDiff } from "../core/diff-tests.js";
import { isGitRepo, resolveGitCommit } from "../core/git.js";
import { isGovernancePathApproved, resolveTaskApprovedGovernancePaths } from "../core/governance.js";
import { DIR_RUNTIME, DIR_TRELLIS, isPathInside, repoCliCommand } from "../core/paths.js";
import { buildStatusSig, clearSessionStatusSig, hasReviewedTestDiffFingerprint, hasSeenStopFingerprint, markUnboundHintShown, readSessionState, recordStatusInjection, recordStopFingerprint, writeSessionState, } from "../core/session.js";
import { checkSpecs } from "../core/spec.js";
import { listActiveTasks, resolveActiveTask } from "../core/task.js";
import { resolveUser } from "../core/user.js";
export function isHooksDisabled() {
    return process.env.TLX_DISABLE_HOOKS === "1" || process.env.TRELLIS_DISABLE_HOOKS === "1";
}
export function parseHookPayload(rawStdin) {
    try {
        const parsed = rawStdin.trim() ? JSON.parse(rawStdin) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return null;
        return parsed;
    }
    catch {
        return null;
    }
}
export function resolveTargetPath(baseCwd, rawTarget) {
    const trimmed = rawTarget.trim();
    return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseCwd, trimmed);
}
export function isAllowedInPlanning(repoRoot, active, absTarget) {
    const runtimeAbs = path.resolve(repoRoot, DIR_TRELLIS, DIR_RUNTIME);
    return isPathInside(active.absDir, absTarget) || isPathInside(runtimeAbs, absTarget);
}
export function isTouchedTarget(repoRoot, absTarget) {
    return isPathInside(repoRoot, absTarget) && !isPathInside(path.resolve(repoRoot, DIR_TRELLIS), absTarget);
}
export function formatPlanningGateReason(repoRoot, active, blockedPaths) {
    const cliCmd = repoCliCommand(repoRoot);
    const targetsLabel = blockedPaths.length === 1 ? `"${blockedPaths[0]}"` : blockedPaths.map((p) => `"${p}"`).join(", ");
    return (`[tlx planning gate] Task "${active.record.slug}" is in planning phase; editing ${targetsLabel} is blocked. ` +
        `Only "${active.relDir}/**" may be edited during planning. Present plan.md to the user and run \`${cliCmd} task start ${active.record.slug}\` after approval.`);
}
export function evaluateStatusInjection(repoRoot, sessionId, allowUnboundHint) {
    const sess = readSessionState(repoRoot, sessionId);
    const active = sess.taskDir ? resolveActiveTask(repoRoot, undefined, sessionId) : null;
    if (!active) {
        const cleared = clearSessionStatusSig(sess);
        if (!allowUnboundHint) {
            if (cleared)
                writeSessionState(repoRoot, sess);
            return null;
        }
        if (!sess.unboundHintShown) {
            markUnboundHintShown(repoRoot, sess);
            const cliCmd = repoCliCommand(repoRoot);
            const lines = [
                `[tlx] Workflow: Q&A -> answer directly; small/clear edit -> edit & verify; cross-module/contract/trade-off -> tlx-plan & \`${cliCmd} task create <slug>\` (align plan.md before \`task start\`).`,
            ];
            const repoTasks = listActiveTasks(repoRoot, { owner: resolveUser(repoRoot).user, includeUnowned: true });
            if (repoTasks.length > 0) {
                const summary = repoTasks.map((t) => `${t.record.slug} (${t.record.status})`).join(", ");
                lines.push(`Active task(s) in repo: ${summary}. Run \`${cliCmd} task use <slug>\` to continue; ignore for unrelated work.`);
            }
            return lines.join("\n");
        }
        if (cleared)
            writeSessionState(repoRoot, sess);
        return null;
    }
    if (active.record.status !== "planning" && active.record.status !== "building")
        return null;
    const sig = buildStatusSig(active.record.slug, active.record.status);
    if (sess.lastInjectedStatusSig === sig)
        return null;
    recordStatusInjection(repoRoot, sess, sig);
    const cliCmd = repoCliCommand(repoRoot);
    return active.record.status === "planning"
        ? `[tlx] task=${active.record.slug} (${active.relDir}) | status=planning\n` +
            `Next: finish plan.md, present to user, then run \`${cliCmd} task start ${active.record.slug}\` after approval. Only ${active.relDir}/** may be edited now.`
        : `[tlx] task=${active.record.slug} (${active.relDir}) | status=building\n` +
            `Next: implement per plan.md (tlx-build) -> read-only tlx-verify (and \`${cliCmd} spec check\` if specs exist) -> commit & \`${cliCmd} task archive ${active.record.slug}\`.`;
}
export function evaluateStopAudit(repoRoot, sessionId) {
    const sess = readSessionState(repoRoot, sessionId);
    const active = sess.taskDir ? resolveActiveTask(repoRoot, undefined, sessionId) : null;
    if (active?.record.status === "planning")
        return null;
    if (active?.record.status !== "building" && !sess.touched)
        return null;
    const taskBase = active?.record.baseCommit;
    const baseCommit = taskBase && isGitRepo(repoRoot) ? resolveGitCommit(repoRoot, taskBase) : null;
    const specRes = checkSpecs(repoRoot, { baseCommit });
    const allRiskyTests = filterRiskyModifiedTests(scanTestDiff(repoRoot, baseCommit));
    const testFp = computeTestDiffFingerprint(allRiskyTests);
    const riskyTests = testFp && hasReviewedTestDiffFingerprint(repoRoot, sessionId, testFp) ? [] : allRiskyTests;
    if (specRes.stale.length === 0 && riskyTests.length === 0)
        return null;
    const approvedGovPaths = active?.record.status === "building" ? resolveTaskApprovedGovernancePaths(active) : null;
    const isSpecLockedInBuilding = (specRelPath) => Boolean(approvedGovPaths && !isGovernancePathApproved(specRelPath, approvedGovPaths));
    const fpPayload = JSON.stringify({
        stale: specRes.stale
            .map((s) => ({
            spec: s.spec,
            changed: [...s.changedFiles].sort(),
            locked: isSpecLockedInBuilding(s.spec),
        }))
            .sort((a, b) => a.spec.localeCompare(b.spec)),
        tests: riskyTests
            .map((t) => ({ file: t.file, del: t.deletedEntireFile, cnt: t.removedLineCount, lines: t.suspectedAssertionLines }))
            .sort((a, b) => a.file.localeCompare(b.file)),
    });
    const fingerprint = crypto.createHash("sha256").update(fpPayload, "utf8").digest("hex").slice(0, 16);
    if (hasSeenStopFingerprint(repoRoot, sessionId, fingerprint))
        return null;
    recordStopFingerprint(repoRoot, sessionId, fingerprint);
    const cliCmd = repoCliCommand(repoRoot);
    const parts = [];
    if (specRes.stale.length > 0) {
        const formatStaleList = (entries) => entries
            .map((s) => `${s.spec} (changed: ${s.changedFiles.slice(0, 5).join(", ")}${s.changedFiles.length > 5 ? ", ..." : ""})`)
            .join("; ");
        const editableStale = specRes.stale.filter((s) => !isSpecLockedInBuilding(s.spec));
        const lockedStale = specRes.stale.filter((s) => isSpecLockedInBuilding(s.spec));
        if (editableStale.length > 0) {
            parts.push(`Stale Spec(s): ${formatStaleList(editableStale)}. Run \`${cliCmd} spec check\` and sync affected Spec(s) if contracts/boundaries changed.`);
        }
        if (lockedStale.length > 0 && active) {
            parts.push(`Stale Spec(s) locked during building (not declared under "- **治理变更**：" in ${active.relDir}/plan.md): ${formatStaleList(lockedStale)}. ` +
                `Do not edit them during building; run \`${cliCmd} spec check\`, report contract impacts and any proposed draft to the user, then update after \`${cliCmd} task archive\` upon confirmation (no new task required; for pure refactors, let the user acknowledge in a standalone terminal).`);
        }
    }
    if (riskyTests.length > 0) {
        const testList = riskyTests.map((t) => `${t.file}${t.deletedEntireFile ? " [DELETED]" : ` (-${t.removedLineCount} lines)`}`).join(", ");
        parts.push(`Existing test assertion diff detected in: ${testList}. Run \`${cliCmd} diff-tests\` to verify each change is an equivalent contract-evolution migration with full assertion coverage.`);
    }
    return `[tlx stop gate] ${parts.join(" ")}`;
}
