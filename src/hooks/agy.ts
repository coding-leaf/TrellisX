import crypto from "node:crypto";
import path from "node:path";
import { computeTestDiffFingerprint, filterRiskyModifiedTests, scanTestDiff, type ModifiedTestFile } from "../core/diff-tests.js";
import { isGitRepo, resolveGitCommit } from "../core/git.js";
import { DIR_RUNTIME, DIR_TRELLIS, findRepoRoot, isPathInside, relPosix, repoCliCommand, sanitizeSessionId } from "../core/paths.js";
import {
  buildStatusSig, clearSessionStatusSig, hasReviewedTestDiffFingerprint, hasSeenStopFingerprint,
  markSessionTouched, markUnboundHintShown, readSessionState, recordReviewedTestDiffFingerprint,
  recordStatusInjection, recordStopFingerprint, writeSessionState,
} from "../core/session.js";
import { checkSpecs } from "../core/spec.js";
import { listActiveTasks, resolveActiveTask } from "../core/task.js";
import { resolveUser } from "../core/user.js";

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

function canEmitUnboundHint(data: AgyHookInput): boolean {
  if (typeof data.invocationNum === "number" && data.invocationNum > 0) return false;
  if (typeof data.initialNumSteps === "number" && data.initialNumSteps <= 0) return false;
  if (data.hookEventName === "PreInvocation" && data.initialNumSteps === undefined) return false;
  const trimmed = typeof data.lastUserInput === "string" ? data.lastUserInput.trim() : "";
  if (!trimmed) return false;
  if (SUBAGENT_MESSAGE_RE.test(trimmed) || SWARM_DIR_RE.test(trimmed) || SWARM_SKILL_RE.test(trimmed)) {
    return false;
  }
  return true;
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
  const sessionId = sanitizeSessionId((data.conversationId || "").trim() || "default");
  const sess = readSessionState(repoRoot, sessionId);
  const active = sess.taskDir ? resolveActiveTask(repoRoot, undefined, sessionId) : null;

  if (!active) {
    const cleared = clearSessionStatusSig(sess);
    if (!canEmitUnboundHint(data)) {
      if (cleared) writeSessionState(repoRoot, sess);
      return {};
    }
    if (!sess.unboundHintShown) {
      const repoTasks = listActiveTasks(repoRoot, { owner: resolveUser(repoRoot).user, includeUnowned: true });
      if (repoTasks.length > 0) {
        markUnboundHintShown(repoRoot, sess);
        const summary = repoTasks.map((t) => `${t.record.slug} (${t.record.status})`).join(", ");
        return injectMessage(
          `[tlx] Active task(s) in repo: ${summary}. Run \`${repoCliCommand(repoRoot)} task use <slug>\` to continue; ignore for unrelated work.`,
        );
      }
    }
    if (cleared) writeSessionState(repoRoot, sess);
    return {};
  }

  if (active.record.status !== "planning" && active.record.status !== "building") return {};

  const sig = buildStatusSig(active.record.slug, active.record.status);
  if (sess.lastInjectedStatusSig === sig) return {};

  recordStatusInjection(repoRoot, sess, sig);
  const cliCmd = repoCliCommand(repoRoot);
  const statusLine =
    active.record.status === "planning"
      ? `[tlx] task=${active.record.slug} (${active.relDir}) | status=planning\n` +
        `Next: finish plan.md, present to user, then run \`${cliCmd} task start ${active.record.slug}\` after approval. Only ${active.relDir}/** may be edited now.`
      : `[tlx] task=${active.record.slug} (${active.relDir}) | status=building\n` +
        `Next: implement per plan.md (tlx-build) -> read-only tlx-verify (and \`${cliCmd} spec check\` if specs exist) -> commit & \`${cliCmd} task archive ${active.record.slug}\`.`;
  return injectMessage(statusLine);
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
          `请先将 Swarm 分工与模型配置写入 ${active.relDir}/plan.md 呈交用户确认，` +
          `待批准并运行 \`${cliCmd} task start ${active.record.slug}\` 进入 building 态后再启动 swarm（源码摸底请使用只读调研子代理）。`,
      };
    }

    return {
      decision: "deny",
      reason:
        `[tlx swarm gate] 请先执行 \`${cliCmd} task create <slug>\` 将 Swarm 分工与模型配置写入 plan.md 呈交用户确认，` +
        `待批准并运行 \`${cliCmd} task start <slug>\` 进入 building 态后再启动 swarm（源码摸底请使用只读调研子代理）。`,
    };
  }

  if (kind === "file-write") {
    const rawTarget = extractTargetFilePath(args);
    if (!rawTarget) return { decision: "allow" };

    const baseCwd = (typeof data.cwd === "string" && data.cwd.trim()) || repoRoot;
    const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd, rawTarget);
    if (!isPathInside(repoRoot, absTarget)) return { decision: "allow" };

    const active = resolveActiveTask(repoRoot, undefined, sessionId);
    if (active?.record.status === "planning") {
      const runtimeAbs = path.resolve(repoRoot, DIR_TRELLIS, DIR_RUNTIME);
      if (!isPathInside(active.absDir, absTarget) && !isPathInside(runtimeAbs, absTarget)) {
        const rel = relPosix(repoRoot, absTarget) ?? rawTarget;
        return {
          decision: "deny",
          reason:
            `[tlx planning gate] Task "${active.record.slug}" is in planning phase; editing "${rel}" is blocked. ` +
            `Only "${active.relDir}/**" may be edited during planning. Present plan.md to the user and run \`${repoCliCommand(repoRoot)} task start ${active.record.slug}\` after approval.`,
        };
      }
    }

    if (!isPathInside(path.resolve(repoRoot, DIR_TRELLIS), absTarget)) {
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
  const sess = readSessionState(repoRoot, sessionId);
  const active = sess.taskDir ? resolveActiveTask(repoRoot, undefined, sessionId) : null;
  if (active?.record.status === "planning") return {};
  if (active?.record.status !== "building" && !sess.touched) return {};

  const taskBase = active?.record.baseCommit;
  const baseCommit = taskBase && isGitRepo(repoRoot) ? resolveGitCommit(repoRoot, taskBase) : null;
  const specRes = checkSpecs(repoRoot, { baseCommit });
  const allRiskyTests = filterRiskyModifiedTests(scanTestDiff(repoRoot, baseCommit));
  const testFp = computeTestDiffFingerprint(allRiskyTests);
  const riskyTests = testFp && hasReviewedTestDiffFingerprint(repoRoot, sessionId, testFp) ? [] : allRiskyTests;

  if (specRes.stale.length === 0 && riskyTests.length === 0) return {};

  const fpPayload = JSON.stringify({
    stale: specRes.stale.map((s) => ({ spec: s.spec, changed: [...s.changedFiles].sort() })).sort((a, b) => a.spec.localeCompare(b.spec)),
    tests: riskyTests
      .map((t) => ({ file: t.file, del: t.deletedEntireFile, cnt: t.removedLineCount, lines: t.suspectedAssertionLines }))
      .sort((a, b) => a.file.localeCompare(b.file)),
  });
  const fingerprint = crypto.createHash("sha256").update(fpPayload, "utf8").digest("hex").slice(0, 16);
  if (hasSeenStopFingerprint(repoRoot, sessionId, fingerprint)) return {};
  recordStopFingerprint(repoRoot, sessionId, fingerprint);

  const cliCmd = repoCliCommand(repoRoot);
  const parts: string[] = [];
  if (specRes.stale.length > 0) {
    const staleList = specRes.stale
      .map((s) => `${s.spec} (changed: ${s.changedFiles.slice(0, 5).join(", ")}${s.changedFiles.length > 5 ? ", ..." : ""})`)
      .join("; ");
    parts.push(`Stale Spec(s): ${staleList}. Run \`${cliCmd} spec check\` and sync affected Spec(s) if contracts/boundaries changed.`);
  }
  if (riskyTests.length > 0) {
    const testList = riskyTests.map((t) => `${t.file}${t.deletedEntireFile ? " [DELETED]" : ` (-${t.removedLineCount} lines)`}`).join(", ");
    parts.push(`Existing test assertion diff detected in: ${testList}. Run \`${cliCmd} diff-tests\` to verify each change is an equivalent contract-evolution migration with full assertion coverage.`);
  }
  return { decision: "continue", reason: `[tlx stop gate] ${parts.join(" ")}` };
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
  if (process.env.TLX_DISABLE_HOOKS === "1" || process.env.TRELLIS_DISABLE_HOOKS === "1") {
    return JSON.stringify(fallback);
  }

  try {
    const parsed: unknown = rawStdin.trim() ? JSON.parse(rawStdin) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return JSON.stringify(fallback);
    const data = parsed as AgyHookInput;

    if (mode === "pre-invocation") {
      const roots = resolveWorkspaceRepoRoots(data);
      const injectSteps: NonNullable<PreInvocationOutput["injectSteps"]> = [];
      for (const root of roots) {
        const out = handlePreInvocation(root, data);
        if (out.injectSteps?.length) injectSteps.push(...out.injectSteps);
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
