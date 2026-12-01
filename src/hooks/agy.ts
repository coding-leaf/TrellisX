import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanTestDiff } from "../core/diff-tests.js";
import { parseFlags } from "../core/flags.js";
import { isGitRepo, resolveGitCommit } from "../core/git.js";
import {
  DIR_RUNTIME,
  DIR_TRELLIS,
  equalsRelPath,
  findRepoRoot,
  isPathInside,
  readJson,
  relPosix,
  sanitizeSessionId,
  writeJsonAtomic,
} from "../core/paths.js";
import { checkSpecs } from "../core/spec.js";
import {
  isPlanPlaceholderUntouched,
  listActiveTasks,
  readSessionState,
  resolveActiveTask,
  sessionFilePath,
  writeSessionState,
} from "../core/task.js";

export interface AgyHookInput {
  conversationId?: string;
  workspacePaths?: string[];
  cwd?: string;
  lastUserInput?: string;
  transcriptPath?: string;
  transcript_path?: string;
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
  toolCall?: {
    name?: string;
    args?: Record<string, unknown>;
  };
}

export interface PreInvocationOutput {
  injectSteps?: Array<{
    systemMessage: {
      systemMessage: string;
    };
  }>;
}

export interface PreToolUseOutput {
  decision: "allow" | "deny";
  reason?: string;
  overwrite?: Record<string, unknown>;
}

export interface StopOutput {
  decision?: "continue";
  reason?: string;
}

const SPAWN_WINDOW_MS = 15_000;
const CHILD_TTL_MS = 24 * 60 * 60 * 1000;
const TAIL_READ_BYTES = 64 * 1024;
const MAX_STOP_FINGERPRINTS = 20;

interface ChildSessionEntry {
  ts: number;
  parentId?: string;
}

function agyStateDirReadOnly(repoRoot: string): string {
  return path.join(repoRoot, DIR_TRELLIS, DIR_RUNTIME, "agy");
}

function agyStateDir(repoRoot: string): string {
  const dir = agyStateDirReadOnly(repoRoot);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function extractTargetFilePath(args: Record<string, unknown>): string {
  for (const key of ["Path", "path", "TargetFile", "target_file", "file_path", "filePath"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function extractCommandLine(args: Record<string, unknown>): { key: string; cmd: string } | null {
  for (const key of ["CommandLine", "command", "cmd"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return { key, cmd: val.trim() };
  }
  return null;
}

/**
 * Resolves the target repository root for a hook event.
 * Priority:
 *  1. For file edit/write/replace tool calls, walk up from `toolCall.args.Path` first (multi-workspace safe)
 *  2. `data.cwd`
 *  3. `process.cwd()`
 *  4. `data.workspacePaths[]`
 */
export function resolveHookRepoRoot(data: AgyHookInput): string | null {
  const candidates: string[] = [];

  const toolCall = data.toolCall;
  if (toolCall && typeof toolCall === "object" && toolCall.args && typeof toolCall.args === "object") {
    const rawTarget = extractTargetFilePath(toolCall.args);
    if (rawTarget) {
      const baseCwd = (typeof data.cwd === "string" && data.cwd.trim()) || process.cwd();
      const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd, rawTarget);
      candidates.push(path.dirname(absTarget));
    }
  }

  if (typeof data.cwd === "string" && data.cwd.trim()) {
    candidates.push(data.cwd.trim());
  }
  candidates.push(process.cwd());

  if (Array.isArray(data.workspacePaths)) {
    for (const p of data.workspacePaths) {
      if (typeof p === "string" && p.trim()) candidates.push(p.trim());
    }
  }

  for (const cand of candidates) {
    const root = findRepoRoot(cand);
    if (root) return root;
  }
  return null;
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

function readActiveSpawnParent(repoRoot: string, excludeConvId: string): string | undefined {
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

function recordChildSession(repoRoot: string, convId: string, parentId?: string): void {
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

function removeChildSession(repoRoot: string, convId: string): void {
  if (!convId) return;
  const regPath = path.join(agyStateDirReadOnly(repoRoot), "child_sessions.json");
  const prev = readJson<{ sessions?: Record<string, unknown> }>(regPath);
  if (prev?.sessions && convId in prev.sessions) {
    delete prev.sessions[convId];
    writeJsonAtomic(regPath, { sessions: prev.sessions });
  }
}

function getChildSessionEntry(repoRoot: string, convId: string): ChildSessionEntry | null {
  if (!convId) return null;
  const regPath = path.join(agyStateDirReadOnly(repoRoot), "child_sessions.json");
  const prev = readJson<{ sessions?: Record<string, unknown> }>(regPath);
  const entry = normalizeChildEntry(prev?.sessions?.[convId]);
  if (!entry || Date.now() - entry.ts >= CHILD_TTL_MS) return null;
  return entry;
}

function isKnownChildSession(repoRoot: string, convId: string): boolean {
  return getChildSessionEntry(repoRoot, convId) !== null;
}

function getChildParentId(repoRoot: string, convId: string): string | null {
  const entry = getChildSessionEntry(repoRoot, convId);
  if (entry?.parentId && entry.parentId !== convId) return entry.parentId;
  return readActiveSpawnParent(repoRoot, convId) ?? null;
}

function markSessionTouched(repoRoot: string, convId: string): void {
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

function isSessionTouched(repoRoot: string, convId: string): boolean {
  const sid = sanitizeSessionId(convId || "default");
  const touchPath = path.join(agyStateDirReadOnly(repoRoot), "touched_sessions.json");
  const prev = readJson<{ sessions?: Record<string, number> }>(touchPath);
  const ts = prev?.sessions?.[sid];
  return typeof ts === "number" && Date.now() - ts < CHILD_TTL_MS;
}

interface StopDedupEntry {
  ts: number;
  fingerprints: string[];
}

function hasSeenStopFingerprint(repoRoot: string, sessionId: string, fingerprint: string): boolean {
  const dedupPath = path.join(agyStateDirReadOnly(repoRoot), "stop_dedup.json");
  const prev = readJson<{ sessions?: Record<string, StopDedupEntry> }>(dedupPath);
  const entry = prev?.sessions?.[sessionId];
  if (!entry || typeof entry.ts !== "number" || Date.now() - entry.ts >= CHILD_TTL_MS) return false;
  return Array.isArray(entry.fingerprints) && entry.fingerprints.includes(fingerprint);
}

function recordStopFingerprint(repoRoot: string, sessionId: string, fingerprint: string): void {
  const now = Date.now();
  const dedupPath = path.join(agyStateDir(repoRoot), "stop_dedup.json");
  const prev = readJson<{ sessions?: Record<string, StopDedupEntry> }>(dedupPath);
  const sessions: Record<string, StopDedupEntry> = {};
  if (prev?.sessions) {
    for (const [k, entry] of Object.entries(prev.sessions)) {
      if (entry && typeof entry.ts === "number" && now - entry.ts < CHILD_TTL_MS && Array.isArray(entry.fingerprints)) {
        sessions[k] = { ts: entry.ts, fingerprints: entry.fingerprints.slice(-MAX_STOP_FINGERPRINTS) };
      }
    }
  }
  const existing = sessions[sessionId]?.fingerprints ?? [];
  const next = existing.includes(fingerprint) ? existing : [...existing, fingerprint].slice(-MAX_STOP_FINGERPRINTS);
  sessions[sessionId] = { ts: now, fingerprints: next };
  writeJsonAtomic(dedupPath, { sessions });
}

function isRepoCodeFileTarget(repoRoot: string, rawTarget: string, baseCwd: string = repoRoot): boolean {
  if (!rawTarget) return false;
  const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd || repoRoot, rawTarget);
  if (!isPathInside(repoRoot, absTarget)) return false;
  const trellisAbs = path.resolve(repoRoot, DIR_TRELLIS);
  return !isPathInside(trellisAbs, absTarget);
}

function isColdStartGateEnabled(): boolean {
  const raw = (process.env.TLX_COLD_START_GATE || "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

function isColdStartBypassInput(input: unknown): boolean {
  if (typeof input !== "string") return false;
  return /^\s*!go(?:\s|$)/i.test(input);
}

function isColdStartLocked(sess: { turnSeq: number; freeCycleStartTurn: number }): boolean {
  if (!isColdStartGateEnabled()) return false;
  return sess.turnSeq <= sess.freeCycleStartTurn;
}

function buildColdStartDenyReason(repoRoot: string, targetDesc: string, isChild = false): string {
  const buildingSlugs = listActiveTasks(repoRoot)
    .filter((t) => t.record.status === "building")
    .map((t) => t.record.slug);
  const resumeHint =
    buildingSlugs.length > 0
      ? ` If resuming an existing task (${buildingSlugs.join(", ")}), run \`tlx task use <slug>\` first to unlock immediately.`
      : "";
  const actor = isChild ? "Child/subagent write to" : "Editing";
  return (
    `[tlx cold-start gate] First turn without an active task is read-only; ${actor} ${targetDesc} is blocked. ` +
    `Do NOT bypass via shell commands/scripts. ` +
    `For ambiguous or multi-module work, ask 2-4 focused questions (with recommendations) or run \`tlx task create <slug>\`; ` +
    `for a clear small fix, state your planned change in 1-3 lines and wait for the user's next turn to unlock (or prefix prompt with \`!go\`).` +
    resumeHint
  );
}

function splitShellSegments(cmd: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
        cur += cmd[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\r" || ch === "\n" || ch === ";") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    if (ch === "|") {
      if (cmd[i + 1] === "|") i += 1;
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    if (ch === "&" && cmd[i + 1] === "&") {
      i += 1;
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function findUnquotedRepoRedirect(seg: string, repoRoot: string, baseCwd: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < seg.length) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ">") {
      let j = i + 1;
      if (seg[j] === ">") j += 1;
      if (seg[j] === "&") continue; // fd duplication like 2>&1, 1>&2
      while (j < seg.length && /\s/.test(seg[j])) j += 1;
      if (j >= seg.length) continue;

      let target = "";
      if (seg[j] === "'" || seg[j] === '"') {
        const q = seg[j];
        j += 1;
        while (j < seg.length && seg[j] !== q) {
          target += seg[j];
          j += 1;
        }
      } else {
        while (j < seg.length && !/[\s;&|<>]/.test(seg[j])) {
          target += seg[j];
          j += 1;
        }
      }
      const norm = target.trim();
      if (!norm) continue;
      if (/^(?:\/dev\/null|nul|\$null)$/i.test(norm)) continue;
      if (isRepoCodeFileTarget(repoRoot, norm, baseCwd)) return true;
    }
  }
  return false;
}

function detectObviousShellFileWrite(cmd: string, repoRoot: string, baseCwd: string = repoRoot): string | null {
  for (const rawSeg of splitShellSegments(cmd)) {
    if (findUnquotedRepoRedirect(rawSeg, repoRoot, baseCwd)) {
      return "output redirect";
    }
    // Strip leading POSIX env assignments like `FOO=bar cmd ...`
    const seg = rawSeg.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, "").trim();
    if (!seg) continue;

    if (/^sed\b.*(?:\s-[a-zA-Z]*i[a-zA-Z]*(?:\s|$|=|['".])|\s--in-place\b)/i.test(seg)) {
      return "sed -i";
    }
    if (/^perl\b.*\s-[a-zA-Z]*i[a-zA-Z]*(?:\s|$|=|['".])/i.test(seg)) {
      return "perl -i";
    }
    if (/^patch\b/i.test(seg)) {
      return "patch";
    }
    const gitMut = seg.match(/^git\s+(apply|merge|cherry-pick|revert)\b/i);
    if (gitMut) {
      return `git ${gitMut[1].toLowerCase()}`;
    }
    const psWrite = seg.match(/^(set-content|add-content|out-file)\b/i);
    if (psWrite) {
      const tokens = tokenizeShellArgs(seg).slice(1);
      let pathArg: string | undefined;
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (/^-(?:path|literalpath|filepath)$/i.test(tok) && tokens[i + 1]) {
          pathArg = tokens[i + 1];
          break;
        }
      }
      if (!pathArg) {
        pathArg = tokens.find((t) => !t.startsWith("-"));
      }
      if (!pathArg || (!/^(?:\/dev\/null|nul|\$null)$/i.test(pathArg) && isRepoCodeFileTarget(repoRoot, pathArg, baseCwd))) {
        return psWrite[1];
      }
    }
    if (/^tee\b/i.test(seg)) {
      const targets = tokenizeShellArgs(seg).slice(1).filter((t) => !t.startsWith("-"));
      if (targets.some((t) => !/^(?:\/dev\/null|nul|\$null)$/i.test(t) && isRepoCodeFileTarget(repoRoot, t, baseCwd))) {
        return "tee";
      }
    }
    if (
      /^(?:node|python|python3|py)\b/i.test(seg) &&
      /\s(?:-[ec]|--eval)\b/i.test(seg) &&
      /(?:\bwriteFile(?:Sync)?\b|\bappendFile(?:Sync)?\b|\bcreateWriteStream\b|\bwrite_text\b|\bwrite_bytes\b|\bopen\s*\([^)]*['"][wa])/i.test(
        seg,
      )
    ) {
      return "inline script file write";
    }
  }
  return null;
}

function isGitMutationCommand(cmd: string): boolean {
  for (const rawSeg of splitShellSegments(cmd)) {
    const seg = rawSeg.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, "").trim();
    if (/^git\s+(?:merge|cherry-pick|apply)\b/i.test(seg)) {
      return true;
    }
  }
  return false;
}

function recordSpawnWindow(repoRoot: string, parentId: string, count: number): void {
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

function claimSpawnWindow(repoRoot: string, convId: string): boolean {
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

function resolveTranscriptPath(data: AgyHookInput): string | null {
  const explicit = (data.transcriptPath || data.transcript_path || "").trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const convId = (data.conversationId || "").trim();
  if (!convId) return null;
  const brainRoot =
    (process.env.TRELLIS_AGY_BRAIN_DIR || "").trim() || path.join(os.homedir(), ".gemini", "antigravity", "brain");
  const inferred = path.join(brainRoot, convId, ".system_generated", "logs", "transcript.jsonl");
  return fs.existsSync(inferred) ? inferred : null;
}

function inspectTranscriptFirstLine(data: AgyHookInput): "user" | "child" | "unknown" {
  const tp = resolveTranscriptPath(data);
  if (!tp) return "unknown";
  try {
    const fd = fs.openSync(tp, "r");
    let chunk = "";
    let bytes = 0;
    try {
      const buf = Buffer.alloc(4096);
      bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      chunk = buf.subarray(0, bytes).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const newlineIdx = chunk.indexOf("\n");
    const firstLine = (newlineIdx >= 0 ? chunk.slice(0, newlineIdx) : chunk).trim();
    if (!firstLine) return "unknown";

    if (newlineIdx >= 0 || bytes < 4096) {
      try {
        const parsed = JSON.parse(firstLine) as { source?: string; type?: string; content?: string };
        if (parsed.type === "USER_INPUT" || (typeof parsed.source === "string" && parsed.source.startsWith("USER"))) {
          return "user";
        }
        if (
          parsed.source === "SYSTEM" &&
          parsed.type === "SYSTEM_MESSAGE" &&
          typeof parsed.content === "string" &&
          parsed.content.includes("[Message]")
        ) {
          return "child";
        }
        return "unknown";
      } catch {
        // fall through to header inspection on truncated/partial line
      }
    }

    // Line 1 exceeded 4KB (e.g. long user prompt or Swarm worker brief): classify O(1) from JSON header fields
    if (/"type"\s*:\s*"USER_INPUT"/.test(firstLine) || /"source"\s*:\s*"USER/.test(firstLine)) {
      return "user";
    }
    if (
      /"source"\s*:\s*"SYSTEM"/.test(firstLine) &&
      /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(firstLine) &&
      firstLine.includes("[Message]")
    ) {
      return "child";
    }
  } catch {
    // ignore
  }
  return "unknown";
}

function scanUserStepFromText(text: string): number | null {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes("USER")) continue;
    try {
      const item = JSON.parse(line) as { type?: string; source?: string; step_index?: unknown };
      const isUserStep =
        item.type === "USER_INPUT" || (typeof item.source === "string" && item.source.startsWith("USER"));
      if (isUserStep && typeof item.step_index === "number" && Number.isInteger(item.step_index)) {
        return item.step_index;
      }
    } catch {
      // ignore truncated/malformed line
    }
  }
  return null;
}

/**
 * Reads the latest USER_INPUT step_index from the tail of transcript.jsonl in O(1) IO
 * for long sessions, falling back to full scan only if no USER_INPUT appeared in the tail chunk.
 */
function getLatestUserInputStep(transcriptPath: string): number | null {
  try {
    const stat = fs.statSync(transcriptPath);
    if (stat.size <= TAIL_READ_BYTES) {
      return scanUserStepFromText(fs.readFileSync(transcriptPath, "utf8"));
    }

    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.alloc(TAIL_READ_BYTES);
      const startPos = stat.size - TAIL_READ_BYTES;
      const bytes = fs.readSync(fd, buf, 0, TAIL_READ_BYTES, startPos);
      const tailText = buf.subarray(0, bytes).toString("utf8");
      const firstNewline = tailText.indexOf("\n");
      const aligned = firstNewline >= 0 ? tailText.slice(firstNewline + 1) : tailText;
      const fromTail = scanUserStepFromText(aligned);
      if (fromTail !== null) return fromTail;
    } finally {
      fs.closeSync(fd);
    }

    return scanUserStepFromText(fs.readFileSync(transcriptPath, "utf8"));
  } catch {
    return null;
  }
}

function computeTurnFingerprint(data: AgyHookInput, fallbackNextSeq: number): string {
  const tp = resolveTranscriptPath(data);
  if (tp) {
    const stepIdx = getLatestUserInputStep(tp);
    if (stepIdx !== null) {
      return `step:${stepIdx}`;
    }
  }
  const lastInput = typeof data.lastUserInput === "string" ? data.lastUserInput.trim() : "";
  if (lastInput) {
    const digest = crypto.createHash("sha256").update(lastInput, "utf8").digest("hex").slice(0, 16);
    return `input:${digest}`;
  }
  return `seq:${fallbackNextSeq}`;
}

function hasSwarmWorkerPromptMarker(data: AgyHookInput): boolean {
  const lastInput = typeof data.lastUserInput === "string" ? data.lastUserInput : "";
  if (!lastInput) return false;
  return (
    lastInput.includes("SWARM_DIR=") ||
    lastInput.includes("Load the swarm_monitor skill") ||
    lastInput.includes("Load the swarm_narrator skill")
  );
}

function isEstablishedMainSession(repoRoot: string, convId: string): boolean {
  if (!convId) return false;
  const sf = sessionFilePath(repoRoot, sanitizeSessionId(convId));
  if (!fs.existsSync(sf)) return false;
  const sess = readSessionState(repoRoot, convId);
  return sess.turnSeq > 0 || Boolean(sess.taskDir);
}

function isChildOrWorkerSession(repoRoot: string, data: AgyHookInput): boolean {
  const convId = (data.conversationId || "").trim();

  // 1. Positive transcript evidence: USER_INPUT root is definitely a main session (self-heal stale child entry)
  const firstKind = inspectTranscriptFirstLine(data);
  if (firstKind === "user") {
    removeChildSession(repoRoot, convId);
    return false;
  }
  if (firstKind === "child" || hasSwarmWorkerPromptMarker(data)) {
    if (convId) recordChildSession(repoRoot, convId);
    return true;
  }

  // 2. Known child registry
  if (isKnownChildSession(repoRoot, convId)) return true;

  // 3. Never let an already-established main session claim another session's spawn window
  if (isEstablishedMainSession(repoRoot, convId)) return false;

  // 4. Short spawn window for newly launched inherit-workspace subagents/workers
  if (claimSpawnWindow(repoRoot, convId)) return true;
  return false;
}

export function rewriteSessionCommand(cmd: string, sessionId: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return `$env:TLX_SESSION_ID='${sessionId}'; ${cmd}`;
  }
  return `export TLX_SESSION_ID='${sessionId}'; ${cmd}`;
}

export function handlePreInvocation(repoRoot: string, data: AgyHookInput): PreInvocationOutput {
  if (isChildOrWorkerSession(repoRoot, data)) {
    return {};
  }

  const sessionId = sanitizeSessionId(data.conversationId || "default");
  const sess = readSessionState(repoRoot, sessionId);

  const fingerprint = computeTurnFingerprint(data, sess.turnSeq + 1);
  let dirty = false;
  if (fingerprint !== sess.lastTurnFingerprint) {
    sess.turnSeq += 1;
    sess.lastTurnFingerprint = fingerprint;
    dirty = true;
  }
  if (isColdStartBypassInput(data.lastUserInput) && sess.freeCycleStartTurn >= sess.turnSeq) {
    sess.freeCycleStartTurn = sess.turnSeq - 1;
    dirty = true;
  }

  const active = resolveActiveTask(repoRoot, undefined, sessionId);
  if (!active) {
    if (sess.lastInjectedStatusSig !== null) {
      sess.lastInjectedStatusSig = null;
      dirty = true;
    }

    // 1A: If unbound session opens in a repo with active task(s), emit a 1-line hint ONCE per session (no lock)
    const repoTasks = listActiveTasks(repoRoot);
    if (repoTasks.length > 0 && !sess.unboundHintShown) {
      sess.unboundHintShown = true;
      writeSessionState(repoRoot, sess);
      const summary = repoTasks.map((t) => `${t.record.slug} (${t.record.status})`).join(", ");
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: `[tlx] Active task(s) in repo: ${summary}. Run \`tlx task use <slug>\` to continue; ignore for unrelated work.`,
            },
          },
        ],
      };
    }

    if (dirty) writeSessionState(repoRoot, sess);
    return {};
  }

  if (active.record.status !== "planning" && active.record.status !== "building") {
    if (dirty) writeSessionState(repoRoot, sess);
    return {};
  }

  const statusSig = `${active.record.slug}:${active.record.status}`;
  if (sess.lastInjectedTurn === sess.turnSeq && sess.lastInjectedStatusSig === statusSig) {
    if (dirty) writeSessionState(repoRoot, sess);
    return {};
  }

  sess.lastInjectedTurn = sess.turnSeq;
  sess.lastInjectedStatusSig = statusSig;
  writeSessionState(repoRoot, sess);

  const statusLine =
    active.record.status === "planning"
      ? `[tlx] task=${active.record.slug} (${active.relDir}) | status=planning\n` +
        `Next: finish plan.md, present to user, wait for approval in next turn, then run \`tlx task start ${active.record.slug}\`. Only ${active.relDir}/** may be edited now.`
      : `[tlx] task=${active.record.slug} (${active.relDir}) | status=building\n` +
        `Next: implement per plan.md -> read-only tlx-verify (delivery.md) -> commit & \`tlx task archive ${active.record.slug}\`.`;

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: statusLine,
        },
      },
    ],
  };
}

function tokenizeShellArgs(segment: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

function parseTlxTaskStartSlug(cmd: string): { isStart: boolean; slug?: string } {
  const m = cmd.match(/\btlx\s+task\s+start\b(.*)$/s);
  if (!m) return { isStart: false };
  const tail = m[1].split(/&&|\|\||[;|\r\n]/)[0].trim();
  if (!tail) return { isStart: true };
  const { positional } = parseFlags(tokenizeShellArgs(tail));
  return positional[0] ? { isStart: true, slug: positional[0] } : { isStart: true };
}

export function handlePreToolUse(repoRoot: string, data: AgyHookInput): PreToolUseOutput {
  const toolCall = data.toolCall;
  if (!toolCall || typeof toolCall !== "object") {
    return { decision: "allow" };
  }

  const toolName = String(toolCall.name || "").trim().toLowerCase();
  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
  const convId = (data.conversationId || "").trim();
  const baseCwd = (typeof data.cwd === "string" && data.cwd.trim()) || repoRoot;
  const isFileWriteTool =
    toolName.includes("write") || toolName.includes("edit") || toolName.includes("replace");
  const isCommandTool = toolName.includes("command") || toolName.includes("bash");

  if (isChildOrWorkerSession(repoRoot, data)) {
    const parentId = getChildParentId(repoRoot, convId);
    const parentSid = parentId ? sanitizeSessionId(parentId) : null;
    const parentActive = parentSid ? resolveActiveTask(repoRoot, undefined, parentSid) : null;
    const parentColdStartLocked =
      parentSid !== null && !parentActive && isColdStartLocked(readSessionState(repoRoot, parentSid));

    if (isFileWriteTool) {
      const rawTarget = extractTargetFilePath(args);
      if (parentId) {
        if (parentActive && parentActive.record.status === "planning" && rawTarget) {
          const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd, rawTarget);
          const researchAbs = path.resolve(repoRoot, parentActive.relDir, "research");
          if (isPathInside(repoRoot, absTarget) && !isPathInside(researchAbs, absTarget)) {
            const rel = relPosix(repoRoot, absTarget) ?? rawTarget;
            return {
              decision: "deny",
              reason:
                `[tlx planning gate] Parent task "${parentActive.record.slug}" is in planning phase; child session editing "${rel}" is blocked. ` +
                `Only "${parentActive.relDir}/research/**" may be written by subagents/workers during planning.`,
            };
          }
        } else if (parentColdStartLocked && isRepoCodeFileTarget(repoRoot, rawTarget, baseCwd)) {
          const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd, rawTarget);
          const rel = relPosix(repoRoot, absTarget) ?? rawTarget;
          return {
            decision: "deny",
            reason: buildColdStartDenyReason(repoRoot, `"${rel}"`, true),
          };
        }
        // Propagate repo-code writes from Swarm/subagent workers back to parent coordinator for Stop gate fast-path
        if (isRepoCodeFileTarget(repoRoot, rawTarget, baseCwd)) {
          markSessionTouched(repoRoot, parentId);
        }
      }
    } else if (isCommandTool) {
      if (parentColdStartLocked) {
        const extracted = extractCommandLine(args);
        if (extracted) {
          const shellWriteHit = detectObviousShellFileWrite(extracted.cmd, repoRoot, baseCwd);
          if (shellWriteHit) {
            return {
              decision: "deny",
              reason: buildColdStartDenyReason(repoRoot, `shell command (${shellWriteHit})`, true),
            };
          }
        }
      }
    } else if (toolName === "swarm" || toolName.endsWith("_swarm")) {
      const action = String(args.action || "").trim().toLowerCase();
      if (action === "add") {
        const wsMode = String(args.workspace || "inherit").trim().toLowerCase();
        if (parentColdStartLocked && (wsMode === "share" || wsMode === "branch")) {
          return {
            decision: "deny",
            reason: buildColdStartDenyReason(repoRoot, `isolated swarm workspace (${wsMode})`, true),
          };
        }
        if (wsMode === "inherit") {
          let count = 1;
          if (Array.isArray(args.tasks) && args.tasks.length > 0) count = args.tasks.length;
          else if (typeof args.n === "number" && args.n > 1) count = args.n;
          recordSpawnWindow(repoRoot, parentId || convId, count);
        }
      }
    } else if (toolName === "invoke_subagent" || toolName.endsWith("_invoke_subagent")) {
      recordSpawnWindow(repoRoot, parentId || convId, 1);
    }
    return { decision: "allow" };
  }

  const sessionId = sanitizeSessionId(convId || "default");
  const sess = readSessionState(repoRoot, sessionId);
  const active = resolveActiveTask(repoRoot, undefined, sessionId);
  const coldStartLocked = !active && isColdStartLocked(sess);

  // Case 1: Swarm `add` or exact `invoke_subagent` -> block isolated write-workspaces in cold-start, open short spawn window
  if (toolName === "swarm" || toolName.endsWith("_swarm")) {
    const action = String(args.action || "").trim().toLowerCase();
    if (action === "add") {
      const wsMode = String(args.workspace || "inherit").trim().toLowerCase();
      if (coldStartLocked && (wsMode === "share" || wsMode === "branch")) {
        return {
          decision: "deny",
          reason: buildColdStartDenyReason(repoRoot, `isolated swarm workspace (${wsMode})`),
        };
      }
      if (wsMode === "inherit") {
        let count = 1;
        if (Array.isArray(args.tasks) && args.tasks.length > 0) count = args.tasks.length;
        else if (typeof args.n === "number" && args.n > 1) count = args.n;
        recordSpawnWindow(repoRoot, convId, count);
      }
    }
    return { decision: "allow" };
  }

  if (toolName === "invoke_subagent" || toolName.endsWith("_invoke_subagent")) {
    recordSpawnWindow(repoRoot, convId, 1);
    return { decision: "allow" };
  }

  // Case 2: File edit / write / replace tools -> enforce planning whitelist + cold-start gate + record planWrittenTurn + mark touched
  if (isFileWriteTool) {
    const rawTarget = extractTargetFilePath(args);
    if (active && active.record.status === "planning") {
      if (!rawTarget) return { decision: "allow" };
      const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(repoRoot, rawTarget);
      if (!isPathInside(repoRoot, absTarget)) {
        return { decision: "allow" };
      }

      const taskAbs = path.resolve(repoRoot, active.relDir);
      const runtimeAbs = path.resolve(repoRoot, DIR_TRELLIS, DIR_RUNTIME);

      if (isPathInside(taskAbs, absTarget) || isPathInside(runtimeAbs, absTarget)) {
        const rel = relPosix(repoRoot, absTarget);
        if (rel && equalsRelPath(rel, path.posix.join(active.relDir, "plan.md"))) {
          sess.planWrittenTurn = sess.turnSeq;
          writeSessionState(repoRoot, sess);
        }
        return { decision: "allow" };
      }

      const rel = relPosix(repoRoot, absTarget) ?? rawTarget;
      return {
        decision: "deny",
        reason:
          `[tlx planning gate] Task "${active.record.slug}" is in planning phase; editing "${rel}" is blocked. ` +
          `Only "${active.relDir}/**" may be edited during planning. Present plan.md to the user and run \`tlx task start ${active.record.slug}\` after explicit approval in the next turn.`,
      };
    }

    if (coldStartLocked && isRepoCodeFileTarget(repoRoot, rawTarget, baseCwd)) {
      const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd, rawTarget);
      const rel = relPosix(repoRoot, absTarget) ?? rawTarget;
      return {
        decision: "deny",
        reason: buildColdStartDenyReason(repoRoot, `"${rel}"`),
      };
    }

    if (isRepoCodeFileTarget(repoRoot, rawTarget, baseCwd)) {
      markSessionTouched(repoRoot, sessionId);
    }
    return { decision: "allow" };
  }

  // Case 3: Shell command tool -> anti-same-turn self-approval check + cold-start obvious write guard + TLX_SESSION_ID bridge
  if (isCommandTool) {
    const extracted = extractCommandLine(args);
    if (!extracted) return { decision: "allow" };
    const { key, cmd } = extracted;

    const startInfo = parseTlxTaskStartSlug(cmd);
    if (startInfo.isStart) {
      if (/\btlx\s+task\s+create\b/.test(cmd)) {
        return {
          decision: "deny",
          reason:
            "[tlx plan gate] Cannot chain `tlx task create` and `tlx task start` in the same command. " +
            "Fill in plan.md, present it to the user, and wait for explicit approval in the next user turn.",
        };
      }
      const targetTask = resolveActiveTask(repoRoot, startInfo.slug, sessionId) ?? active;
      if (targetTask && targetTask.record.status === "planning") {
        if (isPlanPlaceholderUntouched(targetTask.absDir)) {
          return {
            decision: "deny",
            reason:
              `[tlx plan gate] Cannot start "${targetTask.record.slug}": ${targetTask.relDir}/plan.md still contains the untouched template placeholder. ` +
              `Fill in plan.md, present it to the user, and wait for approval in the next turn.`,
          };
        }
        if (sess.turnSeq > 0 && sess.planWrittenTurn !== null && sess.planWrittenTurn >= sess.turnSeq) {
          return {
            decision: "deny",
            reason:
              `[tlx plan gate] Cannot run \`tlx task start\` in the same turn that created or modified plan.md (turn ${sess.turnSeq}). ` +
              `Present plan.md to the user and wait for explicit approval in the next user turn.`,
          };
        }
      }
    }

    if (coldStartLocked) {
      const shellWriteHit = detectObviousShellFileWrite(cmd, repoRoot, baseCwd);
      if (shellWriteHit) {
        return {
          decision: "deny",
          reason: buildColdStartDenyReason(repoRoot, `shell command (${shellWriteHit})`),
        };
      }
    }

    // Track worktree/branch merges or patch applies as repo-code touches for Stop gate fast-path
    if (isGitMutationCommand(cmd)) {
      markSessionTouched(repoRoot, sessionId);
    }

    // Bridge conversationId into TLX_SESSION_ID for `tlx task ...`, `tlx spec ...`, and `tlx diff-tests` commands
    if (convId && /\btlx\s+(task|spec|diff-tests)\b/.test(cmd) && !cmd.includes("TLX_SESSION_ID")) {
      return {
        decision: "allow",
        overwrite: { [key]: rewriteSessionCommand(cmd, sessionId) },
      };
    }
  }

  return { decision: "allow" };
}

function resolveStopBaseCommit(repoRoot: string, taskBase: string | null | undefined): string | null {
  if (!taskBase || !isGitRepo(repoRoot)) return null;
  return resolveGitCommit(repoRoot, taskBase);
}

/**
 * Stop hook: O(1) fast-path for untouched / read-only / child / planning sessions.
 * Only when this session (or its spawned workers) actually modified non-.trellis repo files
 * does it run stale-spec and weakened-test checks, deduplicated per (sessionId, fingerprint).
 */
export function handleStop(repoRoot: string, data: AgyHookInput): StopOutput {
  if (typeof data.terminationReason === "string" && data.terminationReason && data.terminationReason !== "NO_TOOL_CALL") {
    return {};
  }
  if (data.fullyIdle === false || data.continuationActive === true) {
    return {};
  }
  if (isChildOrWorkerSession(repoRoot, data)) {
    return {};
  }

  const sessionId = sanitizeSessionId((data.conversationId || "").trim() || "default");
  if (!isSessionTouched(repoRoot, sessionId)) {
    return {};
  }

  const active = resolveActiveTask(repoRoot, undefined, sessionId);
  if (active && active.record.status === "planning") {
    return {};
  }

  const baseCommit = resolveStopBaseCommit(repoRoot, active?.record.baseCommit);
  const specRes = checkSpecs(repoRoot, { baseCommit });
  const testRes = scanTestDiff(repoRoot, baseCommit);
  const riskyTests = testRes.modifiedExistingTests.filter(
    (item) => item.deletedEntireFile || item.suspectedAssertionLines.length > 0,
  );

  if (specRes.stale.length === 0 && riskyTests.length === 0) {
    return {};
  }

  const fpPayload = JSON.stringify({
    stale: specRes.stale
      .map((s) => ({ spec: s.spec, changed: [...s.changedFiles].sort() }))
      .sort((a, b) => a.spec.localeCompare(b.spec)),
    tests: riskyTests
      .map((t) => ({
        file: t.file,
        del: t.deletedEntireFile,
        cnt: t.removedLineCount,
        lines: t.suspectedAssertionLines,
      }))
      .sort((a, b) => a.file.localeCompare(b.file)),
  });
  const fingerprint = crypto.createHash("sha256").update(fpPayload, "utf8").digest("hex").slice(0, 16);

  if (hasSeenStopFingerprint(repoRoot, sessionId, fingerprint)) {
    return {};
  }
  recordStopFingerprint(repoRoot, sessionId, fingerprint);

  const parts: string[] = [];
  if (specRes.stale.length > 0) {
    const staleList = specRes.stale
      .map((s) => `${s.spec} (changed: ${s.changedFiles.slice(0, 5).join(", ")}${s.changedFiles.length > 5 ? ", ..." : ""})`)
      .join("; ");
    parts.push(
      `Stale Spec(s): ${staleList}. Run \`tlx spec check\` and sync affected Spec(s) if contracts/boundaries changed.`,
    );
  }
  if (riskyTests.length > 0) {
    const testList = riskyTests
      .map((t) => `${t.file}${t.deletedEntireFile ? " [DELETED]" : ` (-${t.removedLineCount} lines)`}`)
      .join(", ");
    parts.push(
      `Existing test assertion diff detected in: ${testList}. Run \`tlx diff-tests\` to confirm no existing assertions were weakened or deleted without justification.`,
    );
  }

  return {
    decision: "continue",
    reason: `[tlx stop gate] ${parts.join(" ")}`,
  };
}

export function runAgyHook(mode: string, rawStdin: string): string {
  const fallback: PreInvocationOutput | PreToolUseOutput | StopOutput =
    mode === "pre-tool-use" ? { decision: "allow" } : {};

  if (process.env.TLX_DISABLE_HOOKS === "1" || process.env.TRELLIS_DISABLE_HOOKS === "1") {
    return JSON.stringify(fallback);
  }

  try {
    const data: AgyHookInput = rawStdin.trim() ? (JSON.parse(rawStdin) as AgyHookInput) : {};
    const repoRoot = resolveHookRepoRoot(data);
    if (!repoRoot) return JSON.stringify(fallback);

    if (mode === "pre-invocation") {
      return JSON.stringify(handlePreInvocation(repoRoot, data));
    }
    if (mode === "pre-tool-use") {
      return JSON.stringify(handlePreToolUse(repoRoot, data));
    }
    if (mode === "stop") {
      return JSON.stringify(handleStop(repoRoot, data));
    }
    return JSON.stringify(fallback);
  } catch {
    return JSON.stringify(fallback);
  }
}
