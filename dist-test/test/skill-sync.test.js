import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
import { syncSkills } from "../src/core/skill-sync.js";
test("skill sync projects enabled skills, cleans stale managed projections, and preserves manual skills", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-skill-sync-"));
    try {
        initProject(repo);
        // Add a manual non-tlx skill in .agents/skills/
        fs.mkdirSync(path.join(repo, ".agents/skills/manual-custom"), { recursive: true });
        fs.writeFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "# Manual\n", "utf8");
        // Add a project skill + a _disabled skill
        fs.mkdirSync(path.join(repo, ".trellis/skills/my-api"), { recursive: true });
        fs.writeFileSync(path.join(repo, ".trellis/skills/my-api/SKILL.md"), "# My API\n", "utf8");
        fs.mkdirSync(path.join(repo, ".trellis/skills/_disabled/old-skill"), { recursive: true });
        fs.writeFileSync(path.join(repo, ".trellis/skills/_disabled/old-skill/SKILL.md"), "# Old\n", "utf8");
        const first = syncSkills(repo);
        assert.ok(first.syncedSkills.includes("my-api"));
        assert.ok(fs.existsSync(path.join(repo, ".agents/skills/my-api/SKILL.md")));
        assert.ok(fs.existsSync(path.join(repo, ".agent/skills/my-api/SKILL.md")));
        assert.ok(!fs.existsSync(path.join(repo, ".agents/skills/_disabled")));
        // Remove my-api from .trellis/skills -> sync must clean managed projections but keep manual-custom
        fs.rmSync(path.join(repo, ".trellis/skills/my-api"), { recursive: true, force: true });
        const second = syncSkills(repo);
        assert.ok(second.removedStale.includes(".agents/skills/my-api"));
        assert.ok(second.removedStale.includes(".agent/skills/my-api"));
        assert.ok(fs.existsSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md")));
    }
    finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});
