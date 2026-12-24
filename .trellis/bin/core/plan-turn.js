import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeSessionId, toPosix } from "./paths.js";
import { readSessionState, writeSessionState } from "./session.js";
export const PLAN_PLACEHOLDER_MARKER = "<!-- tlx:template-placeholder -->";
export function normalizeLineEndings(raw) {
    return raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}
export function computeNormalizedTextSha256(raw) {
    return crypto.createHash("sha256").update(normalizeLineEndings(raw), "utf8").digest("hex");
}
export function hasUntouchedPlanPlaceholder(planText) {
    const lines = planText.split(/\r?\n/);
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
        if (!fenceChar && trimmed === PLAN_PLACEHOLDER_MARKER) {
            return true;
        }
    }
    return false;
}
export function computePlanFileDigest(taskAbsDir) {
    const planPath = path.join(taskAbsDir, "plan.md");
    let stat;
    try {
        stat = fs.statSync(planPath);
    }
    catch {
        return null;
    }
    if (!stat.isFile())
        return null;
    let content;
    try {
        content = fs.readFileSync(planPath, "utf8");
    }
    catch {
        return null;
    }
    if (content.trim().length === 0)
        return null;
    if (hasUntouchedPlanPlaceholder(content))
        return null;
    return computeNormalizedTextSha256(content);
}
export function generateTaskInstanceId() {
    return `tsk_${crypto.randomBytes(8).toString("hex")}`;
}
export function getTaskInstanceId(task) {
    const explicit = typeof task.record.instanceId === "string" ? task.record.instanceId.trim() : "";
    if (explicit)
        return explicit;
    return `legacy:${toPosix(task.relDir)}:${task.record.createdAt}`;
}
/**
 * Samples the bound planning task and its valid `plan.md` SHA-256 at the start of a new user turn.
 * Deduplicates by `lastUserInputHash` so subagent wakeups replaying the previous user input or
 * repeated identical prompts do not refresh the snapshot mid-turn.
 */
export function recordHumanTurnPlanSnapshot(repoRoot, sessionId, rawUserInput, activeTask) {
    const trimmedInput = rawUserInput.trim();
    if (!trimmedInput)
        return false;
    const sid = sanitizeSessionId(sessionId);
    if (sid === "default")
        return false;
    const inputHash = computeNormalizedTextSha256(trimmedInput);
    const sess = readSessionState(repoRoot, sid);
    if (sess.lastUserInputHash === inputHash) {
        return false;
    }
    sess.lastUserInputHash = inputHash;
    if (activeTask && activeTask.record.status === "planning") {
        const planSha256 = computePlanFileDigest(activeTask.absDir);
        sess.turnPlanSnapshot = planSha256
            ? {
                taskInstanceId: getTaskInstanceId(activeTask),
                taskRelDir: toPosix(activeTask.relDir),
                planSha256,
            }
            : null;
    }
    else {
        sess.turnPlanSnapshot = null;
    }
    writeSessionState(repoRoot, sess);
    return true;
}
/**
 * Verifies that a bridged Antigravity session saw the exact same planning task instance and
 * unchanged `plan.md` content at the start of the current user turn before allowing `planning -> building`.
 */
export function assertPlanTurnReadyForStart(repoRoot, bridgedSessionId, task) {
    const sid = sanitizeSessionId(bridgedSessionId);
    const sess = readSessionState(repoRoot, sid);
    const snap = sess.turnPlanSnapshot;
    const liveInstanceId = getTaskInstanceId(task);
    const liveRelDir = toPosix(task.relDir);
    const liveSha = computePlanFileDigest(task.absDir);
    if (!snap ||
        !liveSha ||
        snap.taskInstanceId !== liveInstanceId ||
        snap.taskRelDir !== liveRelDir ||
        snap.planSha256 !== liveSha) {
        throw new Error(`Cannot start "${task.record.slug}" in the same turn: ${task.relDir}/plan.md was created, switched, or modified since the last user message (or no reviewed turn snapshot exists for this session). ` +
            `Present the latest ${task.relDir}/plan.md to the user and stop to wait for explicit user confirmation in the next turn.`);
    }
}
