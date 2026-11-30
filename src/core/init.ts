import fs from "node:fs";
import path from "node:path";
import {
  CORE_SKILLS,
  TEMPLATE_AGENTS_MD,
  TEMPLATE_AGY_HOOKS_JSON,
  TEMPLATE_SPEC_README,
  TEMPLATE_TRELLIS_GITIGNORE,
  TEMPLATE_WORKFLOW_MD,
} from "../templates/content.js";
import { DIR_TRELLIS, readJson, toPosix } from "./paths.js";
import { syncSkills } from "./skill-sync.js";

export interface InitResult {
  created: string[];
  skipped: string[];
  syncedSkills: string[];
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

export function initProject(repoRoot: string, options: { force?: boolean } = {}): InitResult {
  const force = Boolean(options.force);
  const created: string[] = [];
  const skipped: string[] = [];

  writeIfMissingOrForce(repoRoot, "AGENTS.md", TEMPLATE_AGENTS_MD, force, created, skipped);
  writeIfMissingOrForce(
    repoRoot,
    `${DIR_TRELLIS}/.gitignore`,
    TEMPLATE_TRELLIS_GITIGNORE,
    force,
    created,
    skipped,
  );
  writeIfMissingOrForce(repoRoot, `${DIR_TRELLIS}/workflow.md`, TEMPLATE_WORKFLOW_MD, force, created, skipped);
  writeIfMissingOrForce(
    repoRoot,
    `${DIR_TRELLIS}/spec/README.md`,
    TEMPLATE_SPEC_README,
    force,
    created,
    skipped,
  );

  fs.mkdirSync(path.join(repoRoot, DIR_TRELLIS, "tasks"), { recursive: true });

  for (const [skillName, skillBody] of Object.entries(CORE_SKILLS)) {
    writeIfMissingOrForce(
      repoRoot,
      `${DIR_TRELLIS}/skills/${skillName}/SKILL.md`,
      skillBody,
      force,
      created,
      skipped,
    );
  }

  // Merge `.agent/hooks.json` without clobbering unrelated user hooks
  const hooksRel = ".agent/hooks.json";
  const hooksAbs = path.join(repoRoot, hooksRel);
  const tlxHookObj = JSON.parse(TEMPLATE_AGY_HOOKS_JSON) as Record<string, unknown>;
  if (fs.existsSync(hooksAbs)) {
    const existing = readJson<Record<string, unknown>>(hooksAbs);
    if (existing && (!existing.trellisx || force)) {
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

  const sync = syncSkills(repoRoot);
  return { created, skipped, syncedSkills: sync.syncedSkills };
}
