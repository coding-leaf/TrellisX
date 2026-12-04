import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isEstablishedMainSession } from "../core/session.js";
import { claimSpawnWindow, isKnownChildSession, recordChildSession, removeChildSession } from "./agy-runtime.js";

const TAIL_READ_BYTES = 64 * 1024;

export interface TranscriptInput {
  conversationId?: string;
  lastUserInput?: string;
  transcriptPath?: string;
  transcript_path?: string;
}

export function resolveTranscriptPath(data: TranscriptInput): string | null {
  const explicit = (data.transcriptPath || data.transcript_path || "").trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const convId = (data.conversationId || "").trim();
  if (!convId) return null;
  const brainRoot =
    (process.env.TRELLIS_AGY_BRAIN_DIR || "").trim() || path.join(os.homedir(), ".gemini", "antigravity", "brain");
  const inferred = path.join(brainRoot, convId, ".system_generated", "logs", "transcript.jsonl");
  return fs.existsSync(inferred) ? inferred : null;
}

export function inspectTranscriptFirstLine(data: TranscriptInput): "user" | "child" | "unknown" {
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
export function getLatestUserInputStep(transcriptPath: string): number | null {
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

export function computeTurnFingerprint(data: TranscriptInput, fallbackNextSeq: number): string {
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

export function hasSwarmWorkerPromptMarker(data: TranscriptInput): boolean {
  const lastInput = typeof data.lastUserInput === "string" ? data.lastUserInput : "";
  if (!lastInput) return false;
  return (
    lastInput.includes("SWARM_DIR=") ||
    lastInput.includes("Load the swarm_monitor skill") ||
    lastInput.includes("Load the swarm_narrator skill")
  );
}

export function isChildOrWorkerSession(repoRoot: string, data: TranscriptInput): boolean {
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
