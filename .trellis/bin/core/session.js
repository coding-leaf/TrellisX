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
export function sessionFilePath(repoRoot, sessionId) {
    return path.join(repoRoot, DIR_TRELLIS, DIR_RUNTIME, "sessions", `${sanitizeSessionId(sessionId)}.json`);
}
function normalizeFingerprints(raw) {
    if (!Array.isArray(raw))
        return [];
    return raw.filter((v) => typeof v === "string" && v.length > 0).slice(-MAX_FINGERPRINTS);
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
        writeSessionState(repoRoot, sess);
    }
}
