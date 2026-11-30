import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DIR_RUNTIME,
  DIR_TRELLIS,
  findRepoRoot,
  isPathInside,
  readJson,
  relPosix,
  sanitizeSessionId,
  toPosix,
  writeJsonAtomic,
} from "../core/paths.js";
import {
  isPlanPlaceholderUntouched,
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

const SPAWN_WINDOW_MS = 15_000;
const CHILD_TTL_MS = 24 * 60 * 60 * 1000;

function agyStateDir(repoRoot: string): string {
  const dir = path.join(repoRoot, DIR_TRELLIS, DIR_RUNTIME, "agy");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveHookRepoRoot(data: AgyHookInput): string | null {
  const candidates: string[] = [];
  if (Array.isArray(data.workspacePaths)) {
    for (const p of data.workspacePaths) {
      if (typeof p === "string" && p.trim()) candidates.push(p.trim());
    }
  }
  if (typeof data.cwd === "string" && data.cwd.trim()) {
    candidates.push(data.cwd.trim());
  }
  candidates.push(process.cwd());

  for (const cand of candidates) {
    const root = findRepoRoot(cand);
    if (root) return root;
  }
  return null;
}

function isGitWorktree(repoRoot: string): boolean {
  try {
    return fs.statSync(path.join(repoRoot, ".git")).isFile();
  } catch {
    return false;
  }
}

function recordChildSession(repoRoot: string, convId: string): void {
  if (!convId) return;
  const now = Date.now();
  const regPath = path.join(agyStateDir(repoRoot), "child_sessions.json");
  const prev = readJson<{ sessions?: Record<string, number> }>(regPath);
  const sessions: Record<string, number> = {};
  if (prev?.sessions) {
    for (const [k, ts] of Object.entries(prev.sessions)) {
      if (typeof ts === "number" && now - ts < CHILD_TTL_MS) {
        sessions[k] = ts;
      }
    }
  }
  sessions[convId] = now;
  writeJsonAtomic(regPath, { sessions });
}

function isKnownChildSession(repoRoot: string, convId: string): boolean {
  if (!convId) return false;
  const regPath = path.join(agyStateDir(repoRoot), "child_sessions.json");
  const prev = readJson<{ sessions?: Record<string, number> }>(regPath);
  const ts = prev?.sessions?.[convId];
  return typeof ts === "number" && Date.now() - ts < CHILD_TTL_MS;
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
  const winPath = path.join(agyStateDir(repoRoot), "spawn_window.json");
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
    recordChildSession(repoRoot, convId);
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

function isTranscriptChildAgent(data: AgyHookInput): boolean {
  const tp = resolveTranscriptPath(data);
  if (!tp) return false;
  try {
    const fd = fs.openSync(tp, "r");
    const buf = Buffer.alloc(4096);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const firstLine = buf
      .subarray(0, bytes)
      .toString("utf8")
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0);
    if (!firstLine) return false;
    const parsed = JSON.parse(firstLine) as { source?: string; type?: string; content?: string };
    return (
      parsed.source === "SYSTEM" &&
      parsed.type === "SYSTEM_MESSAGE" &&
      typeof parsed.content === "string" &&
      parsed.content.includes("[Message]")
    );
  } catch {
    return false;
  }
}

function getLatestUserInputStep(transcriptPath: string): number | null {
  try {
    const content = fs.readFileSync(transcriptPath, "utf8");
    const lines = content.split(/\r?\n/);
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
        // ignore malformed line
      }
    }
  } catch {
    // ignore read error
  }
  return null;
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
  if (isGitWorktree(repoRoot)) return true;
  if (isKnownChildSession(repoRoot, convId)) return true;
  if (hasSwarmWorkerPromptMarker(data) || isTranscriptChildAgent(data)) {
    if (convId) recordChildSession(repoRoot, convId);
    return true;
  }
  // Never let an already-established main session claim another session's spawn window
  if (isEstablishedMainSession(repoRoot, convId)) return false;
  if (claimSpawnWindow(repoRoot, convId)) return true;
  return false;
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

  const active = resolveActiveTask(repoRoot, undefined, sessionId);
  if (!active) {
    if (sess.lastInjectedStatusSig !== null) {
      sess.lastInjectedStatusSig = null;
      dirty = true;
    }
    if (dirty) writeSessionState(repoRoot, sess);
    // Zero-injection when no active task
    return {};
  }

  const statusSig = `${active.record.slug}:${active.record.status}`;
  if (sess.lastInjectedTurn === sess.turnSeq && sess.lastInjectedStatusSig === statusSig) {
    if (dirty) writeSessionState(repoRoot, sess);
    // Deduplicate across multi-step tool loops within the same user turn
    return {};
  }

  sess.lastInjectedTurn = sess.turnSeq;
  sess.lastInjectedStatusSig = statusSig;
  writeSessionState(repoRoot, sess);

  let statusLine: string;
  if (active.record.status === "planning") {
    statusLine =
      `[tlx] task=${active.record.slug} (${active.relDir}) | status=planning\n` +
      `Next: finish plan.md, present to user, wait for approval in next turn, then run \`tlx task start ${active.record.slug}\`. Only ${active.relDir}/** may be edited now.`;
  } else {
    statusLine =
      `[tlx] task=${active.record.slug} (${active.relDir}) | status=building\n` +
      `Next: implement per plan.md -> read-only tlx-verify (delivery.md) -> commit & \`tlx task archive ${active.record.slug}\`.`;
  }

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

function parseTlxTaskStartSlug(cmd: string): { isStart: boolean; slug?: string } {
  const m = cmd.match(/\btlx\s+task\s+start(?:\s+([a-zA-Z0-9._/-]+))?/);
  if (!m) return { isStart: false };
  const candidate = m[1];
  if (candidate && !candidate.startsWith("-")) {
    return { isStart: true, slug: candidate };
  }
  return { isStart: true };
}

export function handlePreToolUse(repoRoot: string, data: AgyHookInput): PreToolUseOutput {
  const toolCall = data.toolCall;
  if (!toolCall || typeof toolCall !== "object") {
    return { decision: "allow" };
  }

  const toolName = String(toolCall.name || "").trim().toLowerCase();
  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
  const convId = (data.conversationId || "").trim();

  // Child sessions / Swarm workers are exempt from main-session planning gates
  if (isChildOrWorkerSession(repoRoot, data)) {
    return { decision: "allow" };
  }

  // Case 1: Swarm or subagent spawn -> open short spawn window so child sessions are auto-recognized
  if (toolName === "swarm" || toolName.endsWith("_swarm")) {
    const action = String(args.action || "").trim().toLowerCase();
    if (action === "add") {
      const wsMode = String(args.workspace || "inherit").trim().toLowerCase();
      if (wsMode === "inherit") {
        let count = 1;
        if (Array.isArray(args.tasks) && args.tasks.length > 0) count = args.tasks.length;
        else if (typeof args.n === "number" && args.n > 1) count = args.n;
        recordSpawnWindow(repoRoot, convId, count);
      }
    }
    return { decision: "allow" };
  }

  if (toolName.includes("subagent")) {
    recordSpawnWindow(repoRoot, convId, 1);
    return { decision: "allow" };
  }

  const sessionId = sanitizeSessionId(convId || "default");
  const sess = readSessionState(repoRoot, sessionId);
  const active = resolveActiveTask(repoRoot, undefined, sessionId);

  // Case 2: File edit / write tools -> enforce planning whitelist + record planWrittenTurn
  if (toolName.includes("write") || toolName.includes("edit") || toolName.includes("replace")) {
    const rawTarget = extractTargetFilePath(args);
    if (!rawTarget || !active || active.record.status !== "planning") {
      return { decision: "allow" };
    }

    const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(repoRoot, rawTarget);
    // Do not block files outside the repository (e.g. Antigravity artifacts)
    if (!isPathInside(repoRoot, absTarget)) {
      return { decision: "allow" };
    }

    const taskAbs = path.resolve(repoRoot, active.relDir);
    const runtimeAbs = path.resolve(repoRoot, DIR_TRELLIS, DIR_RUNTIME);

    if (isPathInside(taskAbs, absTarget) || isPathInside(runtimeAbs, absTarget)) {
      const rel = relPosix(repoRoot, absTarget);
      if (rel === toPosix(path.join(active.relDir, "plan.md"))) {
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

  // Case 3: Shell command tool -> anti-same-turn self-approval check + TLX_SESSION_ID bridge
  if (toolName.includes("command") || toolName.includes("bash")) {
    const extracted = extractCommandLine(args);
    if (!extracted) return { decision: "allow" };
    const { key, cmd } = extracted;

    const startInfo = parseTlxTaskStartSlug(cmd);
    if (startInfo.isStart && !cmd.includes("--force")) {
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

    // Bridge conversationId into TLX_SESSION_ID for `tlx task ...` commands
    if (convId && /\btlx\s+task\b/.test(cmd) && !cmd.includes("TLX_SESSION_ID")) {
      const rewritten =
        process.platform === "win32"
          ? `$env:TLX_SESSION_ID='${sessionId}'; ${cmd}`
          : `TLX_SESSION_ID='${sessionId}' ${cmd}`;
      return {
        decision: "allow",
        overwrite: { [key]: rewritten },
      };
    }
  }

  return { decision: "allow" };
}

export function runAgyHook(mode: string, rawStdin: string): string {
  const fallback: PreInvocationOutput | PreToolUseOutput =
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
    return JSON.stringify(fallback);
  } catch {
    // Fail-open guaranteed
    return JSON.stringify(fallback);
  }
}
