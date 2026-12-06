import fs from "node:fs";
import path from "node:path";
import { DIR_RUNTIME, DIR_TRELLIS, readJson, sanitizeSessionId, writeJsonAtomic } from "../core/paths.js";

const SPAWN_WINDOW_MS = 15_000;
const CHILD_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STOP_FINGERPRINTS = 20;

export interface ChildSessionEntry {
  ts: number;
  parentId?: string;
}

interface StopDedupEntry {
  ts: number;
  fingerprints: string[];
  reviewedTestFingerprints?: string[];
}

function agyStateDirReadOnly(repoRoot: string): string {
  return path.join(repoRoot, DIR_TRELLIS, DIR_RUNTIME, "agy");
}

function agyStateDir(repoRoot: string): string {
  const dir = agyStateDirReadOnly(repoRoot);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function normalizeChildEntry(raw: unknown): ChildSessionEntry | null {
  if (typeof raw === "number") return { ts: raw };
  if (raw && typeof raw === "object") {
    const obj = raw as { ts?: unknown; parentId?: unknown };
    if (typeof obj.ts === "number") {
      return typeof obj.parentId === "string" && obj.parentId.trim()
        ? { ts: obj.ts, parentId: obj.parentId.trim() }
        : { ts: obj.ts };
    }
  }
  return null;
}

export function readActiveSpawnParent(repoRoot: string, excludeConvId: string): string | undefined {
  const winPath = path.join(agyStateDirReadOnly(repoRoot), "spawn_window.json");
  const win = readJson<{ parentId?: string; expiresAt?: number }>(winPath);
  if (
    win?.parentId &&
    win.parentId !== excludeConvId &&
    typeof win.expiresAt === "number" &&
    Date.now() <= win.expiresAt
  ) {
    return win.parentId;
  }
  return undefined;
}

export function recordSpawnWindow(repoRoot: string, parentId: string, count: number): void {
  if (!parentId || count <= 0) return;
  const now = Date.now();
  const winPath = path.join(agyStateDir(repoRoot), "spawn_window.json");
  const prev = readJson<{ parentId?: string; expiresAt?: number; remaining?: number }>(winPath);
  const remaining =
    prev?.parentId === parentId &&
    typeof prev.expiresAt === "number" &&
    prev.expiresAt > now &&
    typeof prev.remaining === "number" &&
    prev.remaining > 0
      ? prev.remaining + count
      : count;
  writeJsonAtomic(winPath, {
    parentId,
    expiresAt: now + SPAWN_WINDOW_MS,
    remaining,
  });
}

export function claimSpawnWindow(repoRoot: string, convId: string): boolean {
  if (!convId) return false;
  const now = Date.now();
  const winPath = path.join(agyStateDirReadOnly(repoRoot), "spawn_window.json");
  const win = readJson<{ parentId?: string; expiresAt?: number; remaining?: number }>(winPath);
  if (
    win?.parentId &&
    win.parentId !== convId &&
    typeof win.expiresAt === "number" &&
    now <= win.expiresAt &&
    typeof win.remaining === "number" &&
    win.remaining > 0
  ) {
    writeJsonAtomic(winPath, {
      parentId: win.parentId,
      expiresAt: win.expiresAt,
      remaining: win.remaining - 1,
    });
    recordChildSession(repoRoot, convId, win.parentId);
    return true;
  }
  return false;
}

export function recordChildSession(repoRoot: string, convId: string, parentId?: string): void {
  if (!convId) return;
  const now = Date.now();
  const regPath = path.join(agyStateDir(repoRoot), "child_sessions.json");
  const prev = readJson<{ sessions?: Record<string, unknown> }>(regPath);
  const sessions: Record<string, ChildSessionEntry> = {};
  let existingParent: string | undefined;
  if (prev?.sessions) {
    for (const [k, raw] of Object.entries(prev.sessions)) {
      const entry = normalizeChildEntry(raw);
      if (entry && now - entry.ts < CHILD_TTL_MS) {
        sessions[k] = entry;
        if (k === convId && entry.parentId) {
          existingParent = entry.parentId;
        }
      }
    }
  }
  const effectiveParent =
    (parentId && parentId !== convId ? parentId : undefined) ??
    existingParent ??
    readActiveSpawnParent(repoRoot, convId);
  sessions[convId] = effectiveParent ? { ts: now, parentId: effectiveParent } : { ts: now };
  writeJsonAtomic(regPath, { sessions });
}

export function removeChildSession(repoRoot: string, convId: string): void {
  if (!convId) return;
  const regPath = path.join(agyStateDirReadOnly(repoRoot), "child_sessions.json");
  const prev = readJson<{ sessions?: Record<string, unknown> }>(regPath);
  if (prev?.sessions && convId in prev.sessions) {
    delete prev.sessions[convId];
    writeJsonAtomic(regPath, { sessions: prev.sessions });
  }
}

export function getChildSessionEntry(repoRoot: string, convId: string): ChildSessionEntry | null {
  if (!convId) return null;
  const regPath = path.join(agyStateDirReadOnly(repoRoot), "child_sessions.json");
  const prev = readJson<{ sessions?: Record<string, unknown> }>(regPath);
  const entry = normalizeChildEntry(prev?.sessions?.[convId]);
  if (!entry || Date.now() - entry.ts >= CHILD_TTL_MS) return null;
  return entry;
}

export function isKnownChildSession(repoRoot: string, convId: string): boolean {
  return getChildSessionEntry(repoRoot, convId) !== null;
}

export function getChildParentId(repoRoot: string, convId: string): string | null {
  const entry = getChildSessionEntry(repoRoot, convId);
  if (entry?.parentId && entry.parentId !== convId) return entry.parentId;
  return readActiveSpawnParent(repoRoot, convId) ?? null;
}

export function markSessionTouched(repoRoot: string, convId: string): void {
  const sid = sanitizeSessionId(convId || "default");
  const now = Date.now();
  const touchPath = path.join(agyStateDir(repoRoot), "touched_sessions.json");
  const prev = readJson<{ sessions?: Record<string, number> }>(touchPath);
  if (typeof prev?.sessions?.[sid] === "number" && now - prev.sessions[sid] < 60_000) {
    return;
  }
  const sessions: Record<string, number> = {};
  if (prev?.sessions) {
    for (const [k, ts] of Object.entries(prev.sessions)) {
      if (typeof ts === "number" && now - ts < CHILD_TTL_MS) {
        sessions[k] = ts;
      }
    }
  }
  sessions[sid] = now;
  writeJsonAtomic(touchPath, { sessions });
}

export function isSessionTouched(repoRoot: string, convId: string): boolean {
  const sid = sanitizeSessionId(convId || "default");
  const touchPath = path.join(agyStateDirReadOnly(repoRoot), "touched_sessions.json");
  const prev = readJson<{ sessions?: Record<string, number> }>(touchPath);
  const ts = prev?.sessions?.[sid];
  return typeof ts === "number" && Date.now() - ts < CHILD_TTL_MS;
}

function pruneStopDedupSessions(
  raw: Record<string, StopDedupEntry> | undefined,
  now: number,
): Record<string, StopDedupEntry> {
  const sessions: Record<string, StopDedupEntry> = {};
  if (!raw) return sessions;
  for (const [k, entry] of Object.entries(raw)) {
    if (!entry || typeof entry.ts !== "number" || now - entry.ts >= CHILD_TTL_MS) continue;
    const fps = Array.isArray(entry.fingerprints) ? entry.fingerprints.slice(-MAX_STOP_FINGERPRINTS) : [];
    const reviewed = Array.isArray(entry.reviewedTestFingerprints)
      ? entry.reviewedTestFingerprints.slice(-MAX_STOP_FINGERPRINTS)
      : undefined;
    sessions[k] = reviewed && reviewed.length > 0 ? { ts: entry.ts, fingerprints: fps, reviewedTestFingerprints: reviewed } : { ts: entry.ts, fingerprints: fps };
  }
  return sessions;
}

export function hasSeenStopFingerprint(repoRoot: string, sessionId: string, fingerprint: string): boolean {
  const sid = sanitizeSessionId(sessionId || "default");
  const dedupPath = path.join(agyStateDirReadOnly(repoRoot), "stop_dedup.json");
  const prev = readJson<{ sessions?: Record<string, StopDedupEntry> }>(dedupPath);
  const entry = prev?.sessions?.[sid];
  if (!entry || typeof entry.ts !== "number" || Date.now() - entry.ts >= CHILD_TTL_MS) return false;
  return Array.isArray(entry.fingerprints) && entry.fingerprints.includes(fingerprint);
}

export function recordStopFingerprint(repoRoot: string, sessionId: string, fingerprint: string): void {
  const sid = sanitizeSessionId(sessionId || "default");
  const now = Date.now();
  const dedupPath = path.join(agyStateDir(repoRoot), "stop_dedup.json");
  const prev = readJson<{ sessions?: Record<string, StopDedupEntry> }>(dedupPath);
  const sessions = pruneStopDedupSessions(prev?.sessions, now);
  const existing = sessions[sid]?.fingerprints ?? [];
  const next = existing.includes(fingerprint) ? existing : [...existing, fingerprint].slice(-MAX_STOP_FINGERPRINTS);
  const reviewed = sessions[sid]?.reviewedTestFingerprints;
  sessions[sid] =
    reviewed && reviewed.length > 0
      ? { ts: now, fingerprints: next, reviewedTestFingerprints: reviewed }
      : { ts: now, fingerprints: next };
  writeJsonAtomic(dedupPath, { sessions });
}

export function hasReviewedTestDiffFingerprint(repoRoot: string, sessionId: string, fingerprint: string): boolean {
  const sid = sanitizeSessionId(sessionId || "default");
  const dedupPath = path.join(agyStateDirReadOnly(repoRoot), "stop_dedup.json");
  const prev = readJson<{ sessions?: Record<string, StopDedupEntry> }>(dedupPath);
  const entry = prev?.sessions?.[sid];
  if (!entry || typeof entry.ts !== "number" || Date.now() - entry.ts >= CHILD_TTL_MS) return false;
  return Array.isArray(entry.reviewedTestFingerprints) && entry.reviewedTestFingerprints.includes(fingerprint);
}

export function recordReviewedTestDiffFingerprint(repoRoot: string, sessionId: string, fingerprint: string): void {
  const sid = sanitizeSessionId(sessionId || "default");
  const now = Date.now();
  const dedupPath = path.join(agyStateDir(repoRoot), "stop_dedup.json");
  const prev = readJson<{ sessions?: Record<string, StopDedupEntry> }>(dedupPath);
  const sessions = pruneStopDedupSessions(prev?.sessions, now);
  const existingReviewed = sessions[sid]?.reviewedTestFingerprints ?? [];
  const nextReviewed = existingReviewed.includes(fingerprint)
    ? existingReviewed
    : [...existingReviewed, fingerprint].slice(-MAX_STOP_FINGERPRINTS);
  const existingFps = sessions[sid]?.fingerprints ?? [];
  sessions[sid] = { ts: now, fingerprints: existingFps, reviewedTestFingerprints: nextReviewed };
  writeJsonAtomic(dedupPath, { sessions });
}
