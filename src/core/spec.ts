import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  getChangedFilesSince,
  getFileLastCommit,
  getWorkingTreeChangedFiles,
  isGitRepo,
  listTrackedAndUntrackedFiles,
  resolveGitCommit,
} from "./git.js";
import { isTargetIgnored, matchesAnyGlob, patternIntersectsTarget } from "./glob.js";
import { DIR_TRELLIS, readJson, relPosix, repoCliCommand, toPosix, writeJsonAtomic } from "./paths.js";

export interface SpecDoc {
  relPath: string;
  absPath: string;
  covers: string[];
  watch?: string[];
  ignore: string[];
}

export interface SpecAckEntry {
  specHash: string;
  files: Record<string, string>;
}

export interface SpecMatchResult {
  mode: "explicit" | "git-diff";
  baseCommit?: string | null;
  targets: string[];
  matched: Array<{ spec: string; matchedBy: string[] }>;
  globalSpecs: string[];
}

export interface StaleSpecEntry {
  spec: string;
  basis: "content-hash" | "git-fallback";
  baseCommit: string | null;
  note?: string;
  changedFiles: string[];
}

export interface UnackedSpecEntry {
  spec: string;
  reason: "missing-ack" | "spec-modified";
}

export interface SpecCheckResult {
  stale: StaleSpecEntry[];
  unacked: UnackedSpecEntry[];
  unmappedAreas: string[];
  checkedCount: number;
  routeOnlySpecs: string[];
  globalSpecs: string[];
}

const ACK_REL_PATH = `${DIR_TRELLIS}/spec/.ack.json`;

const IGNORED_UNMAPPED_PREFIXES = [
  ".trellis/",
  ".agent/",
  ".agents/",
  ".codebuddy/",
  ".codex/",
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

const NON_GIT_WALK_SKIP = new Set([".git", "node_modules", "dist", "dist-test", "build", "out", "coverage"]);

const IGNORED_ROOT_EXTS = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".lock", ".gitignore"]);

export function hashFileNormalized(absPath: string): string {
  const buf = fs.readFileSync(absPath);
  const probeLen = Math.min(buf.length, 8192);
  let isBinary = false;
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) {
      isBinary = true;
      break;
    }
  }
  const hasher = crypto.createHash("sha256");
  if (isBinary) {
    hasher.update(buf);
  } else {
    const normalized = buf.toString("utf8").replace(/\r\n/g, "\n");
    hasher.update(normalized, "utf8");
  }
  return hasher.digest("hex").slice(0, 32);
}

function splitInlineYamlArray(inner: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let braceDepth = 0;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        cur += inner[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1;
      cur += ch;
      continue;
    }
    if (ch === "," && braceDepth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

export function parseSpecFrontmatter(content: string): { covers: string[]; watch?: string[]; ignore: string[] } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { covers: [], ignore: [] };

  const body = match[1];
  const result: { covers: string[]; watch?: string[]; ignore: string[] } = { covers: [], ignore: [] };
  let activeKey: "covers" | "watch" | "ignore" | null = null;

  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const keyMatch = trimmed.match(/^(covers|watch|ignore)\s*:\s*(.*)$/);
    if (keyMatch) {
      activeKey = keyMatch[1] as "covers" | "watch" | "ignore";
      if (activeKey === "watch" && result.watch === undefined) {
        result.watch = [];
      }
      const targetList = activeKey === "watch" ? result.watch! : result[activeKey];
      const rest = keyMatch[2].replace(/\s+#.*$/, "").trim();
      if (rest.startsWith("[") && rest.endsWith("]")) {
        const inner = rest.slice(1, -1).trim();
        if (inner) {
          for (const part of splitInlineYamlArray(inner)) {
            const val = stripQuotes(part.trim());
            if (val) targetList.push(val);
          }
        }
        activeKey = null;
      } else if (rest) {
        const val = stripQuotes(rest);
        if (val) targetList.push(val);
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
      if (item) {
        const targetList = activeKey === "watch" ? (result.watch ??= []) : result[activeKey];
        targetList.push(item);
      }
    }
  }

  return result;
}

export function getEffectiveWatch(spec: Pick<SpecDoc, "covers" | "watch">): string[] {
  return spec.watch !== undefined ? spec.watch : spec.covers;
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

function walkRepoFilesFallback(repoRoot: string): string[] {
  const out: string[] = [];
  function visit(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (NON_GIT_WALK_SKIP.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(repoRoot, full));
      if (rel === ".trellis/.runtime" || rel.startsWith(".trellis/.runtime/")) continue;
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  }
  visit(repoRoot);
  return out.sort();
}

function listCandidateRepoFiles(repoRoot: string, gitAvailable: boolean): string[] {
  return gitAvailable ? listTrackedAndUntrackedFiles(repoRoot) : walkRepoFilesFallback(repoRoot);
}

function snapshotWatchedFiles(repoRoot: string, spec: SpecDoc, allRepoFiles: string[]): Record<string, string> {
  const watchPatterns = getEffectiveWatch(spec);
  const matched = allRepoFiles
    .filter((f) => {
      if (f === spec.relPath) return false;
      if (spec.ignore.length > 0 && matchesAnyGlob(f, spec.ignore)) return false;
      return matchesAnyGlob(f, watchPatterns);
    })
    .sort();

  const files: Record<string, string> = {};
  for (const f of matched) {
    const abs = path.join(repoRoot, f);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        files[f] = hashFileNormalized(abs);
      }
    } catch {
      // ignore transiently removed file
    }
  }
  return files;
}

export function discoverSpecs(repoRoot: string): SpecDoc[] {
  const specRoot = path.join(repoRoot, DIR_TRELLIS, "spec");
  const files = walkMarkdownFiles(specRoot);
  const docs: SpecDoc[] = [];

  for (const absPath of files) {
    const relPath = toPosix(path.relative(repoRoot, absPath));
    const content = fs.readFileSync(absPath, "utf8");
    const { covers, watch, ignore } = parseSpecFrontmatter(content);
    const baseName = path.basename(absPath).toLowerCase();
    if (baseName === "readme.md" && covers.length === 0 && (watch === undefined || watch.length === 0)) continue;
    docs.push(watch !== undefined ? { relPath, absPath, covers, watch, ignore } : { relPath, absPath, covers, ignore });
  }
  return docs;
}

export function readAckMap(repoRoot: string): Record<string, SpecAckEntry> {
  const raw = readJson<Record<string, unknown>>(path.join(repoRoot, ACK_REL_PATH));
  if (!raw || typeof raw !== "object") return {};
  const clean: Record<string, SpecAckEntry> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const obj = v as { specHash?: unknown; files?: unknown };
    if (typeof obj.specHash !== "string" || !obj.specHash.trim()) continue;
    if (!obj.files || typeof obj.files !== "object" || Array.isArray(obj.files)) continue;
    const files: Record<string, string> = {};
    for (const [fk, fv] of Object.entries(obj.files as Record<string, unknown>)) {
      if (typeof fv === "string" && fv.trim()) {
        files[toPosix(fk)] = fv.trim();
      }
    }
    clean[toPosix(k)] = { specHash: obj.specHash.trim(), files };
  }
  return clean;
}

export function writeAckMap(repoRoot: string, map: Record<string, SpecAckEntry>): void {
  const sorted: Record<string, SpecAckEntry> = {};
  for (const key of Object.keys(map).sort()) {
    const entry = map[key];
    const sortedFiles: Record<string, string> = {};
    for (const fk of Object.keys(entry.files).sort()) {
      sortedFiles[fk] = entry.files[fk];
    }
    sorted[key] = { specHash: entry.specHash, files: sortedFiles };
  }
  writeJsonAtomic(path.join(repoRoot, ACK_REL_PATH), sorted);
}

export function matchSpecs(
  repoRoot: string,
  explicitTargets?: string[],
  options: { baseCommit?: string | null } = {},
): SpecMatchResult {
  const specs = discoverSpecs(repoRoot);
  const hasExplicit = Boolean(explicitTargets && explicitTargets.length > 0);
  const mode: "explicit" | "git-diff" = hasExplicit ? "explicit" : "git-diff";

  if (specs.length === 0) {
    const targets =
      hasExplicit && explicitTargets
        ? explicitTargets
            .map((raw) => {
              const trailingSlash = raw.endsWith("/") || raw.endsWith("\\");
              const rel = relPosix(repoRoot, raw) ?? toPosix(raw);
              return trailingSlash && rel && !rel.endsWith("/") ? `${rel}/` : rel;
            })
            .filter(Boolean)
        : [];
    return { mode, baseCommit: options.baseCommit ?? null, targets, matched: [], globalSpecs: [] };
  }

  const globalSpecs = specs.filter((s) => s.covers.length === 0).map((s) => s.relPath);
  const scopedSpecs = specs.filter((s) => s.covers.length > 0);

  let targets: string[];
  if (hasExplicit && explicitTargets) {
    targets = explicitTargets
      .map((raw) => {
        const trailingSlash = raw.endsWith("/") || raw.endsWith("\\");
        const rel = relPosix(repoRoot, raw) ?? toPosix(raw);
        return trailingSlash && rel && !rel.endsWith("/") ? `${rel}/` : rel;
      })
      .filter(Boolean);
  } else if (isGitRepo(repoRoot)) {
    targets = options.baseCommit
      ? getChangedFilesSince(repoRoot, options.baseCommit)
      : getWorkingTreeChangedFiles(repoRoot);
  } else {
    targets = [];
  }

  const matched: Array<{ spec: string; matchedBy: string[] }> = [];
  for (const spec of scopedSpecs) {
    const hits: string[] = [];
    for (const target of targets) {
      const clean = target.replace(/\/+$/, "");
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
      if (isTargetIgnored(target, isDirHint, spec.ignore)) continue;
      if (spec.covers.some((pat) => patternIntersectsTarget(pat, target, isDirHint))) {
        hits.push(target);
      }
    }
    if (hits.length > 0) {
      matched.push({ spec: spec.relPath, matchedBy: hits });
    }
  }

  return { mode, baseCommit: options.baseCommit ?? null, targets, matched, globalSpecs };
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

function collectUncoveredAreas(changedFiles: string[], scopedSpecs: SpecDoc[]): string[] {
  const unmappedSet = new Set<string>();
  for (const f of changedFiles) {
    const area = deriveModuleArea(f);
    if (!area) continue;
    const covered = scopedSpecs.some(
      (s) => matchesAnyGlob(f, s.covers) && !(s.ignore.length > 0 && matchesAnyGlob(f, s.ignore)),
    );
    if (!covered) {
      unmappedSet.add(area);
    }
  }
  return Array.from(unmappedSet).sort();
}

export function findArchiveSpecTipAreas(repoRoot: string, baseCommit?: string | null): string[] {
  try {
    if (!isGitRepo(repoRoot)) return [];
    const resolvedBase = baseCommit ? resolveGitCommit(repoRoot, baseCommit) : null;
    const changed = resolvedBase
      ? getChangedFilesSince(repoRoot, resolvedBase)
      : getWorkingTreeChangedFiles(repoRoot);
    if (changed.length === 0) return [];

    const specs = discoverSpecs(repoRoot);
    const scopedSpecs = specs.filter((s) => s.covers.length > 0);
    const uncovered = collectUncoveredAreas(changed, scopedSpecs);
    if (scopedSpecs.length === 0) {
      return uncovered.length >= 2 ? uncovered : [];
    }
    return uncovered;
  } catch {
    return [];
  }
}

function diffFileHashMaps(prev: Record<string, string>, curr: Record<string, string>): string[] {
  const changed = new Set<string>();
  for (const [f, h] of Object.entries(curr)) {
    if (prev[f] !== h) changed.add(f);
  }
  for (const f of Object.keys(prev)) {
    if (!(f in curr)) changed.add(f);
  }
  return Array.from(changed).sort();
}

export function checkSpecs(repoRoot: string, options: { baseCommit?: string | null } = {}): SpecCheckResult {
  const specs = discoverSpecs(repoRoot);
  if (specs.length === 0) {
    return {
      stale: [],
      unacked: [],
      unmappedAreas: [],
      checkedCount: 0,
      routeOnlySpecs: [],
      globalSpecs: [],
    };
  }
  const globalSpecs = specs
    .filter((s) => s.covers.length === 0 && getEffectiveWatch(s).length === 0)
    .map((s) => s.relPath);
  const scopedSpecs = specs.filter((s) => s.covers.length > 0);
  const watchedSpecs = specs.filter((s) => getEffectiveWatch(s).length > 0);
  const routeOnlySpecs = specs
    .filter((s) => s.covers.length > 0 && getEffectiveWatch(s).length === 0)
    .map((s) => s.relPath);
  const ackMap = readAckMap(repoRoot);
  const gitAvailable = isGitRepo(repoRoot);
  const allRepoFiles = listCandidateRepoFiles(repoRoot, gitAvailable);

  const stale: StaleSpecEntry[] = [];
  const unacked: UnackedSpecEntry[] = [];

  for (const spec of watchedSpecs) {
    const watchPatterns = getEffectiveWatch(spec);
    const currentSpecHash = hashFileNormalized(spec.absPath);
    const ack = ackMap[spec.relPath];

    if (ack && ack.specHash === currentSpecHash) {
      const currentFiles = snapshotWatchedFiles(repoRoot, spec, allRepoFiles);
      const changedFiles = diffFileHashMaps(ack.files, currentFiles);
      if (changedFiles.length > 0) {
        stale.push({
          spec: spec.relPath,
          basis: "content-hash",
          baseCommit: null,
          changedFiles,
        });
      }
      continue;
    }

    // No ack yet OR Spec itself was edited since last ack -> record as unacked (strict mode fails on this
    // so shallow CI clones cannot silently miss staleness), and keep git-fallback for non-strict local hints.
    unacked.push({
      spec: spec.relPath,
      reason: ack ? "spec-modified" : "missing-ack",
    });
    const note = ack ? "spec edited since last ack; fell back to spec last git commit" : undefined;
    if (!gitAvailable) {
      if (ack) {
        const currentFiles = snapshotWatchedFiles(repoRoot, spec, allRepoFiles);
        const changedFiles = diffFileHashMaps(ack.files, currentFiles);
        if (changedFiles.length > 0) {
          stale.push({
            spec: spec.relPath,
            basis: "content-hash",
            baseCommit: null,
            note: "spec edited since last ack (non-git repo)",
            changedFiles,
          });
        }
      }
      continue;
    }

    const specLast = getFileLastCommit(repoRoot, spec.relPath);
    const changed = getChangedFilesSince(repoRoot, specLast);
    const hits = changed.filter((f) => {
      if (f === spec.relPath) return false;
      if (spec.ignore.length > 0 && matchesAnyGlob(f, spec.ignore)) return false;
      return matchesAnyGlob(f, watchPatterns);
    });

    if (hits.length > 0) {
      stale.push({
        spec: spec.relPath,
        basis: "git-fallback",
        baseCommit: specLast,
        note,
        changedFiles: hits,
      });
    }
  }

  let unmappedAreas: string[] = [];
  if (gitAvailable) {
    const recentChanged = options.baseCommit
      ? getChangedFilesSince(repoRoot, options.baseCommit)
      : getWorkingTreeChangedFiles(repoRoot);
    unmappedAreas = collectUncoveredAreas(recentChanged, scopedSpecs);
  }

  return {
    stale,
    unacked,
    unmappedAreas,
    checkedCount: watchedSpecs.length,
    routeOnlySpecs,
    globalSpecs,
  };
}

export interface AckSpecResult {
  specRelPath: string;
  specHash: string;
  fileCount: number;
}

export interface AckSpecsOptions {
  requireSpecChanged?: boolean;
}

export function ackSpecs(
  repoRoot: string,
  specArgs: string[],
  options: AckSpecsOptions = {},
): AckSpecResult[] {
  if (specArgs.length === 0) {
    throw new Error(`Usage: ${repoCliCommand(repoRoot)} spec ack <spec-path> [spec-path...]`);
  }

  const specs = discoverSpecs(repoRoot);
  const resolvedSpecs: SpecDoc[] = [];
  const seen = new Set<string>();

  for (const specArg of specArgs) {
    const cleanArg = toPosix(specArg.trim());
    const prefixed = cleanArg.startsWith(`${DIR_TRELLIS}/spec/`) ? cleanArg : `${DIR_TRELLIS}/spec/${cleanArg}`;
    const found = specs.find((s) => s.relPath === cleanArg || s.relPath === prefixed);
    if (!found) {
      throw new Error(`Spec "${specArg}" not found under .trellis/spec/.`);
    }
    const watchPatterns = getEffectiveWatch(found);
    if (watchPatterns.length === 0) {
      if (found.covers.length > 0) {
        throw new Error(
          `Spec "${found.relPath}" has watch: [] (route-only spec does not participate in staleness checks or ack).`,
        );
      }
      throw new Error(`Spec "${found.relPath}" has no covers:/watch: frontmatter (global cross-cutting specs do not need ack).`);
    }
    if (!seen.has(found.relPath)) {
      seen.add(found.relPath);
      resolvedSpecs.push(found);
    }
  }

  const gitAvailable = isGitRepo(repoRoot);
  const allRepoFiles = listCandidateRepoFiles(repoRoot, gitAvailable);
  const watchedRelSet = new Set(specs.filter((s) => getEffectiveWatch(s).length > 0).map((s) => s.relPath));
  const ackMap = readAckMap(repoRoot);

  const pendingSnapshots: Array<{ found: SpecDoc; specHash: string; files: Record<string, string> }> = [];
  const unchangedStaleSpecs: Array<{ spec: string; changedFiles: string[] }> = [];

  for (const found of resolvedSpecs) {
    const specHash = hashFileNormalized(found.absPath);
    const files = snapshotWatchedFiles(repoRoot, found, allRepoFiles);
    if (options.requireSpecChanged) {
      const existingAck = ackMap[found.relPath];
      if (existingAck && existingAck.specHash === specHash) {
        const changedFiles = diffFileHashMaps(existingAck.files, files);
        if (changedFiles.length > 0) {
          unchangedStaleSpecs.push({ spec: found.relPath, changedFiles });
        }
      }
    }
    pendingSnapshots.push({ found, specHash, files });
  }

  if (unchangedStaleSpecs.length > 0) {
    const details = unchangedStaleSpecs
      .map((item) => `${item.spec} (changed: ${item.changedFiles.join(", ")})`)
      .join("; ");
    throw new Error(
      `Blocked silent ack in bridged agent session: ${details} is stale while the Spec text itself is unchanged since the last ack. ` +
        `Report how these code changes affect external contracts or gotchas to the user; if this is a pure refactor with no contract impact, let the user acknowledge it from a standalone terminal.`,
    );
  }

  for (const key of Object.keys(ackMap)) {
    if (!watchedRelSet.has(key)) {
      delete ackMap[key];
    }
  }

  const results: AckSpecResult[] = [];
  for (const { found, specHash, files } of pendingSnapshots) {
    ackMap[found.relPath] = { specHash, files };
    results.push({ specRelPath: found.relPath, specHash, fileCount: Object.keys(files).length });
  }

  writeAckMap(repoRoot, ackMap);
  return results;
}

export function ackSpec(repoRoot: string, specArg: string): AckSpecResult {
  return ackSpecs(repoRoot, [specArg])[0];
}
