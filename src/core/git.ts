import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { toPosix } from "./paths.js";

export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function runGit(cwd: string, args: string[]): GitResult {
  try {
    const stdout = execFileSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trimEnd(), stderr: "" };
  } catch (err: unknown) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout.trimEnd() : e.stdout?.toString("utf8").trimEnd() ?? "",
      stderr: typeof e.stderr === "string" ? e.stderr.trimEnd() : e.stderr?.toString("utf8").trimEnd() ?? "",
    };
  }
}

export function isGitRepo(cwd: string): boolean {
  return runGit(cwd, ["rev-parse", "--is-inside-work-tree"]).ok;
}

export function getGitRepoRoot(cwd: string): string | null {
  const res = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return res.ok && res.stdout.trim() ? path.resolve(res.stdout.trim()) : null;
}

export function getHeadCommit(cwd: string): string | null {
  const res = runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : null;
}

export function getMergeBase(cwd: string, refA: string, refB: string = "HEAD"): string | null {
  const res = runGit(cwd, ["merge-base", refA, refB]);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : null;
}

export function resolveGitCommit(cwd: string, ref: string): string | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  const res = runGit(cwd, ["rev-parse", "--verify", "--quiet", `${trimmed}^{commit}`]);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : null;
}

export function commitExists(cwd: string, ref: string): boolean {
  return resolveGitCommit(cwd, ref) !== null;
}

export function getFileLastCommit(cwd: string, relPath: string): string | null {
  const res = runGit(cwd, ["log", "-1", "--format=%H", "--", toPosix(relPath)]);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : null;
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => toPosix(line.trim()))
    .filter(Boolean);
}

/**
 * Lists all tracked + non-ignored untracked files that currently exist on disk (respects .gitignore).
 */
export function listTrackedAndUntrackedFiles(cwd: string): string[] {
  const res = runGit(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]);
  if (!res.ok) return [];
  const seen = new Set<string>();
  for (const rel of splitLines(res.stdout)) {
    try {
      const abs = path.join(cwd, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        seen.add(rel);
      }
    } catch {
      // ignore missing/deleted cached entry
    }
  }
  return Array.from(seen).sort();
}

export function getWorkingTreeChangedFiles(cwd: string): string[] {
  const files = new Set<string>();
  const head = getHeadCommit(cwd);
  if (head) {
    const diffHead = runGit(cwd, ["diff", "--name-only", "HEAD"]);
    if (diffHead.ok) {
      for (const f of splitLines(diffHead.stdout)) files.add(f);
    }
  } else {
    const unstaged = runGit(cwd, ["diff", "--name-only"]);
    if (unstaged.ok) {
      for (const f of splitLines(unstaged.stdout)) files.add(f);
    }
    const staged = runGit(cwd, ["diff", "--cached", "--name-only"]);
    if (staged.ok) {
      for (const f of splitLines(staged.stdout)) files.add(f);
    }
  }

  const untracked = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]);
  if (untracked.ok) {
    for (const f of splitLines(untracked.stdout)) files.add(f);
  }
  return Array.from(files).sort();
}

export function getChangedFilesSince(cwd: string, baseCommit: string | null): string[] {
  const files = new Set<string>(getWorkingTreeChangedFiles(cwd));
  const resolvedBase = baseCommit ? resolveGitCommit(cwd, baseCommit) : null;
  if (resolvedBase) {
    const head = getHeadCommit(cwd);
    if (head) {
      const effectiveBase = getMergeBase(cwd, resolvedBase, "HEAD") ?? resolvedBase;
      if (head !== effectiveBase) {
        const committed = runGit(cwd, ["diff", "--name-only", `${effectiveBase}..HEAD`]);
        if (committed.ok) {
          for (const f of splitLines(committed.stdout)) files.add(f);
        }
      }
    }
  }
  return Array.from(files).sort();
}

export function getUnifiedDiff(cwd: string, baseRef?: string): string {
  const commonFlags = ["--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "-U0"];
  if (baseRef) {
    const resolved = resolveGitCommit(cwd, baseRef);
    if (!resolved) {
      throw new Error(`Invalid git base ref "${baseRef}": not a valid commit in this repository.`);
    }
    const res = runGit(cwd, ["diff", ...commonFlags, resolved]);
    return res.ok ? res.stdout : "";
  }
  const head = getHeadCommit(cwd);
  if (head) {
    const res = runGit(cwd, ["diff", ...commonFlags, "HEAD"]);
    return res.ok ? res.stdout : "";
  }
  const staged = runGit(cwd, ["diff", "--cached", ...commonFlags]);
  const unstaged = runGit(cwd, ["diff", ...commonFlags]);
  return [staged.ok ? staged.stdout : "", unstaged.ok ? unstaged.stdout : ""].filter(Boolean).join("\n");
}
