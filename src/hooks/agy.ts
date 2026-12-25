import path from "node:path";
import { computeTestDiffFingerprint, type ModifiedTestFile } from "../core/diff-tests.js";
import {
  formatGovernanceGateReason,
  isGovernancePathApproved,
  isProtectedGovernanceRelPath,
  resolveTaskApprovedGovernancePaths,
} from "../core/governance.js";
import { findRepoRoot, isPathInside, relPosix, repoCliCommand, sanitizeSessionId } from "../core/paths.js";
import { recordHumanTurnPlanSnapshot } from "../core/plan-turn.js";
import { markSessionTouched, readSessionState, recordReviewedTestDiffFingerprint } from "../core/session.js";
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

export interface AgyHookInput {
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  hookEventName?: string;
  cwd?: string;
  lastUserInput?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  stepIdx?: number;
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
  toolCall?: { id?: string; name?: string; args?: Record<string, unknown> };
}

export interface PreInvocationOutput {
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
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

const BRIDGE_CMD_RE =
  /(?:^|[\s;&|])(?:tlx(?:\.(?:cmd|ps1))?|node(?:\.exe)?\s+["']?(?:[^\s"']*[\\/])?(?:\.trellis[\\/]bin|dist)[\\/]cli\.js["']?)\s+(?:task|spec|diff-tests)\b/i;

const SWARM_READONLY_OR_CLEANUP_ACTIONS = new Set(["status", "models", "kill"]);

const SUBAGENT_MESSAGE_RE = /^\[Message\]\s+(?:timestamp=|sender=)/;
const SWARM_DIR_RE = /\bSWARM_DIR=\S+/;
const SWARM_SKILL_RE = /\bload\s+the\s+swarm_(?:monitor|narrator)\s+skill\b/i;

function isEligibleHumanInput(data: AgyHookInput): boolean {
  if (typeof data.initialNumSteps === "number" && data.initialNumSteps <= 0) return false;
  if (data.hookEventName === "PreInvocation" && data.initialNumSteps === undefined) return false;
  const trimmed = typeof data.lastUserInput === "string" ? data.lastUserInput.trim() : "";
  if (!trimmed) return false;
  if (SUBAGENT_MESSAGE_RE.test(trimmed) || SWARM_DIR_RE.test(trimmed) || SWARM_SKILL_RE.test(trimmed)) {
    return false;
  }
  return true;
}

function isHumanTurnStart(data: AgyHookInput): boolean {
  return data.invocationNum === 0 && isEligibleHumanInput(data);
}

function canEmitUnboundHint(data: AgyHookInput): boolean {
  if (typeof data.invocationNum === "number" && data.invocationNum > 0) return false;
  return isEligibleHumanInput(data);
}

function normalizeRepoKey(root: string): string {
  const resolved = path.resolve(root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function classifyTool(rawToolName: unknown): "file-write" | "command" | "swarm" | "other" {
  const name = String(rawToolName || "").trim().toLowerCase();
  if (!name) return "other";
  if (/(?:^|[:/_])swarm(?:_manage|_control)?$/.test(name)) return "swarm";
  if (name.includes("edit") || name.includes("write") || name.includes("replace")) return "file-write";
  if (name.includes("command") || name.includes("bash")) return "command";
  return "other";
}

function extractSwarmAction(args: Record<string, unknown>): string {
  const val = args.action;
  return typeof val === "string" ? val.trim().toLowerCase() : "";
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

function injectMessage(systemMessage: string): PreInvocationOutput {
  return { injectSteps: [{ systemMessage: { systemMessage } }] };
}

export function rewriteSessionCommand(cmd: string, sessionId: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `$env:TLX_SESSION_ID='${sessionId}'; ${cmd}` : `export TLX_SESSION_ID='${sessionId}'; ${cmd}`;
}

export function resolveWorkspaceRepoRoots(data: AgyHookInput): string[] {
  const candidates: string[] = [];
  if (typeof data.cwd === "string" && data.cwd.trim()) candidates.push(data.cwd.trim());
  if (Array.isArray(data.workspacePaths)) {
    for (const p of data.workspacePaths) {
      if (typeof p === "string" && p.trim()) candidates.push(p.trim());
    }
  }
  if (candidates.length === 0) candidates.push(process.cwd());

  const seen = new Set<string>();
  const roots: string[] = [];
  for (const cand of candidates) {
    const root = findRepoRoot(cand);
    if (!root) continue;
    const key = normalizeRepoKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  return roots;
}

export function resolveHookRepoRoot(data: AgyHookInput): string | null {
  const toolCall = data.toolCall;
  if (toolCall && typeof toolCall === "object" && toolCall.args && typeof toolCall.args === "object") {
    const rawTarget = extractTargetFilePath(toolCall.args);
    if (rawTarget) {
      const firstWs = Array.isArray(data.workspacePaths) && typeof data.workspacePaths[0] === "string" ? data.workspacePaths[0].trim() : "";
      const baseCwd = (typeof data.cwd === "string" && data.cwd.trim()) || firstWs || process.cwd();
      const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd, rawTarget);
      const targetRoot = findRepoRoot(path.dirname(absTarget));
      if (targetRoot) return targetRoot;
    }
  }
  return resolveWorkspaceRepoRoots(data)[0] ?? null;
}

export function handlePreInvocation(repoRoot: string, data: AgyHookInput): PreInvocationOutput {
  const rawConvId = (data.conversationId || "").trim();
  const sessionId = sanitizeSessionId(rawConvId || "default");
  if (rawConvId && sessionId !== "default" && isHumanTurnStart(data)) {
    const sess = readSessionState(repoRoot, sessionId);
    const active = sess.taskDir ? resolveActiveTask(repoRoot, undefined, sessionId) : null;
    recordHumanTurnPlanSnapshot(repoRoot, sessionId, data.lastUserInput!, active);
  }
  const message = evaluateStatusInjection(repoRoot, sessionId, canEmitUnboundHint(data));
  return message ? injectMessage(message) : {};
}

export function handlePreToolUse(repoRoot: string, data: AgyHookInput): PreToolUseOutput {
  const toolCall = data.toolCall;
  if (!toolCall || typeof toolCall !== "object") return { decision: "allow" };

  const kind = classifyTool(toolCall.name);
  if (kind === "other") return { decision: "allow" };

  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
  const convId = (data.conversationId || "").trim();
  const sessionId = sanitizeSessionId(convId || "default");

  if (kind === "swarm") {
    const active = resolveActiveTask(repoRoot, undefined, sessionId);
    if (active?.record.status === "building") return { decision: "allow" };

    const action = extractSwarmAction(args);
    if (action && SWARM_READONLY_OR_CLEANUP_ACTIONS.has(action)) {
      return { decision: "allow" };
    }

    const cliCmd = repoCliCommand(repoRoot);
    if (active?.record.status === "planning") {
      return {
        decision: "deny",
        reason:
          `[tlx swarm gate] 当前任务 "${active.record.slug}" 处于 planning 态。` +
          `请先补齐并向用户展示 ${active.relDir}/plan.md 后停下等待确认（源码摸底请使用只读调研子代理），勿直接启动 swarm。`,
      };
    }

    return {
      decision: "deny",
      reason:
        `[tlx swarm gate] 请先执行 \`${cliCmd} task create <slug>\` 编写 plan.md 并呈交用户审阅后停下等待确认（源码摸底请使用只读调研子代理），勿直接启动 swarm。`,
    };
  }

  if (kind === "file-write") {
    const rawTarget = extractTargetFilePath(args);
    if (!rawTarget) return { decision: "allow" };

    const baseCwd = (typeof data.cwd === "string" && data.cwd.trim()) || repoRoot;
    const absTarget = resolveTargetPath(baseCwd, rawTarget);
    if (!isPathInside(repoRoot, absTarget)) return { decision: "allow" };

    const active = resolveActiveTask(repoRoot, undefined, sessionId);
    if (active?.record.status === "planning" && !isAllowedInPlanning(repoRoot, active, absTarget)) {
      const rel = relPosix(repoRoot, absTarget) ?? rawTarget;
      return {
        decision: "deny",
        reason: formatPlanningGateReason(repoRoot, active, [rel]),
      };
    }

    if (active?.record.status === "building") {
      const rel = relPosix(repoRoot, absTarget);
      if (rel && isProtectedGovernanceRelPath(rel)) {
        const approved = resolveTaskApprovedGovernancePaths(active);
        if (!isGovernancePathApproved(rel, approved)) {
          return {
            decision: "deny",
            reason: formatGovernanceGateReason(active, [rel]),
          };
        }
      }
    }

    if (isTouchedTarget(repoRoot, absTarget)) {
      markSessionTouched(repoRoot, sessionId);
    }
    return { decision: "allow" };
  }

  const extracted = extractCommandLine(args);
  if (extracted && convId && !extracted.cmd.includes("TLX_SESSION_ID") && BRIDGE_CMD_RE.test(extracted.cmd)) {
    return { decision: "allow", overwrite: { [extracted.key]: rewriteSessionCommand(extracted.cmd, sessionId) } };
  }
  return { decision: "allow" };
}

export function handleStop(repoRoot: string, data: AgyHookInput): StopOutput {
  if (typeof data.terminationReason === "string" && data.terminationReason && data.terminationReason !== "NO_TOOL_CALL") return {};
  if (data.fullyIdle === false || data.continuationActive === true) return {};

  const sessionId = sanitizeSessionId((data.conversationId || "").trim() || "default");
  const reason = evaluateStopAudit(repoRoot, sessionId);
  return reason ? { decision: "continue", reason } : {};
}

export function recordCliReviewedTestDiff(repoRoot: string, explicitSessionId: string, riskyTests: ModifiedTestFile[]): void {
  const sid = explicitSessionId.trim();
  if (!sid) return;
  const testFp = computeTestDiffFingerprint(riskyTests);
  if (!testFp) return;
  try {
    recordReviewedTestDiffFingerprint(repoRoot, sid, testFp);
  } catch {
    // Non-fatal: CLI audit output already succeeded
  }
}

export function runAgyHook(mode: string, rawStdin: string): string {
  const fallback: PreInvocationOutput | PreToolUseOutput | StopOutput = mode === "pre-tool-use" ? { decision: "allow" } : {};
  if (isHooksDisabled()) {
    return JSON.stringify(fallback);
  }

  try {
    const parsed = parseHookPayload(rawStdin);
    if (!parsed) return JSON.stringify(fallback);
    const data = parsed as AgyHookInput;

    if (mode === "pre-invocation") {
      const roots = resolveWorkspaceRepoRoots(data);
      const sessionId = sanitizeSessionId((data.conversationId || "").trim() || "default");
      const hasBoundRoot = roots.some((root) => {
        const sess = readSessionState(root, sessionId);
        return Boolean(sess.taskDir && resolveActiveTask(root, undefined, sessionId));
      });
      const rawSteps: NonNullable<PreInvocationOutput["injectSteps"]> = [];
      for (const root of roots) {
        const out = handlePreInvocation(root, data);
        if (out.injectSteps?.length) rawSteps.push(...out.injectSteps);
      }
      const isGenericWorkflowOnly = (msg: string): boolean =>
        msg.startsWith("[tlx] Workflow:") && !msg.includes("\nActive task(s) in repo:");
      const hasSpecificStep =
        hasBoundRoot || rawSteps.some((step) => !isGenericWorkflowOnly(step.systemMessage.systemMessage));
      const injectSteps: NonNullable<PreInvocationOutput["injectSteps"]> = [];
      let keptGenericWorkflow = false;
      for (const step of rawSteps) {
        if (isGenericWorkflowOnly(step.systemMessage.systemMessage)) {
          if (hasSpecificStep || keptGenericWorkflow) continue;
          keptGenericWorkflow = true;
        }
        injectSteps.push(step);
      }
      return JSON.stringify(injectSteps.length > 0 ? { injectSteps } : {});
    }

    if (mode === "pre-tool-use") {
      const repoRoot = resolveHookRepoRoot(data);
      return JSON.stringify(repoRoot ? handlePreToolUse(repoRoot, data) : fallback);
    }

    if (mode === "stop") {
      const reasons: string[] = [];
      for (const root of resolveWorkspaceRepoRoots(data)) {
        const out = handleStop(root, data);
        if (out.decision === "continue" && out.reason) reasons.push(out.reason);
      }
      return JSON.stringify(reasons.length > 0 ? { decision: "continue", reason: reasons.join("\n") } : {});
    }

    return JSON.stringify(fallback);
  } catch {
    return JSON.stringify(fallback);
  }
}
