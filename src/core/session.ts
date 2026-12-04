import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DIR_RUNTIME, DIR_TRELLIS, readJson, sanitizeSessionId, toPosix, writeJsonAtomic } from "./paths.js";

export interface SessionState {
  sessionId: string;
  taskDir: string | null;
  slug: string | null;
  turnSeq: number;
  freeCycleStartTurn: number;
  planWrittenTurn: number | null;
  lastTurnFingerprint: string | null;
  lastInjectedTurn: number | null;
  lastInjectedStatusSig: string | null;
  unboundHintShown: boolean;
  updatedAt: string;
}

export function resolveSessionId(explicit?: string): string {
  const raw = explicit || process.env.TLX_SESSION_ID || "default";
  return sanitizeSessionId(raw);
}

export function sessionFilePath(repoRoot: string, sessionId: string): string {
  return path.join(repoRoot, DIR_TRELLIS, DIR_RUNTIME, "sessions", `${sanitizeSessionId(sessionId)}.json`);
}

export function readSessionState(repoRoot: string, sessionId: string): SessionState {
  const sid = sanitizeSessionId(sessionId);
  const existing = readJson<SessionState>(sessionFilePath(repoRoot, sid));
  if (existing && typeof existing === "object") {
    return {
      sessionId: sid,
      taskDir: typeof existing.taskDir === "string" ? existing.taskDir : null,
      slug: typeof existing.slug === "string" ? existing.slug : null,
      turnSeq: typeof existing.turnSeq === "number" ? existing.turnSeq : 0,
      freeCycleStartTurn:
        typeof existing.freeCycleStartTurn === "number" && Number.isInteger(existing.freeCycleStartTurn)
          ? existing.freeCycleStartTurn
          : 1,
      planWrittenTurn: typeof existing.planWrittenTurn === "number" ? existing.planWrittenTurn : null,
      lastTurnFingerprint: typeof existing.lastTurnFingerprint === "string" ? existing.lastTurnFingerprint : null,
      lastInjectedTurn: typeof existing.lastInjectedTurn === "number" ? existing.lastInjectedTurn : null,
      lastInjectedStatusSig:
        typeof existing.lastInjectedStatusSig === "string" ? existing.lastInjectedStatusSig : null,
      unboundHintShown: Boolean(existing.unboundHintShown),
      updatedAt: typeof existing.updatedAt === "string" ? existing.updatedAt : new Date().toISOString(),
    };
  }
  return {
    sessionId: sid,
    taskDir: null,
    slug: null,
    turnSeq: 0,
    freeCycleStartTurn: 1,
    planWrittenTurn: null,
    lastTurnFingerprint: null,
    lastInjectedTurn: null,
    lastInjectedStatusSig: null,
    unboundHintShown: false,
    updatedAt: new Date().toISOString(),
  };
}

export function writeSessionState(repoRoot: string, state: SessionState): void {
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(sessionFilePath(repoRoot, state.sessionId), state);
}

export function isEstablishedMainSession(repoRoot: string, convId: string): boolean {
  if (!convId) return false;
  const sf = sessionFilePath(repoRoot, sanitizeSessionId(convId));
  if (!fs.existsSync(sf)) return false;
  const sess = readSessionState(repoRoot, convId);
  return sess.turnSeq > 0 || Boolean(sess.taskDir);
}

export function isColdStartGateEnabled(): boolean {
  const raw = (process.env.TLX_COLD_START_GATE || "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

export function isColdStartBypassInput(input: unknown): boolean {
  if (typeof input !== "string") return false;
  return /^\s*!go(?:\s|$)/i.test(input);
}

export function isColdStartLocked(sess: Pick<SessionState, "turnSeq" | "freeCycleStartTurn">): boolean {
  if (!isColdStartGateEnabled()) return false;
  return sess.turnSeq <= sess.freeCycleStartTurn;
}

export function computeInputFingerprint(input: unknown): string | null {
  const trimmed = typeof input === "string" ? input.trim() : "";
  if (!trimmed) return null;
  const digest = crypto.createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 16);
  return `input:${digest}`;
}

/**
 * Advances turnSeq when a new turn fingerprint arrives and applies leading `!go` bypass.
 * - Missing turn evidence (`fingerprint === null`) initializes turnSeq=1 ("init") once and never
 *   increments on subsequent missing-evidence invocations.
 * - Upgrades in-place without incrementing when a turn transitions from `"init"` or `"input:<hash>"`
 *   to the same turn's `"step:<N>"` anchor (including Turn 1 `input:<hash> -> step:0`).
 * Mutates `sess` in place and returns whether any field changed.
 */
export function advanceSessionTurn(
  sess: SessionState,
  fingerprint: string | null,
  lastUserInput?: unknown,
): boolean {
  let dirty = false;
  if (fingerprint === null) {
    if (sess.turnSeq === 0) {
      sess.turnSeq = 1;
      sess.lastTurnFingerprint = "init";
      dirty = true;
    }
  } else if (fingerprint !== sess.lastTurnFingerprint) {
    const prev = sess.lastTurnFingerprint;
    const sameTurnFromInit =
      sess.turnSeq === 1 && prev === "init" && (fingerprint === "step:0" || fingerprint.startsWith("input:"));
    const sameTurnFirstStep =
      sess.turnSeq === 1 && Boolean(prev?.startsWith("input:")) && fingerprint === "step:0";
    const curInputFp = computeInputFingerprint(lastUserInput);
    const sameTurnInputToStep =
      Boolean(prev?.startsWith("input:")) &&
      fingerprint.startsWith("step:") &&
      curInputFp !== null &&
      curInputFp === prev;

    if (sameTurnFromInit || sameTurnFirstStep || sameTurnInputToStep) {
      sess.lastTurnFingerprint = fingerprint;
    } else {
      sess.turnSeq += 1;
      sess.lastTurnFingerprint = fingerprint;
    }
    dirty = true;
  }

  if (isColdStartBypassInput(lastUserInput) && sess.freeCycleStartTurn >= sess.turnSeq) {
    sess.freeCycleStartTurn = sess.turnSeq - 1;
    dirty = true;
  }
  return dirty;
}

export function clearSessionStatusSig(sess: SessionState): boolean {
  if (sess.lastInjectedStatusSig === null) return false;
  sess.lastInjectedStatusSig = null;
  return true;
}

export function markUnboundHintShown(repoRoot: string, sess: SessionState): void {
  sess.unboundHintShown = true;
  writeSessionState(repoRoot, sess);
}

export function recordStatusInjection(repoRoot: string, sess: SessionState, statusSig: string): void {
  sess.lastInjectedTurn = sess.turnSeq;
  sess.lastInjectedStatusSig = statusSig;
  writeSessionState(repoRoot, sess);
}

export function recordPlanWritten(repoRoot: string, sess: SessionState): void {
  sess.planWrittenTurn = sess.turnSeq;
  writeSessionState(repoRoot, sess);
}

export function bindSessionToTask(
  repoRoot: string,
  sessionId: string | undefined,
  taskRelDir: string,
  slug: string,
  mode: "create" | "use" | "start",
): SessionState {
  const sid = resolveSessionId(sessionId);
  const sess = readSessionState(repoRoot, sid);
  const normRelDir = toPosix(taskRelDir);
  const switchingTask = toPosix(sess.taskDir || "") !== normRelDir;

  sess.taskDir = normRelDir;
  sess.slug = slug;
  if (mode === "create") {
    sess.planWrittenTurn = sess.turnSeq;
  } else if (mode === "use" && switchingTask) {
    sess.planWrittenTurn = null;
  }
  sess.lastInjectedStatusSig = null;
  writeSessionState(repoRoot, sess);
  return sess;
}

export function resetSessionsForArchivedTask(repoRoot: string, archivedTaskRelDir: string): void {
  const sessionsDir = path.join(repoRoot, DIR_TRELLIS, DIR_RUNTIME, "sessions");
  if (!fs.existsSync(sessionsDir)) return;

  const targetRel = toPosix(archivedTaskRelDir);
  for (const f of fs.readdirSync(sessionsDir)) {
    if (!f.endsWith(".json")) continue;
    const fp = path.join(sessionsDir, f);
    const sess = readJson<SessionState>(fp);
    if (sess && sess.taskDir && toPosix(sess.taskDir) === targetRel) {
      const turnSeq = typeof sess.turnSeq === "number" && Number.isInteger(sess.turnSeq) ? sess.turnSeq : 0;
      sess.sessionId = sess.sessionId || f.slice(0, -5);
      sess.taskDir = null;
      sess.slug = null;
      sess.turnSeq = turnSeq;
      sess.freeCycleStartTurn = Math.max(1, turnSeq + 1);
      sess.planWrittenTurn = null;
      sess.lastInjectedStatusSig = null;
      writeSessionState(repoRoot, sess);
    }
  }
}
