import path from "node:path";
import { DIR_RUNTIME, DIR_TRELLIS, equalsRelPath, isPathInside, relPosix } from "../core/paths.js";
import {
  analyzeShellWrite,
  isChainedTaskCreateAndStart,
  isGitMutationCommand,
  matchSubagentForbiddenTaskCommand,
  parseTlxTaskStarts,
  type ParsedTaskStart,
} from "./shell.js";

/**
 * Pure in-memory leaf policy module: MUST NOT perform disk/process I/O or import
 * `task.ts`, `session.ts`, `agy.ts`, or `templates/content.ts`.
 */
export type AgyToolKind = "file-write" | "command" | "swarm" | "subagent" | "workflow" | "other";

export type WriteGuardMode = "cold-start" | "planning-main" | "planning-child";

export interface WriteGuard {
  mode: WriteGuardMode;
  isChild: boolean;
  allowedAbsDirs: string[];
  cliCmd?: string | (() => string);
  taskSlug?: string;
  taskRelDir?: string;
  buildingSlugs?: string[] | (() => string[]);
}

export interface WriteGuardContext {
  repoRoot: string;
  isChild: boolean;
  activeTask: { slug: string; relDir: string; status: string } | null;
  coldStartLocked: boolean;
  cliCmd?: string | (() => string);
  buildingSlugs?: string[] | (() => string[]);
}

export interface FileWriteEvalResult {
  decision: "allow" | "deny";
  reason?: string;
  touchedRepoCode: boolean;
  touchedPlanMd: boolean;
}

export interface ShellCommandEvalResult {
  decision: "allow" | "deny";
  reason?: string;
  touchedRepoCode: boolean;
  touchedPlanMd: boolean;
}

export interface SpawnEvalResult {
  decision: "allow" | "deny";
  reason?: string;
  openSpawnWindowCount: number;
}

export interface PlanStartTaskSnapshot {
  slug: string;
  relDir: string;
  status: string;
  isPlaceholderUntouched: boolean;
}

export type PlanStartTargetResolution =
  | { ok: true; task: PlanStartTaskSnapshot | null }
  | { ok: false; reason: string };

export function classifyAgyTool(rawToolName: unknown): AgyToolKind {
  const toolName = String(rawToolName || "").trim().toLowerCase();
  if (!toolName) return "other";
  if (toolName === "swarm" || toolName.endsWith("_swarm")) return "swarm";
  if (toolName === "invoke_subagent" || toolName.endsWith("_invoke_subagent")) return "subagent";
  if (toolName === "run_workflow" || toolName.endsWith("_run_workflow")) return "workflow";
  if (
    toolName.includes("write") ||
    toolName.includes("edit") ||
    toolName.includes("replace") ||
    toolName.includes("create") ||
    toolName.includes("delete") ||
    toolName.includes("patch")
  ) {
    return "file-write";
  }
  if (toolName.includes("command") || toolName.includes("bash")) return "command";
  return "other";
}

export function extractTargetFilePath(args: Record<string, unknown>): string {
  for (const key of ["Path", "path", "TargetFile", "target_file", "file_path", "filePath"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

export function extractCommandLine(args: Record<string, unknown>): { key: string; cmd: string } | null {
  for (const key of ["CommandLine", "command", "cmd"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return { key, cmd: val.trim() };
  }
  return null;
}

export function resolveTargetAbsPath(rawTarget: string, baseCwd: string): string {
  return path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd, rawTarget);
}

export function isRepoCodeFileTarget(repoRoot: string, rawTarget: string, baseCwd: string = repoRoot): boolean {
  if (!rawTarget) return false;
  const absTarget = resolveTargetAbsPath(rawTarget, baseCwd || repoRoot);
  if (!isPathInside(repoRoot, absTarget)) return false;
  const trellisAbs = path.resolve(repoRoot, DIR_TRELLIS);
  return !isPathInside(trellisAbs, absTarget);
}

function resolveCliCmd(cliCmd?: string | (() => string)): string {
  if (typeof cliCmd === "function") return cliCmd() || "tlx";
  return cliCmd || "tlx";
}

function resolveBuildingSlugs(buildingSlugs?: string[] | (() => string[])): string[] {
  if (typeof buildingSlugs === "function") return buildingSlugs();
  return buildingSlugs ?? [];
}

export function resolveWriteGuard(ctx: WriteGuardContext): WriteGuard | null {
  if (ctx.activeTask && ctx.activeTask.status === "planning") {
    if (ctx.isChild) {
      return {
        mode: "planning-child",
        isChild: true,
        allowedAbsDirs: [path.resolve(ctx.repoRoot, ctx.activeTask.relDir, "research")],
        cliCmd: ctx.cliCmd,
        taskSlug: ctx.activeTask.slug,
        taskRelDir: ctx.activeTask.relDir,
      };
    }
    return {
      mode: "planning-main",
      isChild: false,
      allowedAbsDirs: [
        path.resolve(ctx.repoRoot, ctx.activeTask.relDir),
        path.resolve(ctx.repoRoot, DIR_TRELLIS, DIR_RUNTIME),
      ],
      cliCmd: ctx.cliCmd,
      taskSlug: ctx.activeTask.slug,
      taskRelDir: ctx.activeTask.relDir,
    };
  }

  if (!ctx.activeTask && ctx.coldStartLocked) {
    return {
      mode: "cold-start",
      isChild: ctx.isChild,
      allowedAbsDirs: [path.resolve(ctx.repoRoot, DIR_TRELLIS)],
      cliCmd: ctx.cliCmd,
      buildingSlugs: ctx.buildingSlugs,
    };
  }

  return null;
}

function isAllowedByGuard(absTarget: string, allowedAbsDirs: string[]): boolean {
  return allowedAbsDirs.some((dir) => isPathInside(dir, absTarget));
}

export function buildWriteGuardDenyReason(
  guard: WriteGuard,
  targetDesc: string,
  verb: "editing" | "executing" | "launching" = "editing",
): string {
  const cli = resolveCliCmd(guard.cliCmd);
  if (guard.mode === "cold-start") {
    const buildingSlugs = resolveBuildingSlugs(guard.buildingSlugs);
    const resumeHint =
      buildingSlugs.length > 0
        ? ` If resuming an existing task (${buildingSlugs.join(", ")}), run \`${cli} task use <slug>\` first to unlock immediately.`
        : "";
    const actor = guard.isChild ? "Child/subagent write to" : "Editing";
    return (
      `[tlx cold-start gate] First turn without an active task is read-only; ${actor} ${targetDesc} is blocked. ` +
      `Do NOT bypass via shell commands/scripts. ` +
      `For ambiguous or multi-module work, ask focused clarifying questions (with recommendations) or run \`${cli} task create <slug>\`; ` +
      `for a clear small fix, state your planned change in 1-3 lines and wait for the user's next turn to unlock (or prefix prompt with \`!go\`).` +
      resumeHint
    );
  }

  if (guard.mode === "planning-child") {
    return (
      `[tlx planning gate] Parent task "${guard.taskSlug}" is in planning phase; child session ${verb} ${targetDesc} is blocked. ` +
      `Only "${guard.taskRelDir}/research/**" may be written by subagents/workers during planning.`
    );
  }

  return (
    `[tlx planning gate] Task "${guard.taskSlug}" is in planning phase; ${verb} ${targetDesc} is blocked. ` +
    `Only "${guard.taskRelDir}/**" may be edited during planning. Present plan.md to the user and run \`${cli} task start ${guard.taskSlug}\` after explicit approval in the next turn.`
  );
}

export function evaluateFileWrite(params: {
  repoRoot: string;
  baseCwd: string;
  rawTarget: string;
  guard: WriteGuard | null;
}): FileWriteEvalResult {
  const { repoRoot, baseCwd, rawTarget, guard } = params;
  if (!rawTarget) {
    if (guard) {
      return {
        decision: "deny",
        reason: buildWriteGuardDenyReason(guard, "unknown file target (missing path argument)", "editing"),
        touchedRepoCode: false,
        touchedPlanMd: false,
      };
    }
    return { decision: "allow", touchedRepoCode: false, touchedPlanMd: false };
  }

  const absTarget = resolveTargetAbsPath(rawTarget, baseCwd || repoRoot);
  const insideRepo = isPathInside(repoRoot, absTarget);
  const rel = insideRepo ? relPosix(repoRoot, absTarget) : null;

  if (guard && insideRepo && !isAllowedByGuard(absTarget, guard.allowedAbsDirs)) {
    return {
      decision: "deny",
      reason: buildWriteGuardDenyReason(guard, `"${rel ?? rawTarget}"`, "editing"),
      touchedRepoCode: false,
      touchedPlanMd: false,
    };
  }

  const touchedPlanMd = Boolean(
    guard?.mode === "planning-main" &&
      guard.taskRelDir &&
      rel &&
      equalsRelPath(rel, path.posix.join(guard.taskRelDir, "plan.md")),
  );
  const touchedRepoCode = isRepoCodeFileTarget(repoRoot, rawTarget, baseCwd);

  return { decision: "allow", touchedRepoCode, touchedPlanMd };
}

export function evaluatePlanStartCommand(params: {
  cmd: string;
  resolveTargetTask: (target: ParsedTaskStart) => PlanStartTargetResolution;
  turnSeq: number;
  planWrittenTurn: number | null;
  cliCmd?: string | (() => string);
}): { decision: "allow" | "deny"; reason?: string } {
  const { cmd, resolveTargetTask, turnSeq, planWrittenTurn, cliCmd } = params;
  const startInfos = parseTlxTaskStarts(cmd);
  if (startInfos.length === 0) {
    return { decision: "allow" };
  }

  if (isChainedTaskCreateAndStart(cmd)) {
    const cli = resolveCliCmd(cliCmd);
    return {
      decision: "deny",
      reason:
        `[tlx plan gate] Cannot chain \`${cli} task create\` and \`${cli} task start\` in the same command. ` +
        `Fill in plan.md, present it to the user, and wait for explicit approval in the next user turn.`,
    };
  }

  for (const startInfo of startInfos) {
    const resolved = resolveTargetTask(startInfo);
    if (!resolved.ok) {
      return {
        decision: "deny",
        reason: `[tlx plan gate] ${resolved.reason}`,
      };
    }
    const targetTask = resolved.task;
    if (targetTask && targetTask.status === "planning") {
      if (targetTask.isPlaceholderUntouched) {
        return {
          decision: "deny",
          reason:
            `[tlx plan gate] Cannot start "${targetTask.slug}": ${targetTask.relDir}/plan.md still contains the untouched template placeholder. ` +
            `Fill in plan.md, present it to the user, and wait for approval in the next turn.`,
        };
      }
      if (turnSeq > 0 && planWrittenTurn !== null && planWrittenTurn >= turnSeq) {
        const cli = resolveCliCmd(cliCmd);
        return {
          decision: "deny",
          reason:
            `[tlx plan gate] Cannot run \`${cli} task start\` in the same turn that created or modified plan.md (turn ${turnSeq}). ` +
            `Present plan.md to the user and wait for explicit approval in the next user turn.`,
        };
      }
    }
  }

  return { decision: "allow" };
}

export function evaluateShellCommand(params: {
  repoRoot: string;
  baseCwd: string;
  cmd: string;
  guard: WriteGuard | null;
}): ShellCommandEvalResult {
  const { repoRoot, baseCwd, cmd, guard } = params;
  const effectiveBaseCwd = baseCwd || repoRoot;

  if (guard) {
    const analysis = analyzeShellWrite(cmd, effectiveBaseCwd);

    // Atomic check: inspect EVERY explicit repo target first; any out-of-bounds target denies the whole command.
    for (const target of analysis.explicitTargets) {
      if (!isPathInside(repoRoot, target.absTarget)) continue;
      if (!isAllowedByGuard(target.absTarget, guard.allowedAbsDirs)) {
        const rel = relPosix(repoRoot, target.absTarget) ?? target.rawTarget;
        return {
          decision: "deny",
          reason: buildWriteGuardDenyReason(guard, `shell command (${target.source}: "${rel}")`, "executing"),
          touchedRepoCode: false,
          touchedPlanMd: false,
        };
      }
    }

    if (analysis.opaqueWriteReason) {
      return {
        decision: "deny",
        reason: buildWriteGuardDenyReason(guard, `shell command (${analysis.opaqueWriteReason})`, "executing"),
        touchedRepoCode: false,
        touchedPlanMd: false,
      };
    }

    // Whole command passed WriteGuard: check if main session wrote plan.md via explicit shell redirect/cmdlet.
    const planRel =
      guard.mode === "planning-main" && guard.taskRelDir ? path.posix.join(guard.taskRelDir, "plan.md") : null;
    const touchedPlanMd = Boolean(
      planRel &&
        analysis.explicitTargets.some((t) => {
          if (!isPathInside(repoRoot, t.absTarget)) return false;
          const rel = relPosix(repoRoot, t.absTarget);
          return Boolean(rel && equalsRelPath(rel, planRel));
        }),
    );

    return {
      decision: "allow",
      touchedRepoCode: false,
      touchedPlanMd,
    };
  }

  return {
    decision: "allow",
    touchedRepoCode: isGitMutationCommand(cmd),
    touchedPlanMd: false,
  };
}

function readWorkspaceMode(args: Record<string, unknown>): string {
  for (const val of [args.workspace, args.Workspace]) {
    if (typeof val === "string" && val.trim()) {
      return val.trim().toLowerCase();
    }
  }
  return "inherit";
}

export function evaluateSpawn(params: {
  kind: "swarm" | "subagent";
  args: Record<string, unknown>;
  guard: WriteGuard | null;
}): SpawnEvalResult {
  const { kind, args, guard } = params;

  if (kind === "swarm") {
    const action = String(args.action || "").trim().toLowerCase();
    if (action !== "add") {
      return { decision: "allow", openSpawnWindowCount: 0 };
    }
    const wsMode = readWorkspaceMode(args);
    if (guard && (wsMode === "share" || wsMode === "branch")) {
      return {
        decision: "deny",
        reason: buildWriteGuardDenyReason(guard, `isolated swarm workspace (${wsMode})`, "launching"),
        openSpawnWindowCount: 0,
      };
    }
    if (wsMode === "inherit") {
      let count = 1;
      if (Array.isArray(args.tasks) && args.tasks.length > 0) count = args.tasks.length;
      else if (typeof args.n === "number" && args.n > 1) count = args.n;
      return { decision: "allow", openSpawnWindowCount: count };
    }
    return { decision: "allow", openSpawnWindowCount: 0 };
  }

  // invoke_subagent: honor workspace ?? Workspace; only inherit opens spawn_window
  const wsMode = readWorkspaceMode(args);
  if (guard && (wsMode === "share" || wsMode === "branch")) {
    return {
      decision: "deny",
      reason: buildWriteGuardDenyReason(guard, `isolated subagent workspace (${wsMode})`, "launching"),
      openSpawnWindowCount: 0,
    };
  }
  return {
    decision: "allow",
    openSpawnWindowCount: wsMode === "inherit" ? 1 : 0,
  };
}

export function evaluateWorkflow(guard: WriteGuard | null): { decision: "allow" | "deny"; reason?: string } {
  if (guard) {
    return {
      decision: "deny",
      reason: buildWriteGuardDenyReason(guard, "workflow script (run_workflow)", "executing"),
    };
  }
  return { decision: "allow" };
}

export function evaluateSubagentTaskCommand(
  cmd: string,
  cliCmd?: string | (() => string),
): { decision: "allow" | "deny"; reason?: string } {
  const sub = matchSubagentForbiddenTaskCommand(cmd);
  if (sub) {
    const cli = resolveCliCmd(cliCmd);
    return {
      decision: "deny",
      reason:
        `[tlx subagent gate] Subagent/worker sessions cannot run \`${cli} task ${sub}\`. ` +
        `Task lifecycle transitions (create/use/start/archive) must be executed by the main session.`,
    };
  }
  return { decision: "allow" };
}
