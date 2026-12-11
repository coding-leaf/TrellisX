import fs from "node:fs";
import path from "node:path";
import { getHeadCommit, isGitRepo } from "./git.js";
import { DIR_TRELLIS, readJson, repoCliCommand, toPosix, writeJsonAtomic } from "./paths.js";
import {
  bindSessionToTask,
  readSessionState,
  resetSessionsForArchivedTask,
  resolveSessionId,
  sessionFilePath,
  writeSessionState,
  type SessionState,
} from "./session.js";
import { renderPlanTemplate } from "../templates/content.js";
import { resolveUser } from "./user.js";

export { readSessionState, resolveSessionId, sessionFilePath, writeSessionState, type SessionState };

export type TaskStatus = "planning" | "building" | "archived";

export interface TaskRecord {
  slug: string;
  dirName: string;
  title: string;
  owner?: string;
  status: TaskStatus;
  createdAt: string;
  baseCommit?: string | null;
  startedAt?: string;
  archivedAt?: string;
}

export interface ActiveTaskEntry {
  relDir: string;
  absDir: string;
  record: TaskRecord;
}

export interface ListTasksOptions {
  owner?: string;
  includeUnowned?: boolean;
}

export class AmbiguousTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmbiguousTaskError";
  }
}

export const PLAN_PLACEHOLDER_MARKER = "<!-- tlx:template-placeholder -->";

const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;

export function tasksRootDir(repoRoot: string): string {
  return path.join(repoRoot, DIR_TRELLIS, "tasks");
}

function formatDatePrefix(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function listActiveTasks(repoRoot: string, options: ListTasksOptions = {}): ActiveTaskEntry[] {
  const root = tasksRootDir(repoRoot);
  if (!fs.existsSync(root)) return [];

  const out: ActiveTaskEntry[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "archive" || entry.name.startsWith(".")) continue;
    const entryAbs = path.join(root, entry.name);
    const directRec = readJson<TaskRecord>(path.join(entryAbs, "task.json"));
    if (directRec && directRec.slug && directRec.status) {
      // Legacy flat layout: `.trellis/tasks/<YYYY-MM-DD>-<slug>/`
      if (directRec.status !== "archived") {
        out.push({
          relDir: toPosix(path.join(DIR_TRELLIS, "tasks", entry.name)),
          absDir: entryAbs,
          record: directRec,
        });
      }
      continue;
    }

    // Per-user layout: `.trellis/tasks/<owner>/<YYYY-MM-DD>-<slug>/`
    for (const child of fs.readdirSync(entryAbs, { withFileTypes: true })) {
      if (!child.isDirectory() || child.name.startsWith(".")) continue;
      const childAbs = path.join(entryAbs, child.name);
      const rec = readJson<TaskRecord>(path.join(childAbs, "task.json"));
      if (rec && rec.slug && rec.status && rec.status !== "archived") {
        out.push({
          relDir: toPosix(path.join(DIR_TRELLIS, "tasks", entry.name, child.name)),
          absDir: childAbs,
          record: rec.owner ? rec : { ...rec, owner: entry.name },
        });
      }
    }
  }

  const filtered = options.owner
    ? out.filter((item) => {
        if (item.record.owner === options.owner) return true;
        return Boolean(options.includeUnowned && !item.record.owner);
      })
    : out;

  return filtered.sort((a, b) => a.relDir.localeCompare(b.relDir));
}

function matchByOwnerQualified(all: ActiveTaskEntry[], clean: string): ActiveTaskEntry | null {
  const parts = clean.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const [ownerPart, taskPart] = parts;
  return (
    all.find(
      (t) =>
        t.record.owner === ownerPart &&
        (t.record.slug === taskPart || t.record.dirName === taskPart),
    ) ?? null
  );
}

export function resolveActiveTask(
  repoRoot: string,
  slugOrDir?: string,
  sessionId?: string,
  owner?: string,
  options: { ignoreEnvUser?: boolean } = {},
): ActiveTaskEntry | null {
  const all = listActiveTasks(repoRoot);
  if (slugOrDir) {
    const clean = toPosix(slugOrDir).replace(/\/+$/, "");

    // 1. Exact relDir match (e.g. `.trellis/tasks/alice/2026-12-11-fix-auth`)
    const exactRel = all.find((t) => t.relDir === clean);
    if (exactRel) return exactRel;

    // 2. Owner-qualified match (e.g. `alice/fix-auth` or `alice/2026-12-11-fix-auth`)
    const qualified = matchByOwnerQualified(all, clean);
    if (qualified) return qualified;

    // 3. Match by slug or dirName, preferring current/explicit owner (+ legacy unowned)
    const base = path.posix.basename(clean);
    const matchesSlugOrDir = (t: ActiveTaskEntry): boolean =>
      t.record.slug === clean ||
      t.record.dirName === clean ||
      t.record.slug === base ||
      t.record.dirName === base;

    const preferredOwner = owner
      ? resolveUser(repoRoot, owner).user
      : resolveUser(repoRoot, undefined, { ignoreEnv: options.ignoreEnvUser }).user;
    const ownMatches = all.filter(
      (t) => (t.record.owner === preferredOwner || !t.record.owner) && matchesSlugOrDir(t),
    );
    if (ownMatches.length === 1) return ownMatches[0];
    if (ownMatches.length > 1) {
      const exactOwn = ownMatches.find((t) => t.record.owner === preferredOwner);
      if (exactOwn) return exactOwn;
    }

    const anyMatches = all.filter(matchesSlugOrDir);
    if (anyMatches.length === 1) return anyMatches[0];
    if (anyMatches.length > 1) {
      const labels = anyMatches.map((t) => (t.record.owner ? `${t.record.owner}/${t.record.slug}` : t.relDir));
      throw new AmbiguousTaskError(
        `Ambiguous task "${slugOrDir}" matches multiple owners: ${labels.join(", ")}. Specify <owner>/<slug>.`,
      );
    }
    return null;
  }

  const sid = resolveSessionId(sessionId);
  const sess = readSessionState(repoRoot, sid);
  if (!sess.taskDir) return null;
  const norm = toPosix(sess.taskDir);
  const exact = all.find((t) => t.relDir === norm);
  if (exact) return exact;
  const baseMatches = all.filter((t) => t.record.dirName === path.posix.basename(norm));
  return baseMatches.length === 1 ? baseMatches[0] : null;
}

export function createTask(
  repoRoot: string,
  rawSlug: string,
  title?: string,
  sessionId?: string,
  owner?: string,
): ActiveTaskEntry {
  const slug = rawSlug.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw new Error(`Invalid slug "${rawSlug}". Use lowercase letters, digits, '-' or '_' (e.g. "fix-auth-timeout").`);
  }

  const effectiveOwner = resolveUser(repoRoot, owner).user;
  const existing = listActiveTasks(repoRoot, { owner: effectiveOwner, includeUnowned: true }).find(
    (t) => t.record.slug === slug,
  );
  if (existing) {
    const scope = existing.record.owner ? ` for user "${existing.record.owner}"` : " (legacy unowned task)";
    throw new Error(`Active task with slug "${slug}" already exists${scope} at ${existing.relDir}`);
  }

  const dirName = `${formatDatePrefix()}-${slug}`;
  const absDir = path.join(tasksRootDir(repoRoot), effectiveOwner, dirName);
  const relDir = toPosix(path.join(DIR_TRELLIS, "tasks", effectiveOwner, dirName));

  fs.mkdirSync(absDir, { recursive: true });
  const finalTitle = (title && title.trim()) || slug;
  const baseCommit = isGitRepo(repoRoot) ? getHeadCommit(repoRoot) : null;
  const record: TaskRecord = {
    slug,
    dirName,
    title: finalTitle,
    owner: effectiveOwner,
    status: "planning",
    createdAt: new Date().toISOString(),
    baseCommit,
  };

  writeJsonAtomic(path.join(absDir, "task.json"), record);
  fs.writeFileSync(path.join(absDir, "plan.md"), renderPlanTemplate(finalTitle), "utf8");

  bindSessionToTask(repoRoot, sessionId, relDir, slug, "create");

  return { relDir, absDir, record };
}

/**
 * Binds an existing active task to the current session for Handoff continuation.
 * Deliberately does NOT alter task.json (preserves status & startedAt) and clears
 * planWrittenTurn so a fresh session approving & running `task start` is not
 * blocked by a stale same-turn guard.
 */
export function useTask(
  repoRoot: string,
  slugOrDir: string,
  sessionId?: string,
  owner?: string,
): ActiveTaskEntry {
  const found = resolveActiveTask(repoRoot, slugOrDir, undefined, owner);
  if (!found) {
    throw new Error(
      `Active task "${slugOrDir}" not found under .trellis/tasks/. Run \`${repoCliCommand(repoRoot)} task list --all\` to inspect.`,
    );
  }

  bindSessionToTask(repoRoot, sessionId, found.relDir, found.record.slug, "use");

  return found;
}

export function isPlanPlaceholderUntouched(taskAbsDir: string): boolean {
  const planPath = path.join(taskAbsDir, "plan.md");
  if (!fs.existsSync(planPath)) return true;
  const lines = fs.readFileSync(planPath, "utf8").split(/\r?\n/);
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed === marker) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (!fenceChar && trimmed === PLAN_PLACEHOLDER_MARKER) {
      return true;
    }
  }
  return false;
}

export function startTask(
  repoRoot: string,
  slugOrDir?: string,
  options: { sessionId?: string; owner?: string } = {},
): ActiveTaskEntry {
  const found = resolveActiveTask(repoRoot, slugOrDir, options.sessionId, options.owner);
  if (!found) {
    const cli = repoCliCommand(repoRoot);
    throw new Error(
      slugOrDir
        ? `Task "${slugOrDir}" not found under .trellis/tasks/.`
        : `No active task in this session. Pass a slug or run \`${cli} task create <slug>\` / \`${cli} task use <slug>\` first.`,
    );
  }

  if (isPlanPlaceholderUntouched(found.absDir)) {
    throw new Error(
      `Cannot start "${found.record.slug}": ${found.relDir}/plan.md still contains the untouched template placeholder (${PLAN_PLACEHOLDER_MARKER}). Fill in plan.md, present it to the user, and remove the placeholder first.`,
    );
  }

  found.record.status = "building";
  if (!found.record.startedAt) {
    found.record.startedAt = new Date().toISOString();
  }
  writeJsonAtomic(path.join(found.absDir, "task.json"), found.record);

  bindSessionToTask(repoRoot, options.sessionId, found.relDir, found.record.slug, "start");

  return found;
}

function resolveArchiveDest(archiveRoot: string, baseDirName: string): { destName: string; destAbs: string } {
  let candidate = baseDirName;
  let suffix = 2;
  while (fs.existsSync(path.join(archiveRoot, candidate))) {
    candidate = `${baseDirName}-${suffix}`;
    suffix += 1;
  }
  return { destName: candidate, destAbs: path.join(archiveRoot, candidate) };
}

export function archiveTask(
  repoRoot: string,
  slugOrDir?: string,
  sessionId?: string,
  owner?: string,
): { archivedRelDir: string; indexRelPath: string; record: TaskRecord } {
  const found = resolveActiveTask(repoRoot, slugOrDir, sessionId, owner);
  if (!found) {
    throw new Error(
      slugOrDir
        ? `Task "${slugOrDir}" not found under .trellis/tasks/.`
        : "No active task in this session. Pass a slug to archive.",
    );
  }

  const archiveOwner = found.record.owner || resolveUser(repoRoot, owner).user;
  const archiveRoot = path.join(tasksRootDir(repoRoot), "archive", archiveOwner);
  fs.mkdirSync(archiveRoot, { recursive: true });

  const { destName, destAbs } = resolveArchiveDest(archiveRoot, found.record.dirName);

  // Move directory FIRST so an EPERM/EBUSY lock on Windows never leaves an active task corrupted as status=archived
  fs.renameSync(found.absDir, destAbs);

  found.record.owner = archiveOwner;
  found.record.status = "archived";
  found.record.archivedAt = new Date().toISOString();
  writeJsonAtomic(path.join(destAbs, "task.json"), found.record);

  // Append 1-line per-user index entry (prevents cross-developer merge conflicts)
  const indexAbs = path.join(archiveRoot, "index.md");
  const hasDelivery = fs.existsSync(path.join(destAbs, "delivery.md"));
  const docLink = hasDelivery ? `[delivery.md](${destName}/delivery.md)` : `[plan.md](${destName}/plan.md)`;
  const safeTitle = found.record.title.replace(/\|/g, "\\|");
  const dateStr = formatDatePrefix();
  const row = `| ${dateStr} | ${found.record.slug} | ${safeTitle} | ${docLink} |\n`;

  if (!fs.existsSync(indexAbs)) {
    const header =
      `# Archived Tasks Index (${archiveOwner})\n\n| Date | Slug | Title | Artifact |\n| :--- | :--- | :--- | :--- |\n`;
    fs.writeFileSync(indexAbs, header + row, "utf8");
  } else {
    fs.appendFileSync(indexAbs, row, "utf8");
  }

  // Clear any session pointers referencing the archived task
  resetSessionsForArchivedTask(repoRoot, found.relDir);

  return {
    archivedRelDir: toPosix(path.relative(repoRoot, destAbs)),
    indexRelPath: toPosix(path.relative(repoRoot, indexAbs)),
    record: found.record,
  };
}
