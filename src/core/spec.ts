import fs from "node:fs";
import path from "node:path";
import {
  commitExists,
  getChangedFilesSince,
  getFileLastCommit,
  getHeadCommit,
  getMergeBase,
  getWorkingTreeChangedFiles,
  isAncestor,
  isGitRepo,
} from "./git.js";
import { matchesAnyGlob, patternIntersectsTarget } from "./glob.js";
import { DIR_TRELLIS, readJson, relPosix, toPosix, writeJsonAtomic } from "./paths.js";

export interface SpecDoc {
  relPath: string;
  absPath: string;
  covers: string[];
  ignore: string[];
}

export interface SpecMatchResult {
  mode: "explicit" | "git-diff";
  targets: string[];
  matched: Array<{ spec: string; matchedBy: string[] }>;
  globalSpecs: string[];
}

export interface StaleSpecEntry {
  spec: string;
  baseCommit: string | null;
  note?: string;
  changedFiles: string[];
}

export interface SpecCheckResult {
  stale: StaleSpecEntry[];
  unmappedAreas: string[];
  checkedCount: number;
  globalSpecs: string[];
}

const ACK_REL_PATH = `${DIR_TRELLIS}/spec/.ack.json`;

const IGNORED_UNMAPPED_PREFIXES = [
  ".trellis/",
  ".agent/",
  ".agents/",
  ".codebuddy/",
  ".claude/",
  ".cursor/",
  ".git/",
  ".github/",
  "node_modules/",
  "dist/",
  "dist-test/",
  "build/",
  "out/",
  "coverage/",
];

const IGNORED_ROOT_EXTS = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".lock", ".gitignore"]);

export function parseSpecFrontmatter(content: string): { covers: string[]; ignore: string[] } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { covers: [], ignore: [] };

  const body = match[1];
  const result: { covers: string[]; ignore: string[] } = { covers: [], ignore: [] };
  let activeKey: "covers" | "ignore" | null = null;

  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const keyMatch = trimmed.match(/^(covers|ignore)\s*:\s*(.*)$/);
    if (keyMatch) {
      activeKey = keyMatch[1] as "covers" | "ignore";
      const rest = keyMatch[2].replace(/\s+#.*$/, "").trim();
      if (rest.startsWith("[") && rest.endsWith("]")) {
        const inner = rest.slice(1, -1).trim();
        if (inner) {
          for (const part of inner.split(",")) {
            const val = stripQuotes(part.trim());
            if (val) result[activeKey].push(val);
          }
        }
        activeKey = null;
      } else if (rest) {
        const val = stripQuotes(rest);
        if (val) result[activeKey].push(val);
        activeKey = null;
      }
      continue;
    }

    if (/^[a-zA-Z0-9_-]+\s*:/.test(trimmed)) {
      activeKey = null;
      continue;
    }

    if (activeKey && trimmed.startsWith("-")) {
      const item = stripQuotes(trimmed.slice(1).replace(/\s+#.*$/, "").trim());
      if (item) result[activeKey].push(item);
    }
  }

  return result;
}

function stripQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function walkMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      results.push(full);
    }
  }
  return results.sort();
}

export function discoverSpecs(repoRoot: string): SpecDoc[] {
  const specRoot = path.join(repoRoot, DIR_TRELLIS, "spec");
  const files = walkMarkdownFiles(specRoot);
  const docs: SpecDoc[] = [];

  for (const absPath of files) {
    const relPath = toPosix(path.relative(repoRoot, absPath));
    const content = fs.readFileSync(absPath, "utf8");
    const { covers, ignore } = parseSpecFrontmatter(content);
    const baseName = path.basename(absPath).toLowerCase();
    // Skip directory README.md unless it explicitly declares covers:
    if (baseName === "readme.md" && covers.length === 0) continue;
    docs.push({ relPath, absPath, covers, ignore });
  }
  return docs;
}

export function readAckMap(repoRoot: string): Record<string, string> {
  const raw = readJson<Record<string, unknown>>(path.join(repoRoot, ACK_REL_PATH));
  if (!raw || typeof raw !== "object") return {};
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.trim()) {
      clean[toPosix(k)] = v.trim();
    }
  }
  return clean;
}

export function writeAckMap(repoRoot: string, map: Record<string, string>): void {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(map).sort()) {
    sorted[key] = map[key];
  }
  writeJsonAtomic(path.join(repoRoot, ACK_REL_PATH), sorted);
}

export function resolveSpecBaseCommit(
  repoRoot: string,
  specRelPath: string,
  ackMap: Record<string, string>,
): { baseCommit: string | null; note?: string } {
  const specLast = getFileLastCommit(repoRoot, specRelPath);
  const acked = ackMap[specRelPath];

  if (!acked) {
    return { baseCommit: specLast };
  }

  if (!commitExists(repoRoot, acked)) {
    return {
      baseCommit: specLast,
      note: `acked commit ${acked.slice(0, 8)} missing (rebased/squashed); fell back to spec last commit`,
    };
  }

  if (!specLast) {
    return { baseCommit: acked };
  }

  if (specLast === acked) {
    return { baseCommit: acked };
  }

  if (isAncestor(repoRoot, specLast, acked)) {
    return { baseCommit: acked };
  }

  if (isAncestor(repoRoot, acked, specLast)) {
    return { baseCommit: specLast };
  }

  // Diverged histories: conservatively use merge-base so drift is never missed
  const mb = getMergeBase(repoRoot, specLast, acked);
  return {
    baseCommit: mb ?? specLast,
    note: `acked commit ${acked.slice(0, 8)} diverged from spec commit; used merge-base`,
  };
}

export function matchSpecs(repoRoot: string, explicitTargets?: string[]): SpecMatchResult {
  const specs = discoverSpecs(repoRoot);
  const globalSpecs = specs.filter((s) => s.covers.length === 0).map((s) => s.relPath);
  const scopedSpecs = specs.filter((s) => s.covers.length > 0);

  const hasExplicit = Boolean(explicitTargets && explicitTargets.length > 0);
  const mode: "explicit" | "git-diff" = hasExplicit ? "explicit" : "git-diff";

  let targets: string[];
  if (hasExplicit && explicitTargets) {
    targets = explicitTargets
      .map((raw) => {
        const trailingSlash = raw.endsWith("/") || raw.endsWith("\\");
        const rel = relPosix(repoRoot, raw) ?? toPosix(raw);
        return trailingSlash && rel && !rel.endsWith("/") ? `${rel}/` : rel;
      })
      .filter(Boolean);
  } else {
    targets = isGitRepo(repoRoot) ? getWorkingTreeChangedFiles(repoRoot) : [];
  }

  const matched: Array<{ spec: string; matchedBy: string[] }> = [];
  for (const spec of scopedSpecs) {
    const hits: string[] = [];
    for (const target of targets) {
      const clean = target.replace(/\/+$/, "");
      if (spec.ignore.length > 0 && matchesAnyGlob(clean, spec.ignore)) continue;
      let isDirHint = target.endsWith("/");
      if (!isDirHint) {
        try {
          const abs = path.join(repoRoot, clean);
          if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
            isDirHint = true;
          }
        } catch {
          // ignore
        }
      }
      if (spec.covers.some((pat) => patternIntersectsTarget(pat, target, isDirHint))) {
        hits.push(target);
      }
    }
    if (hits.length > 0) {
      matched.push({ spec: spec.relPath, matchedBy: hits });
    }
  }

  return { mode, targets, matched, globalSpecs };
}

function deriveModuleArea(relFile: string): string | null {
  const norm = toPosix(relFile);
  if (!norm) return null;
  for (const prefix of IGNORED_UNMAPPED_PREFIXES) {
    if (norm.startsWith(prefix)) return null;
  }
  const dir = path.posix.dirname(norm);
  if (dir === ".") {
    const ext = path.posix.extname(norm).toLowerCase();
    if (IGNORED_ROOT_EXTS.has(ext) || norm.startsWith(".")) return null;
    return norm;
  }
  return `${dir}/`;
}

export function checkSpecs(repoRoot: string): SpecCheckResult {
  const specs = discoverSpecs(repoRoot);
  const globalSpecs = specs.filter((s) => s.covers.length === 0).map((s) => s.relPath);
  const scopedSpecs = specs.filter((s) => s.covers.length > 0);
  const ackMap = readAckMap(repoRoot);
  const gitAvailable = isGitRepo(repoRoot);

  const stale: StaleSpecEntry[] = [];

  for (const spec of scopedSpecs) {
    const { baseCommit, note } = gitAvailable
      ? resolveSpecBaseCommit(repoRoot, spec.relPath, ackMap)
      : { baseCommit: null, note: "not a git repository" };

    const changed = gitAvailable ? getChangedFilesSince(repoRoot, baseCommit) : [];
    const hits = changed.filter((f) => {
      if (f === spec.relPath) return false;
      if (spec.ignore.length > 0 && matchesAnyGlob(f, spec.ignore)) return false;
      return matchesAnyGlob(f, spec.covers);
    });

    if (hits.length > 0) {
      stale.push({
        spec: spec.relPath,
        baseCommit,
        note,
        changedFiles: hits,
      });
    }
  }

  // Informational check for newly changed/added areas not covered by ANY scoped spec
  const unmappedSet = new Set<string>();
  if (gitAvailable) {
    const workingChanged = getWorkingTreeChangedFiles(repoRoot);
    for (const f of workingChanged) {
      const area = deriveModuleArea(f);
      if (!area) continue;
      const covered = scopedSpecs.some(
        (s) =>
          matchesAnyGlob(f, s.covers) && !(s.ignore.length > 0 && matchesAnyGlob(f, s.ignore)),
      );
      if (!covered) {
        unmappedSet.add(area);
      }
    }
  }

  return {
    stale,
    unmappedAreas: Array.from(unmappedSet).sort(),
    checkedCount: scopedSpecs.length,
    globalSpecs,
  };
}

export function ackSpec(repoRoot: string, specArg: string): { specRelPath: string; commit: string } {
  if (!isGitRepo(repoRoot)) {
    throw new Error("`tlx spec ack` requires a git repository with at least one commit.");
  }
  const head = getHeadCommit(repoRoot);
  if (!head) {
    throw new Error("No commits found in git repository (HEAD does not exist yet).");
  }

  const specs = discoverSpecs(repoRoot);
  const cleanArg = toPosix(specArg.trim());
  const prefixed = cleanArg.startsWith(`${DIR_TRELLIS}/spec/`) ? cleanArg : `${DIR_TRELLIS}/spec/${cleanArg}`;
  const found = specs.find((s) => s.relPath === cleanArg || s.relPath === prefixed);
  if (!found) {
    throw new Error(`Spec "${specArg}" not found under .trellis/spec/.`);
  }

  const ackMap = readAckMap(repoRoot);
  ackMap[found.relPath] = head;
  writeAckMap(repoRoot, ackMap);
  return { specRelPath: found.relPath, commit: head };
}
