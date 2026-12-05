import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";

test("initProject writes built-in skills directly to .agents/skills, creates .agents/hooks.json, and preserves existing skills unless --force", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-direct-"));
  try {
    // Pre-create a custom skill sharing the name `tlx-plan` + an unrelated user skill
    fs.mkdirSync(path.join(repo, ".agents/skills/tlx-plan"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "# User Custom Plan\n", "utf8");
    fs.mkdirSync(path.join(repo, ".agents/skills/manual-custom"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "# Manual\n", "utf8");

    const res = initProject(repo);
    assert.equal(res.hooksPath, ".agents/hooks.json");
    assert.ok(res.created.includes(".agents/hooks.json"));
    assert.equal(fs.existsSync(path.join(repo, ".agents/hooks.json")), true);

    // Must NOT create legacy `.trellis/skills`, `.agent/`, `.tlx-managed`, `workflow.md`, `tlx-sync-spec`, or empty `.trellis/spec`
    assert.equal(fs.existsSync(path.join(repo, ".trellis/skills")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/workflow.md")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/spec")), false);
    assert.equal(fs.existsSync(path.join(repo, ".agent")), false);
    assert.equal(fs.existsSync(path.join(repo, ".agents/skills/tlx-sync-spec")), false);
    for (const name of ["tlx-plan", "tlx-verify", "tlx-distill"]) {
      assert.equal(fs.existsSync(path.join(repo, `.agents/skills/${name}/SKILL.md`)), true);
      assert.equal(fs.existsSync(path.join(repo, `.agents/skills/${name}/.tlx-managed`)), false);
    }

    // Preserves existing same-name `tlx-plan` and unrelated manual skill by default
    assert.ok(res.skipped.includes(".agents/skills/tlx-plan/SKILL.md"));
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "utf8"), "# User Custom Plan\n");
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "utf8"), "# Manual\n");

    // With --force, built-in skills refresh while unrelated manual skills stay intact
    const forced = initProject(repo, { force: true });
    assert.ok(forced.created.includes(".agents/skills/tlx-plan/SKILL.md"));
    assert.match(fs.readFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "utf8"), /name: tlx-plan/);
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "utf8"), "# Manual\n");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject merges legacy .agent/hooks.json in-place without creating a duplicate .agents/hooks.json", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-legacy-hooks-"));
  try {
    fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agent/hooks.json"),
      JSON.stringify({ customHook: { Stop: [{ type: "command", command: "echo hi" }] } }, null, 2) + "\n",
      "utf8",
    );

    const res = initProject(repo);
    assert.equal(res.hooksPath, ".agent/hooks.json");
    assert.ok(res.created.includes(".agent/hooks.json"));
    assert.equal(fs.existsSync(path.join(repo, ".agents/hooks.json")), false);

    const merged = JSON.parse(fs.readFileSync(path.join(repo, ".agent/hooks.json"), "utf8")) as Record<string, unknown>;
    assert.ok(merged.customHook, "existing user hook must be preserved");
    assert.ok(merged.trellisx, "trellisx hook must be merged in-place");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject warns when both .agents/hooks.json and .agent/hooks.json exist and merges into .agents/hooks.json", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-dual-hooks-"));
  try {
    fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agent/hooks.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(repo, ".agents/hooks.json"), "{}\n", "utf8");

    const res = initProject(repo);
    assert.equal(res.hooksPath, ".agents/hooks.json");
    assert.ok(res.created.includes(".agents/hooks.json"));
    assert.ok(res.warnings.some((w) => w.includes(".agents/hooks.json") && w.includes(".agent/hooks.json")));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject warns explicitly when existing hooks.json is malformed JSON and repairs on --force", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-warn-"));
  try {
    fs.mkdirSync(path.join(repo, ".agent"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agent/hooks.json"), "{ invalid json", "utf8");

    const res = initProject(repo);
    assert.equal(res.hooksPath, ".agent/hooks.json");
    assert.ok(res.warnings.some((w) => w.includes("not valid JSON")));
    assert.ok(res.skipped.includes(".agent/hooks.json"));

    const forced = initProject(repo, { force: true });
    assert.ok(forced.created.includes(".agent/hooks.json"));
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(repo, ".agent/hooks.json"), "utf8")));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
