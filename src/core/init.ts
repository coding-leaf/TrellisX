import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CORE_SKILLS,
  TEMPLATE_AGENTS_MD,
  TEMPLATE_AGY_HOOKS_JSON,
  TEMPLATE_TRELLIS_GITIGNORE,
} from "../templates/content.js";
import { prepareCodexHooksMerge, writeCodexHooksPlan } from "./codex-hooks.js";
import { DIR_TRELLIS, readJson, toPosix } from "./paths.js";

export interface InitOptions {
  force?: boolean;
  minimal?: boolean;
  hooks?: boolean;
  codexHooks?: boolean;
  binOnly?: boolean;
}

export interface InitResult {
  created: string[];
  skipped: string[];
  warnings: string[];
  hooksPath: string | null;
  codexHooksPath: string | null;
}

const BIN_PACKAGE_JSON = '{\n  "type": "module"\n}\n';

function normalizeComparePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function resolveRuntimeSourceDir(): string | null {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.resolve(here, "..");
    if (fs.existsSync(path.join(candidate, "cli.js"))) {
      return candidate;
    }
  } catch {
    // ignore
  }
  return null;
}

function copyRuntimeJsTree(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcAbs = path.join(srcDir, entry.name);
    const destAbs = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name.startsWith(".")) continue;
      copyRuntimeJsTree(srcAbs, destAbs);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      fs.copyFileSync(srcAbs, destAbs);
    }
  }
}

function embedStandaloneRuntime(
  repoRoot: string,
  force: boolean,
  created: string[],
  skipped: string[],
  warnings: string[],
): void {
  const destRoot = path.join(repoRoot, DIR_TRELLIS, "bin");
  const destLabel = `${DIR_TRELLIS}/bin/`;
  const sourceRoot = resolveRuntimeSourceDir();
  if (!sourceRoot) {
    warnings.push("Could not locate compiled TrellisX runtime to embed into .trellis/bin/.");
    return;
  }

  if (normalizeComparePath(sourceRoot) === normalizeComparePath(destRoot)) {
    skipped.push(destLabel);
    return;
  }

  const cliDest = path.join(destRoot, "cli.js");
  const pkgDest = path.join(destRoot, "package.json");
  if (fs.existsSync(cliDest) && !force) {
    if (!fs.existsSync(pkgDest)) {
      fs.writeFileSync(pkgDest, BIN_PACKAGE_JSON, "utf8");
    }
    skipped.push(destLabel);
    return;
  }

  if (force && fs.existsSync(destRoot)) {
    fs.rmSync(destRoot, { recursive: true, force: true });
  }
  copyRuntimeJsTree(sourceRoot, destRoot);
  fs.writeFileSync(pkgDest, BIN_PACKAGE_JSON, "utf8");
  created.push(destLabel);
}

function writeIfMissingOrForce(
  repoRoot: string,
  relPath: string,
  content: string,
  force: boolean,
  created: string[],
  skipped: string[],
): void {
  const abs = path.join(repoRoot, relPath);
  if (fs.existsSync(abs) && !force) {
    skipped.push(toPosix(relPath));
    return;
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  created.push(toPosix(relPath));
}

export function initProject(repoRoot: string, options: InitOptions = {}): InitResult {
  const force = Boolean(options.force);
  const minimal = Boolean(options.minimal);
  const hooks = Boolean(options.hooks);
  const codexHooks = Boolean(options.codexHooks);
  const binOnly = Boolean(options.binOnly);
  if (minimal && (hooks || binOnly)) {
    throw new Error("--minimal cannot be combined with --hooks or --bin-only.");
  }
  if (minimal && codexHooks) {
    throw new Error("--minimal cannot be combined with --codex-hooks.");
  }
  if (binOnly && hooks) {
    throw new Error("--bin-only cannot be combined with --hooks.");
  }
  if (binOnly && codexHooks) {
    throw new Error("--bin-only cannot be combined with --codex-hooks.");
  }
  const created: string[] = [];
  const skipped: string[] = [];
  const warnings: string[] = [];

  if (binOnly) {
    embedStandaloneRuntime(repoRoot, true, created, skipped, warnings);
    return {
      created,
      skipped,
      warnings,
      hooksPath: null,
      codexHooksPath: null,
    };
  }

  // Validate any existing .codex/hooks.json before mutating repo files so malformed configs fail cleanly.
  const codexPlan = codexHooks ? prepareCodexHooksMerge(repoRoot) : null;

  // AGENTS.md is user-owned project guidance: create when missing, never clobber on --force.
  writeIfMissingOrForce(repoRoot, "AGENTS.md", TEMPLATE_AGENTS_MD, false, created, skipped);
  writeIfMissingOrForce(
    repoRoot,
    `${DIR_TRELLIS}/.gitignore`,
    TEMPLATE_TRELLIS_GITIGNORE,
    force,
    created,
    skipped,
  );

  if (minimal) {
    return {
      created,
      skipped,
      warnings,
      hooksPath: null,
      codexHooksPath: null,
    };
  }

  embedStandaloneRuntime(repoRoot, force, created, skipped, warnings);
  fs.mkdirSync(path.join(repoRoot, DIR_TRELLIS, "tasks"), { recursive: true });

  for (const [skillName, skillBody] of Object.entries(CORE_SKILLS)) {
    writeIfMissingOrForce(
      repoRoot,
      `.agents/skills/${skillName}/SKILL.md`,
      skillBody,
      force,
      created,
      skipped,
    );
  }

  // Default to plural `.agents/hooks.json`; for legacy repos that only have `.agent/hooks.json`,
  // merge in-place to avoid registering duplicate hooks.
  const pluralHooksRel = ".agents/hooks.json";
  const legacyHooksRel = ".agent/hooks.json";
  const pluralHooksAbs = path.join(repoRoot, pluralHooksRel);
  const legacyHooksAbs = path.join(repoRoot, legacyHooksRel);
  const hasPluralHooks = fs.existsSync(pluralHooksAbs);
  const hasLegacyHooks = fs.existsSync(legacyHooksAbs);

  const hooksRel = !hasPluralHooks && hasLegacyHooks ? legacyHooksRel : pluralHooksRel;
  const hooksAbs = hooksRel === legacyHooksRel ? legacyHooksAbs : pluralHooksAbs;
  let hooksPath: string | null = null;

  if (!hooks) {
    if (force && (hasPluralHooks || hasLegacyHooks)) {
      const existing = readJson<Record<string, unknown>>(hooksAbs);
      if (existing && Object.prototype.hasOwnProperty.call(existing, "trellisx")) {
        if (hasPluralHooks && hasLegacyHooks) {
          warnings.push(
            `Both ${pluralHooksRel} and ${legacyHooksRel} exist — merged into ${pluralHooksRel}; remove ${legacyHooksRel} to avoid duplicate hooks.`,
          );
        }
        const tlxHookObj = JSON.parse(TEMPLATE_AGY_HOOKS_JSON) as Record<string, unknown>;
        const merged = { ...existing, trellisx: tlxHookObj.trellisx };
        fs.writeFileSync(hooksAbs, JSON.stringify(merged, null, 2) + "\n", "utf8");
        created.push(hooksRel);
        hooksPath = hooksRel;
      }
    }
  } else {
    if (hasPluralHooks && hasLegacyHooks) {
      warnings.push(
        `Both ${pluralHooksRel} and ${legacyHooksRel} exist — merged into ${pluralHooksRel}; remove ${legacyHooksRel} to avoid duplicate hooks.`,
      );
    }

    // Merge hooks.json without clobbering unrelated user hooks; warn explicitly on malformed JSON
    const tlxHookObj = JSON.parse(TEMPLATE_AGY_HOOKS_JSON) as Record<string, unknown>;
    if (fs.existsSync(hooksAbs)) {
      const existing = readJson<Record<string, unknown>>(hooksAbs);
      if (!existing) {
        if (force) {
          fs.writeFileSync(hooksAbs, TEMPLATE_AGY_HOOKS_JSON, "utf8");
          created.push(hooksRel);
        } else {
          warnings.push(
            `${hooksRel} exists but is not valid JSON — skipped merging \`trellisx\` hook. Fix JSON syntax or rerun with --force.`,
          );
          skipped.push(hooksRel);
        }
      } else if (!existing.trellisx || force) {
        const merged = { ...existing, trellisx: tlxHookObj.trellisx };
        fs.writeFileSync(hooksAbs, JSON.stringify(merged, null, 2) + "\n", "utf8");
        created.push(hooksRel);
      } else {
        skipped.push(hooksRel);
      }
    } else {
      fs.mkdirSync(path.dirname(hooksAbs), { recursive: true });
      fs.writeFileSync(hooksAbs, TEMPLATE_AGY_HOOKS_JSON, "utf8");
      created.push(hooksRel);
    }
    hooksPath = hooksRel;
  }

  let codexHooksPath: string | null = null;
  if (codexPlan) {
    writeCodexHooksPlan(codexPlan);
    if (codexPlan.status === "unchanged") {
      skipped.push(codexPlan.relPath);
    } else {
      created.push(codexPlan.relPath);
    }
    codexHooksPath = codexPlan.relPath;
  }

  return {
    created,
    skipped,
    warnings,
    hooksPath,
    codexHooksPath,
  };
}
