import {
  formatGovernanceGateReason,
  isGovernancePathApproved,
  isProtectedGovernanceRelPath,
  resolveTaskApprovedGovernancePaths,
} from "../core/governance.js";
import { findRepoRoot, isPathInside, relPosix, repoCliCommand, sanitizeSessionId } from "../core/paths.js";
import { markSessionTouched } from "../core/session.js";
import { resolveActiveTask } from "../core/task.js";
import {
  evaluateStatusInjection,
  evaluateStopAudit,
  formatPlanningGateReason,
  isAllowedInPlanning,
  isHooksDisabled,
  isTouchedTarget,
  parseHookPayload,
  resolveTargetPath,
} from "./shared.js";

export interface CodexHookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  turn_id?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: { command?: unknown; [key: string]: unknown };
  stop_hook_active?: boolean;
  last_assistant_message?: string | null;
  transcript_path?: string | null;
}

export interface CodexUserPromptSubmitOutput {
  hookSpecificOutput?: {
    hookEventName: "UserPromptSubmit";
    additionalContext: string;
  };
}

export interface CodexPreToolUseOutput {
  hookSpecificOutput?: {
    hookEventName: "PreToolUse";
    permissionDecision: "deny";
    permissionDecisionReason: string;
  };
}

export interface CodexStopOutput {
  decision?: "block";
  reason?: string;
}

export interface ParsedApplyPatch {
  targets: string[];
  hasMalformedHeader: boolean;
}

const PATCH_HEADER_PREFIX_RE = /^\*\*\* (?:Add File|Delete File|Update File|Move to):(.*)$/;

export function parseApplyPatchTargets(command: string): ParsedApplyPatch {
  const targets: string[] = [];
  let hasMalformedHeader = false;
  for (const line of command.split(/\r?\n/)) {
    const match = PATCH_HEADER_PREFIX_RE.exec(line);
    if (!match) continue;
    const rawPath = match[1].trim();
    if (!rawPath) {
      hasMalformedHeader = true;
      continue;
    }
    targets.push(rawPath);
  }
  return { targets, hasMalformedHeader };
}

export function handleCodexUserPromptSubmit(
  repoRoot: string,
  sessionId: string,
): CodexUserPromptSubmitOutput {
  const message = evaluateStatusInjection(repoRoot, sessionId, true);
  if (!message) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: message,
    },
  };
}

export function handleCodexPreToolUse(
  repoRoot: string,
  sessionId: string,
  cwd: string,
  data: CodexHookInput,
): CodexPreToolUseOutput {
  if (data.tool_name !== "apply_patch") return {};

  const toolInput =
    data.tool_input && typeof data.tool_input === "object" && !Array.isArray(data.tool_input)
      ? data.tool_input
      : null;
  const command = typeof toolInput?.command === "string" ? toolInput.command : null;
  const parsed = command !== null ? parseApplyPatchTargets(command) : { targets: [], hasMalformedHeader: true };

  if (parsed.targets.length === 0) {
    const active = resolveActiveTask(repoRoot, undefined, sessionId);
    if (active?.record.status === "planning") {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            `[tlx planning gate] Task "${active.record.slug}" is in planning phase; apply_patch target paths could not be parsed and was blocked. ` +
            `Only "${active.relDir}/**" may be edited during planning. Present plan.md to the user and run \`${repoCliCommand(repoRoot)} task start ${active.record.slug}\` after approval.`,
        },
      };
    }
    return {};
  }

  const inRepoTargets: string[] = [];
  for (const rawTarget of parsed.targets) {
    const absTarget = resolveTargetPath(cwd, rawTarget);
    if (isPathInside(repoRoot, absTarget)) {
      inRepoTargets.push(absTarget);
    }
  }

  if (inRepoTargets.length === 0 && !parsed.hasMalformedHeader) return {};

  const active = resolveActiveTask(repoRoot, undefined, sessionId);
  if (active?.record.status === "planning") {
    const blockedPaths: string[] = [];
    const seen = new Set<string>();
    for (const absTarget of inRepoTargets) {
      if (!isAllowedInPlanning(repoRoot, active, absTarget)) {
        const rel = relPosix(repoRoot, absTarget) ?? absTarget;
        if (!seen.has(rel)) {
          seen.add(rel);
          blockedPaths.push(rel);
        }
      }
    }
    if (blockedPaths.length > 0) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: formatPlanningGateReason(repoRoot, active, blockedPaths),
        },
      };
    }
    if (parsed.hasMalformedHeader) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            `[tlx planning gate] Task "${active.record.slug}" is in planning phase; apply_patch contains an empty/malformed file header and was blocked. ` +
            `Only "${active.relDir}/**" may be edited during planning. Present plan.md to the user and run \`${repoCliCommand(repoRoot)} task start ${active.record.slug}\` after approval.`,
        },
      };
    }
  }

  if (active?.record.status === "building") {
    const approved = resolveTaskApprovedGovernancePaths(active);
    const blockedGov: string[] = [];
    const seenGov = new Set<string>();
    for (const absTarget of inRepoTargets) {
      const rel = relPosix(repoRoot, absTarget);
      if (rel && isProtectedGovernanceRelPath(rel) && !isGovernancePathApproved(rel, approved) && !seenGov.has(rel)) {
        seenGov.add(rel);
        blockedGov.push(rel);
      }
    }
    if (blockedGov.length > 0) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: formatGovernanceGateReason(active, blockedGov),
        },
      };
    }
  }

  if (inRepoTargets.some((absTarget) => isTouchedTarget(repoRoot, absTarget))) {
    markSessionTouched(repoRoot, sessionId);
  }
  return {};
}

export function handleCodexStop(
  repoRoot: string,
  sessionId: string,
  data: CodexHookInput,
): CodexStopOutput {
  if (data.stop_hook_active === true) return {};
  const reason = evaluateStopAudit(repoRoot, sessionId);
  return reason ? { decision: "block", reason } : {};
}

export function runCodexHook(rawStdin: string): string {
  if (isHooksDisabled()) return "{}";

  try {
    const parsed = parseHookPayload(rawStdin);
    if (!parsed) return "{}";
    const data = parsed as CodexHookInput;

    const eventName = typeof data.hook_event_name === "string" ? data.hook_event_name : "";
    if (eventName !== "UserPromptSubmit" && eventName !== "PreToolUse" && eventName !== "Stop") {
      return "{}";
    }

    const cwd = typeof data.cwd === "string" ? data.cwd.trim() : "";
    if (!cwd) return "{}";

    const rawSessionId = typeof data.session_id === "string" ? data.session_id.trim() : "";
    if (!rawSessionId) return "{}";

    const repoRoot = findRepoRoot(cwd);
    if (!repoRoot) return "{}";

    const sessionId = sanitizeSessionId(rawSessionId);

    if (eventName === "UserPromptSubmit") {
      return JSON.stringify(handleCodexUserPromptSubmit(repoRoot, sessionId));
    }
    if (eventName === "PreToolUse") {
      return JSON.stringify(handleCodexPreToolUse(repoRoot, sessionId, cwd, data));
    }
    return JSON.stringify(handleCodexStop(repoRoot, sessionId, data));
  } catch {
    return "{}";
  }
}
