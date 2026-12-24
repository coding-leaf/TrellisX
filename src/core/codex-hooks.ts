import fs from "node:fs";
import path from "node:path";
import { readJson } from "./paths.js";

export const CODEX_HOOKS_REL_PATH = ".codex/hooks.json";
export const CODEX_PRE_TOOL_USE_MATCHER = "^apply_patch$";
export const CODEX_HOOK_TIMEOUT_SECONDS = 10;

const CODEX_HOOK_EVENTS = [
  { name: "UserPromptSubmit" },
  { name: "PreToolUse", matcher: CODEX_PRE_TOOL_USE_MATCHER },
  { name: "Stop" },
] as const;

type CodexEventSpec = (typeof CODEX_HOOK_EVENTS)[number];
type CodexHookHandler = Record<string, unknown>;
type CodexHookGroup = Record<string, unknown>;

export interface CodexHooksMergePlan {
  relPath: string;
  absPath: string;
  status: "created" | "updated" | "unchanged";
  content: string;
}

export function buildCodexHookCommand(): string {
  // Single-line CJS wrapper safe in cmd.exe, pwsh, POSIX sh, spaces in path, and "type": "module" repos:
  // double-quoted body uses only single quotes (no $, %, `, \, or !).
  const script =
    "const fs=require('fs'),p=require('path'),cp=require('child_process');" +
    "let d=process.cwd();" +
    "for(;;){" +
    "const b=p.join(d,'.trellis','bin','cli.js');" +
    "try{if(fs.statSync(b).isFile()){" +
    "const r=cp.spawnSync(process.execPath,[b,'hook','codex'],{stdio:'inherit'});" +
    "if(r.error||r.status===null)console.log('{}');" +
    "process.exit(typeof r.status==='number'?r.status:0);" +
    "}}catch{}" +
    "const u=p.dirname(d);" +
    "if(u===d)break;" +
    "d=u;" +
    "}" +
    "console.log('{}');";
  return `node --input-type=commonjs -e "${script}"`;
}

export const CODEX_HOOK_COMMAND = buildCodexHookCommand();

const KNOWN_TLX_CODEX_COMMANDS: ReadonlySet<string> = new Set([CODEX_HOOK_COMMAND]);
const DIRECT_TLX_CODEX_CMD_RE =
  /^(?:node(?:\.exe)?\s+(?:"(?:\.\.?[\\/])*\.trellis[\\/]bin[\\/]cli\.js"|'(?:\.\.?[\\/])*\.trellis[\\/]bin[\\/]cli\.js'|(?:\.\.?[\\/])*\.trellis[\\/]bin[\\/]cli\.js)|tlx(?:\.(?:cmd|ps1))?)\s+hook\s+codex$/i;

export function isTlxCodexHookCommand(cmd: unknown): boolean {
  if (typeof cmd !== "string") return false;
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  if (KNOWN_TLX_CODEX_COMMANDS.has(trimmed)) return true;
  return DIRECT_TLX_CODEX_CMD_RE.test(trimmed);
}

export function isTlxCodexHookHandler(handler: Record<string, unknown>): boolean {
  if (handler.type !== "command") return false;
  if (!isTlxCodexHookCommand(handler.command)) return false;
  if (handler.commandWindows !== undefined && !isTlxCodexHookCommand(handler.commandWindows)) {
    return false;
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function createDesiredHandler(): CodexHookHandler {
  return {
    type: "command",
    command: CODEX_HOOK_COMMAND,
    timeout: CODEX_HOOK_TIMEOUT_SECONDS,
  };
}

function createDesiredGroup(spec: CodexEventSpec): CodexHookGroup {
  const group: CodexHookGroup = {};
  if ("matcher" in spec && spec.matcher) {
    group.matcher = spec.matcher;
  }
  group.hooks = [createDesiredHandler()];
  return group;
}

function isMatchingHandler(handler: CodexHookHandler): boolean {
  return (
    handler.type === "command" &&
    handler.command === CODEX_HOOK_COMMAND &&
    handler.timeout === CODEX_HOOK_TIMEOUT_SECONDS
  );
}

function mergeEventGroups(
  eventName: string,
  spec: CodexEventSpec,
  rawGroups: unknown,
): { groups: CodexHookGroup[]; changed: boolean } {
  if (rawGroups === undefined) {
    return { groups: [createDesiredGroup(spec)], changed: true };
  }
  if (!Array.isArray(rawGroups)) {
    throw new Error(`${CODEX_HOOKS_REL_PATH} structural conflict: hooks.${eventName} must be an array.`);
  }

  const desiredMatcher = "matcher" in spec ? spec.matcher : undefined;
  let keptOne = false;
  let changed = false;
  const mergedGroups: CodexHookGroup[] = [];

  for (let i = 0; i < rawGroups.length; i += 1) {
    const rawGroup = rawGroups[i];
    if (!isPlainObject(rawGroup)) {
      throw new Error(`${CODEX_HOOKS_REL_PATH} structural conflict: hooks.${eventName}[${i}] must be an object.`);
    }
    if (!Array.isArray(rawGroup.hooks)) {
      throw new Error(
        `${CODEX_HOOKS_REL_PATH} structural conflict: hooks.${eventName}[${i}].hooks must be an array.`,
      );
    }

    const rawHandlers = rawGroup.hooks;
    const tlxIndexes: number[] = [];
    for (let j = 0; j < rawHandlers.length; j += 1) {
      const rawHandler = rawHandlers[j];
      if (!isPlainObject(rawHandler)) {
        throw new Error(
          `${CODEX_HOOKS_REL_PATH} structural conflict: hooks.${eventName}[${i}].hooks[${j}] must be an object.`,
        );
      }
      if (isTlxCodexHookHandler(rawHandler)) {
        tlxIndexes.push(j);
      }
    }

    if (tlxIndexes.length === 0) {
      mergedGroups.push(rawGroup);
      continue;
    }

    const hasUserHandlers = tlxIndexes.length < rawHandlers.length;
    const matcherMatches =
      desiredMatcher !== undefined ? rawGroup.matcher === desiredMatcher : rawGroup.matcher === undefined;
    const canHostHere = !keptOne && (matcherMatches || !hasUserHandlers);

    const nextHandlers: CodexHookHandler[] = [];
    let groupChanged = false;
    for (let j = 0; j < rawHandlers.length; j += 1) {
      const handler = rawHandlers[j] as CodexHookHandler;
      if (!isTlxCodexHookHandler(handler)) {
        nextHandlers.push(handler);
        continue;
      }
      if (canHostHere && !keptOne) {
        keptOne = true;
        if (isMatchingHandler(handler)) {
          nextHandlers.push(handler);
        } else {
          nextHandlers.push({ ...handler, ...createDesiredHandler() });
          groupChanged = true;
        }
      } else {
        // Drop duplicate TLX handler or move TLX handler out of a mismatched shared user group.
        groupChanged = true;
      }
    }

    if (nextHandlers.length === 0) {
      changed = true;
      continue;
    }

    if (canHostHere && !matcherMatches) {
      const nextGroup: CodexHookGroup = { ...rawGroup, hooks: nextHandlers };
      if (desiredMatcher !== undefined) {
        nextGroup.matcher = desiredMatcher;
      } else {
        delete nextGroup.matcher;
      }
      mergedGroups.push(nextGroup);
      changed = true;
    } else if (groupChanged) {
      mergedGroups.push({ ...rawGroup, hooks: nextHandlers });
      changed = true;
    } else {
      mergedGroups.push(rawGroup);
    }
  }

  if (!keptOne) {
    mergedGroups.push(createDesiredGroup(spec));
    changed = true;
  }

  return { groups: mergedGroups, changed };
}

export function prepareCodexHooksMerge(repoRoot: string): CodexHooksMergePlan {
  const absPath = path.join(repoRoot, CODEX_HOOKS_REL_PATH);
  if (!fs.existsSync(absPath)) {
    const doc = {
      hooks: {
        UserPromptSubmit: [createDesiredGroup(CODEX_HOOK_EVENTS[0])],
        PreToolUse: [createDesiredGroup(CODEX_HOOK_EVENTS[1])],
        Stop: [createDesiredGroup(CODEX_HOOK_EVENTS[2])],
      },
    };
    return {
      relPath: CODEX_HOOKS_REL_PATH,
      absPath,
      status: "created",
      content: JSON.stringify(doc, null, 2) + "\n",
    };
  }

  const rawText = fs.readFileSync(absPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${CODEX_HOOKS_REL_PATH} exists but is not valid JSON (${detail}). Original file was preserved.`,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`${CODEX_HOOKS_REL_PATH} structural conflict: root must be a JSON object. Original file was preserved.`);
  }

  const hasHooksObj = Object.prototype.hasOwnProperty.call(parsed, "hooks");
  if (hasHooksObj && !isPlainObject(parsed.hooks)) {
    throw new Error(
      `${CODEX_HOOKS_REL_PATH} structural conflict: top-level "hooks" must be an object. Original file was preserved.`,
    );
  }

  const nextHooks: Record<string, unknown> = hasHooksObj ? { ...(parsed.hooks as Record<string, unknown>) } : {};
  let anyChanged = !hasHooksObj;

  for (const spec of CODEX_HOOK_EVENTS) {
    const hasEvent = Object.prototype.hasOwnProperty.call(nextHooks, spec.name);
    const { groups, changed } = mergeEventGroups(
      spec.name,
      spec,
      hasEvent ? nextHooks[spec.name] : undefined,
    );
    nextHooks[spec.name] = groups;
    if (changed) anyChanged = true;
  }

  if (!anyChanged) {
    return {
      relPath: CODEX_HOOKS_REL_PATH,
      absPath,
      status: "unchanged",
      content: rawText,
    };
  }

  const mergedDoc = { ...parsed, hooks: nextHooks };
  return {
    relPath: CODEX_HOOKS_REL_PATH,
    absPath,
    status: "updated",
    content: JSON.stringify(mergedDoc, null, 2) + "\n",
  };
}

export function writeCodexHooksPlan(plan: CodexHooksMergePlan): void {
  if (plan.status === "unchanged") return;
  fs.mkdirSync(path.dirname(plan.absPath), { recursive: true });
  fs.writeFileSync(plan.absPath, plan.content, "utf8");
}

export function isCodexHooksConfigured(repoRoot: string): boolean {
  const parsed = readJson<unknown>(path.join(repoRoot, CODEX_HOOKS_REL_PATH));
  if (!isPlainObject(parsed) || !isPlainObject(parsed.hooks)) {
    return false;
  }
  for (const spec of CODEX_HOOK_EVENTS) {
    const groups = parsed.hooks[spec.name];
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      for (const handler of group.hooks) {
        if (isPlainObject(handler) && isTlxCodexHookHandler(handler)) {
          return true;
        }
      }
    }
  }
  return false;
}
