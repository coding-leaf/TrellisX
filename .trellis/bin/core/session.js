import fs from "node:fs";
import path from "node:path";
import { isCodexHooksConfigured } from "./codex-hooks.js";
import { DIR_RUNTIME, DIR_TRELLIS, readJson, sanitizeSessionId, toPosix, writeJsonAtomic } from "./paths.js";
const MAX_FINGERPRINTS = 20;
function trimNonEmpty(raw) {
    return typeof raw === "string" ? raw.trim() : "";
}
export function resolveCliSession(repoRoot, explicit) {
    const explicitRaw = trimNonEmpty(explicit);
    if (explicitRaw) {
        return { sessionId: sanitizeSessionId(explicitRaw), hasExplicitOrMapped: true };
    }
    const tlxEnvRaw = trimNonEmpty(process.env.TLX_SESSION_ID);
    if (tlxEnvRaw) {
        return { sessionId: sanitizeSessionId(tlxEnvRaw), hasExplicitOrMapped: true };
    }
    const codexEnvRaw = trimNonEmpty(process.env.CODEX_THREAD_ID);
    if (codexEnvRaw && repoRoot && isCodexHooksConfigured(repoRoot)) {
        return { sessionId: sanitizeSessionId(codexEnvRaw), hasExplicitOrMapped: true };
    }
    return { sessionId: "default", hasExplicitOrMapped: false };
}
export function resolveSessionId(explicit, repoRoot) {
    return resolveCliSession(repoRoot, explicit).sessionId;
}
/**
 * Antigravity-only bridged session identifier for `task start` (`turnPlanSnapshot` gate).
 * Must NOT read `CODEX_THREAD_ID`, because Codex hooks do not record `turnPlanSnapshot`.
 */
export function resolveBridgedAgySessionId() {
    const tlxEnvRaw = trimNonEmpty(process.env.TLX_SESSION_ID);
    if (!tlxEnvRaw)
        return null;
    const sid = sanitizeSessionId(tlxEnvRaw);
    return sid === "default" ? null : sid;
}
/**
 * Cross-host bridged AI agent session identifier (Antigravity `TLX_SESSION_ID` or Codex `CODEX_THREAD_ID`).
 * Intentionally does NOT gate on `isCodexHooksConfigured` and ignores explicit `--session` flags.
 */
export function resolveBridgedAgentSessionId() {
    for (const envVal of [process.env.TLX_SESSION_ID, process.env.CODEX_THREAD_ID]) {
        const raw = trimNonEmpty(envVal);
        if (!raw)
            continue;
        const sid = sanitizeSessionId(raw);
        if (sid !== "default")
            return sid;
    }
    return null;
}
export function sessionFilePath(repoRoot, sessionId) {
    return path.join(repoRoot, DIR_TRELLIS, DIR_RUNTIME, "sessions", `${sanitizeSessionId(sessionId)}.json`);
}
function normalizeFingerprints(raw) {
    if (!Array.isArray(raw))
        return [];
    return raw.filter((v) => typeof v === "string" && v.length > 0).slice(-MAX_FINGERPRINTS);
}
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
function normalizeTurnPlanSnapshot(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const obj = raw;
    if (typeof obj.taskInstanceId === "string" &&
        obj.taskInstanceId.trim().length > 0 &&
        typeof obj.taskRelDir === "string" &&
        obj.taskRelDir.trim().length > 0 &&
        typeof obj.planSha256 === "string" &&
        SHA256_HEX_RE.test(obj.planSha256)) {
        return {
            taskInstanceId: obj.taskInstanceId.trim(),
            taskRelDir: toPosix(obj.taskRelDir.trim()),
            planSha256: obj.planSha256,
        };
    }
    return null;
}
function normalizeSessionState(sid, raw) {
    const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
    return {
        sessionId: sid,
        taskDir: typeof obj?.taskDir === "string" ? obj.taskDir : null,
        slug: typeof obj?.slug === "string" ? obj.slug : null,
        lastInjectedStatusSig: typeof obj?.lastInjectedStatusSig === "string" ? obj.lastInjectedStatusSig : null,
        unboundHintShown: Boolean(obj?.unboundHintShown),
        touched: Boolean(obj?.touched),
        stopFingerprints: normalizeFingerprints(obj?.stopFingerprints),
        reviewedTestFingerprints: normalizeFingerprints(obj?.reviewedTestFingerprints),
        lastUserInputHash: typeof obj?.lastUserInputHash === "string" && SHA256_HEX_RE.test(obj.lastUserInputHash)
            ? obj.lastUserInputHash
            : null,
        turnPlanSnapshot: normalizeTurnPlanSnapshot(obj?.turnPlanSnapshot),
        updatedAt: typeof obj?.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
    };
}
export function readSessionState(repoRoot, sessionId) {
    const sid = sanitizeSessionId(sessionId);
    return normalizeSessionState(sid, readJson(sessionFilePath(repoRoot, sid)));
}
export function writeSessionState(repoRoot, state) {
    state.stopFingerprints = state.stopFingerprints.slice(-MAX_FINGERPRINTS);
    state.reviewedTestFingerprints = state.reviewedTestFingerprints.slice(-MAX_FINGERPRINTS);
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(sessionFilePath(repoRoot, state.sessionId), state);
}
export function buildStatusSig(slug, status) {
    return `${slug}:${status}`;
}
export function clearSessionStatusSig(sess) {
    if (sess.lastInjectedStatusSig === null)
        return false;
    sess.lastInjectedStatusSig = null;
    return true;
}
export function markUnboundHintShown(repoRoot, sess) {
    sess.unboundHintShown = true;
    writeSessionState(repoRoot, sess);
}
export function recordStatusInjection(repoRoot, sess, statusSig) {
    sess.lastInjectedStatusSig = statusSig;
    writeSessionState(repoRoot, sess);
}
export function markSessionTouched(repoRoot, sessionId) {
    const sess = readSessionState(repoRoot, sessionId);
    if (sess.touched)
        return;
    sess.touched = true;
    writeSessionState(repoRoot, sess);
}
function recordFingerprint(repoRoot, sessionId, field, fp) {
    if (!fp)
        return;
    const sess = readSessionState(repoRoot, sessionId);
    if (sess[field].includes(fp))
        return;
    sess[field] = [...sess[field], fp].slice(-MAX_FINGERPRINTS);
    writeSessionState(repoRoot, sess);
}
export function hasSeenStopFingerprint(repoRoot, sessionId, fingerprint) {
    return readSessionState(repoRoot, sessionId).stopFingerprints.includes(fingerprint);
}
export function recordStopFingerprint(repoRoot, sessionId, fingerprint) {
    recordFingerprint(repoRoot, sessionId, "stopFingerprints", fingerprint);
}
export function hasReviewedTestDiffFingerprint(repoRoot, sessionId, fingerprint) {
    return readSessionState(repoRoot, sessionId).reviewedTestFingerprints.includes(fingerprint);
}
export function recordReviewedTestDiffFingerprint(repoRoot, sessionId, fingerprint) {
    recordFingerprint(repoRoot, sessionId, "reviewedTestFingerprints", fingerprint);
}
export function bindSessionToTask(repoRoot, sessionId, taskRelDir, slug, status) {
    const sess = readSessionState(repoRoot, resolveSessionId(sessionId, repoRoot));
    sess.taskDir = toPosix(taskRelDir);
    sess.slug = slug;
    sess.unboundHintShown = true;
    sess.lastInjectedStatusSig = status === "planning" || status === "building" ? buildStatusSig(slug, status) : null;
    writeSessionState(repoRoot, sess);
    return sess;
}
export function resetSessionsForArchivedTask(repoRoot, archivedTaskRelDir) {
    const sessionsDir = path.join(repoRoot, DIR_TRELLIS, DIR_RUNTIME, "sessions");
    if (!fs.existsSync(sessionsDir))
        return;
    const targetRel = toPosix(archivedTaskRelDir);
    for (const f of fs.readdirSync(sessionsDir)) {
        if (!f.endsWith(".json"))
            continue;
        const raw = readJson(path.join(sessionsDir, f));
        if (!raw || typeof raw.taskDir !== "string" || toPosix(raw.taskDir) !== targetRel)
            continue;
        const sid = sanitizeSessionId(typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId : f.slice(0, -5));
        const sess = normalizeSessionState(sid, raw);
        sess.taskDir = null;
        sess.slug = null;
        sess.lastInjectedStatusSig = null;
        sess.touched = false;
        sess.turnPlanSnapshot = null;
        writeSessionState(repoRoot, sess);
    }
}
