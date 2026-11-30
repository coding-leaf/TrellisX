import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
import { syncSkills } from "../src/core/skill-sync.js";

test("skill sync projects ONLY to .agents/skills by default, cleans stale managed projections, and preserves manual same-name skills", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-skill-sync-"));
  try {
    // Pre-create a manually installed skill sharing the exact name `tlx-plan` + another unrelated manual skill
    fs.mkdirSync(path.join(repo, ".agents/skills/tlx-plan"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "# User Custom Plan\n", "utf8");
    fs.mkdirSync(path.join(repo, ".agents/skills/manual-custom"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "# Manual\n", "utf8");

    const initRes = initProject(repo);
    // Must NOT duplicate into .agent/skills
    assert.equal(fs.existsSync(path.join(repo, ".agent/skills")), false);
    // Must preserve user's manual same-name `tlx-plan` without clobbering
    assert.ok(initRes.skippedManualSkills.includes(".agents/skills/tlx-plan"));
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "utf8"), "# User Custom Plan\n");

    // Add a project skill + a _disabled skill
    fs.mkdirSync(path.join(repo, ".trellis/skills/my-api"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".trellis/skills/my-api/SKILL.md"), "# My API\n", "utf8");
    fs.mkdirSync(path.join(repo, ".trellis/skills/_disabled/old-skill"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".trellis/skills/_disabled/old-skill/SKILL.md"), "# Old\n", "utf8");

    const first = syncSkills(repo);
    assert.ok(first.syncedSkills.includes("my-api"));
    assert.ok(fs.existsSync(path.join(repo, ".agents/skills/my-api/SKILL.md")));
    assert.ok(!fs.existsSync(path.join(repo, ".agents/skills/_disabled")));

    // Remove my-api from .trellis/skills -> sync removes managed projection but keeps manual skills
    fs.rmSync(path.join(repo, ".trellis/skills/my-api"), { recursive: true, force: true });
    const second = syncSkills(repo);
    assert.ok(second.removedStale.includes(".agents/skills/my-api"));
    assert.ok(fs.existsSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md")));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject warns explicitly when existing .agent/hooks.json is malformed JSON", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-warn-"));
  try {
    fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agent/hooks.json"), "{ invalid json", "utf8");

    const res = initProject(repo);
    assert.ok(res.warnings.some((w) => w.includes("not valid JSON")));
    // With --force it repairs hooks.json
    const forced = initProject(repo, { force: true });
    assert.ok(forced.created.includes(".agent/hooks.json"));
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(repo, ".agent/hooks.json"), "utf8")));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
