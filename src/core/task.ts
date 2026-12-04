import fs from "node:fs";
import path from "node:path";
import { getHeadCommit, isGitRepo } from "./git.js";
import { DIR_TRELLIS, readJson, toPosix, writeJsonAtomic } from "./paths.js";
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

export { readSessionState, resolveSessionId, sessionFilePath, writeSessionState, type SessionState };

export type TaskStatus = "planning" | "building" | "archived";

export interface TaskRecord {
  slug: string;
  dirName: string;
  title: string;
  status: TaskStatus;
  createdAt: string;
  baseCommit?: string | null;
  startedAt?: string;
  archivedAt?: string;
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

export function listActiveTasks(repoRoot: string): Array<{ relDir: string; absDir: string; record: TaskRecord }> {
  const root = tasksRootDir(repoRoot);
  if (!fs.existsSync(root)) return [];

  const out: Array<{ relDir: string; absDir: string; record: TaskRecord }> = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "archive" || entry.name.startsWith(".")) continue;
    const absDir = path.join(root, entry.name);
    const rec = readJson<TaskRecord>(path.join(absDir, "task.json"));
    if (rec && rec.slug && rec.status && rec.status !== "archived") {
      out.push({
        relDir: toPosix(path.join(DIR_TRELLIS, "tasks", entry.name)),
        absDir,
        record: rec,
      });
    }
  }
  return out.sort((a, b) => a.record.dirName.localeCompare(b.record.dirName));
}

export function resolveActiveTask(
  repoRoot: string,
  slugOrDir?: string,
  sessionId?: string,
): { relDir: string; absDir: string; record: TaskRecord } | null {
  const all = listActiveTasks(repoRoot);
  if (slugOrDir) {
    const clean = toPosix(slugOrDir).replace(/\/+$/, "");
    const base = path.posix.basename(clean);
    return (
      all.find(
        (t) =>
          t.record.slug === clean ||
          t.record.dirName === clean ||
          t.relDir === clean ||
          t.record.dirName === base ||
          t.record.slug === base,
      ) ?? null
    );
  }

  const sid = resolveSessionId(sessionId);
  const sess = readSessionState(repoRoot, sid);
  if (!sess.taskDir) return null;
  const norm = toPosix(sess.taskDir);
  return all.find((t) => t.relDir === norm || t.record.dirName === path.posix.basename(norm)) ?? null;
}

export function createTask(
  repoRoot: string,
  rawSlug: string,
  title?: string,
  sessionId?: string,
): { relDir: string; absDir: string; record: TaskRecord } {
  const slug = rawSlug.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw new Error(`Invalid slug "${rawSlug}". Use lowercase letters, digits, '-' or '_' (e.g. "fix-auth-timeout").`);
  }

  const existing = listActiveTasks(repoRoot).find((t) => t.record.slug === slug);
  if (existing) {
    throw new Error(`Active task with slug "${slug}" already exists at ${existing.relDir}`);
  }

  const dirName = `${formatDatePrefix()}-${slug}`;
  const absDir = path.join(tasksRootDir(repoRoot), dirName);
  const relDir = toPosix(path.join(DIR_TRELLIS, "tasks", dirName));

  fs.mkdirSync(absDir, { recursive: true });
  const finalTitle = (title && title.trim()) || slug;
  const baseCommit = isGitRepo(repoRoot) ? getHeadCommit(repoRoot) : null;
  const record: TaskRecord = {
    slug,
    dirName,
    title: finalTitle,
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
 * planWrittenTurn so a fresh session approving & running `tlx task start` is not
 * blocked by a stale same-turn guard.
 */
export function useTask(
  repoRoot: string,
  slugOrDir: string,
  sessionId?: string,
): { relDir: string; absDir: string; record: TaskRecord } {
  const found = resolveActiveTask(repoRoot, slugOrDir);
  if (!found) {
    throw new Error(`Active task "${slugOrDir}" not found under .trellis/tasks/. Run \`tlx task list\` to inspect.`);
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
  options: { sessionId?: string } = {},
): { relDir: string; absDir: string; record: TaskRecord } {
  const found = resolveActiveTask(repoRoot, slugOrDir, options.sessionId);
  if (!found) {
    throw new Error(
      slugOrDir
        ? `Task "${slugOrDir}" not found under .trellis/tasks/.`
        : "No active task in this session. Pass a slug or run `tlx task create <slug>` / `tlx task use <slug>` first.",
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
): { archivedRelDir: string; indexRelPath: string; record: TaskRecord } {
  const found = resolveActiveTask(repoRoot, slugOrDir, sessionId);
  if (!found) {
    throw new Error(
      slugOrDir
        ? `Task "${slugOrDir}" not found under .trellis/tasks/.`
        : "No active task in this session. Pass a slug to archive.",
    );
  }

  const archiveRoot = path.join(tasksRootDir(repoRoot), "archive");
  fs.mkdirSync(archiveRoot, { recursive: true });

  const { destName, destAbs } = resolveArchiveDest(archiveRoot, found.record.dirName);

  // Move directory FIRST so an EPERM/EBUSY lock on Windows never leaves an active task corrupted as status=archived
  fs.renameSync(found.absDir, destAbs);

  found.record.status = "archived";
  found.record.archivedAt = new Date().toISOString();
  writeJsonAtomic(path.join(destAbs, "task.json"), found.record);

  // Append 1-line index entry (zero AI token cost, easy team/history lookup)
  const indexAbs = path.join(archiveRoot, "index.md");
  const hasDelivery = fs.existsSync(path.join(destAbs, "delivery.md"));
  const docLink = hasDelivery ? `[delivery.md](${destName}/delivery.md)` : `[plan.md](${destName}/plan.md)`;
  const safeTitle = found.record.title.replace(/\|/g, "\\|");
  const dateStr = formatDatePrefix();
  const row = `| ${dateStr} | ${found.record.slug} | ${safeTitle} | ${docLink} |\n`;

  if (!fs.existsSync(indexAbs)) {
    const header =
      "# Archived Tasks Index\n\n| Date | Slug | Title | Artifact |\n| :--- | :--- | :--- | :--- |\n";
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
