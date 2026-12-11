import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit } from "./git.js";
import { DIR_RUNTIME, DIR_TRELLIS } from "./paths.js";

export type UserResolutionSource = "flag" | "env" | "local" | "git" | "os" | "default";

export interface ResolvedUser {
  user: string;
  source: UserResolutionSource;
}

const RESERVED_USER_IDS = new Set(["archive"]);

export function sanitizeUserId(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  if (!cleaned || !/^[a-z0-9][a-z0-9_-]*$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export class InvalidUserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidUserError";
  }
}

export function normalizeEnvUserId(raw: string): string | null {
  const cleaned = sanitizeUserId(raw);
  if (!cleaned) return null;
  return RESERVED_USER_IDS.has(cleaned) ? `user-${cleaned}` : cleaned;
}

export function validateExplicitUserId(raw: string): string {
  const cleaned = sanitizeUserId(raw);
  if (!cleaned) {
    throw new InvalidUserError(
      `Invalid user "${raw}". Use ASCII letters, digits, '-' or '_' (e.g. "alice", "coding-leaf").`,
    );
  }
  if (RESERVED_USER_IDS.has(cleaned)) {
    throw new InvalidUserError(
      `User "${cleaned}" is reserved (conflicts with .trellis/tasks/archive/). Choose another name.`,
    );
  }
  return cleaned;
}

export function localUserFilePath(repoRoot: string): string {
  return path.join(repoRoot, DIR_TRELLIS, DIR_RUNTIME, "user");
}

export function readLocalUser(repoRoot: string): string | null {
  const fp = localUserFilePath(repoRoot);
  try {
    if (!fs.existsSync(fp)) return null;
    const raw = fs.readFileSync(fp, "utf8");
    return normalizeEnvUserId(raw);
  } catch {
    return null;
  }
}

export function setLocalUser(repoRoot: string, rawUser: string): string {
  const user = validateExplicitUserId(rawUser);
  const fp = localUserFilePath(repoRoot);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, user + "\n", "utf8");
  return user;
}

export function clearLocalUser(repoRoot: string): boolean {
  const fp = localUserFilePath(repoRoot);
  if (!fs.existsSync(fp)) return false;
  fs.rmSync(fp, { force: true });
  return true;
}

export function resolveUser(
  repoRoot: string,
  explicit?: string,
  options: { ignoreEnv?: boolean } = {},
): ResolvedUser {
  if (typeof explicit === "string" && explicit.trim()) {
    return { user: validateExplicitUserId(explicit), source: "flag" };
  }

  if (!options.ignoreEnv) {
    const envRaw = process.env.TLX_USER;
    if (typeof envRaw === "string" && envRaw.trim()) {
      const envUser = normalizeEnvUserId(envRaw);
      if (envUser) return { user: envUser, source: "env" };
    }
  }

  const localUser = readLocalUser(repoRoot);
  if (localUser) {
    return { user: localUser, source: "local" };
  }

  const gitName = runGit(repoRoot, ["config", "user.name"]);
  if (gitName.ok && gitName.stdout.trim()) {
    const fromName = normalizeEnvUserId(gitName.stdout);
    if (fromName) return { user: fromName, source: "git" };
  }

  const gitEmail = runGit(repoRoot, ["config", "user.email"]);
  if (gitEmail.ok && gitEmail.stdout.trim()) {
    const localPart = gitEmail.stdout.trim().split("@")[0] ?? "";
    const fromEmail = normalizeEnvUserId(localPart);
    if (fromEmail) return { user: fromEmail, source: "git" };
  }

  try {
    const osUser = normalizeEnvUserId(os.userInfo().username);
    if (osUser) return { user: osUser, source: "os" };
  } catch {
    // ignore environments without userInfo
  }

  return { user: "default", source: "default" };
}
