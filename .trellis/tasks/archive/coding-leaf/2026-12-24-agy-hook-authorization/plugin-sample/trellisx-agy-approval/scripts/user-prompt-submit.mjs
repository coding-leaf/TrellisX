import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function hasNoSymlinkChain(rootAbs, targetAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  let cur = rootAbs;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function findRepoCli(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    const cliAbs = path.join(cur, ".trellis", "bin", "cli.js");
    try {
      if (hasNoSymlinkChain(cur, cliAbs) && fs.lstatSync(cliAbs).isFile()) {
        return { repoRoot: cur, cliAbs };
      }
    } catch {
      // continue walking up
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function main() {
  let rawStdin = "";
  try {
    rawStdin = fs.readFileSync(0, "utf8");
  } catch {
    process.stdout.write("{}");
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawStdin || "{}");
  } catch {
    process.stdout.write("{}");
    return;
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    process.stdout.write("{}");
    return;
  }

  const rawCwd = typeof payload.cwd === "string" ? payload.cwd.trim() : "";
  if (!rawCwd) {
    process.stdout.write("{}");
    return;
  }

  const located = findRepoCli(rawCwd);
  if (!located) {
    process.stdout.write("{}");
    return;
  }

  const res = spawnSync(process.execPath, [located.cliAbs, "hook", "user-prompt-submit"], {
    cwd: located.repoRoot,
    input: rawStdin,
    encoding: "utf8",
    timeout: 10_000,
  });

  if (res.status === 0 && typeof res.stdout === "string") {
    const out = res.stdout.trim();
    if (out) {
      try {
        JSON.parse(out);
        process.stdout.write(out);
        return;
      } catch {
        // fall through to safe empty output
      }
    }
  }
  process.stdout.write("{}");
}

main();
