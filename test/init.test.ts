import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";

test("default initProject creates full self-contained kit (.trellis/bin/, .agents/, and git-tracked tasks/)", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-full-"));
  try {
    // Pre-create a CommonJS package.json to prove embedded ESM runtime works in non-ESM / CJS repos
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "cjs-app", type: "commonjs" }), "utf8");
    // Pre-create a custom skill sharing the name `tlx-plan` + an unrelated user skill
    fs.mkdirSync(path.join(repo, ".agents/skills/tlx-plan"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "# User Custom Plan\n", "utf8");
    fs.mkdirSync(path.join(repo, ".agents/skills/manual-custom"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "# Manual\n", "utf8");

    const res = initProject(repo);
    assert.equal(res.hooksPath, ".agents/hooks.json");
    assert.ok(res.created.includes("AGENTS.md"));
    assert.ok(res.created.includes(".trellis/.gitignore"));
    assert.ok(res.created.includes(".trellis/bin/"));
    assert.ok(res.created.includes(".agents/hooks.json"));
    assert.deepEqual(res.warnings, []);

    const gitignore = fs.readFileSync(path.join(repo, ".trellis/.gitignore"), "utf8");
    assert.match(gitignore, /^\.runtime\/$/m);
    assert.doesNotMatch(gitignore, /^tasks\/$/m);

    // Embedded standalone runtime & ESM boundary package.json
    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin/cli.js")), true);
    const binPkg = JSON.parse(fs.readFileSync(path.join(repo, ".trellis/bin/package.json"), "utf8")) as {
      type?: string;
    };
    assert.equal(binPkg.type, "module");

    // Hooks use repo-local runtime without requiring global `tlx`
    const hooksJson = JSON.parse(fs.readFileSync(path.join(repo, ".agents/hooks.json"), "utf8")) as {
      trellisx: {
        PreInvocation: Array<{ command: string }>;
        PreToolUse: Array<{ hooks: Array<{ command: string }> }>;
        Stop: Array<{ command: string }>;
      };
    };
    assert.equal(hooksJson.trellisx.PreInvocation[0]?.command, "node .trellis/bin/cli.js hook pre-invocation");
    assert.equal(hooksJson.trellisx.PreToolUse[0]?.hooks[0]?.command, "node .trellis/bin/cli.js hook pre-tool-use");
    assert.equal(hooksJson.trellisx.Stop[0]?.command, "node .trellis/bin/cli.js hook stop");

    // Built-in skills exist without legacy artifacts
    assert.equal(fs.existsSync(path.join(repo, ".trellis/skills")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/workflow.md")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/spec")), false);
    assert.equal(fs.existsSync(path.join(repo, ".agent")), false);
    for (const name of ["tlx-plan", "tlx-verify", "tlx-distill"]) {
      assert.equal(fs.existsSync(path.join(repo, `.agents/skills/${name}/SKILL.md`)), true);
    }

    // Preserves existing same-name `tlx-plan` and unrelated manual skill by default
    assert.ok(res.skipped.includes(".agents/skills/tlx-plan/SKILL.md"));
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "utf8"), "# User Custom Plan\n");
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "utf8"), "# Manual\n");

    // End-to-end execution of embedded CLI in CJS repo without global `tlx`
    const userOut = execFileSync(process.execPath, [".trellis/bin/cli.js", "user", "alice"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.match(userOut, /Local user set to: alice/);

    const createOut = execFileSync(
      process.execPath,
      [".trellis/bin/cli.js", "task", "create", "demo-task", "--title", "Demo Task"],
      { cwd: repo, encoding: "utf8" },
    );
    assert.match(createOut, /\.trellis\/tasks\/alice\/\d{4}-\d{2}-\d{2}-demo-task/);

    // Self-reinit via embedded CLI must NOT wipe `.trellis/bin/`
    execFileSync(process.execPath, [".trellis/bin/cli.js", "init", "--force"], {
      cwd: repo,
      encoding: "utf8",
    });
    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin/cli.js")), true);

    // With --force from outside runtime, stale `.js` files in `.trellis/bin/` are cleaned and built-in skills refreshed,
    // while user-owned `AGENTS.md` and unrelated manual skills stay intact
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "# Custom Project Agents\n", "utf8");
    fs.writeFileSync(path.join(repo, ".trellis/bin/stale-old.js"), "// stale\n", "utf8");
    const forced = initProject(repo, { force: true });
    assert.ok(forced.created.includes(".trellis/bin/"));
    assert.ok(forced.skipped.includes("AGENTS.md"));
    assert.equal(fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8"), "# Custom Project Agents\n");
    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin/stale-old.js")), false);
    assert.ok(forced.created.includes(".agents/skills/tlx-plan/SKILL.md"));
    assert.match(
      fs.readFileSync(path.join(repo, ".agents/skills/tlx-plan/SKILL.md"), "utf8"),
      /node \.trellis\/bin\/cli\.js task create/,
    );
    assert.equal(fs.readFileSync(path.join(repo, ".agents/skills/manual-custom/SKILL.md"), "utf8"), "# Manual\n");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("initProject with minimal: true writes only AGENTS.md and .trellis/.gitignore", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-init-minimal-"));
  try {
    const res = initProject(repo, { minimal: true });
    assert.equal(res.hooksPath, null);
    assert.deepEqual(res.created, ["AGENTS.md", ".trellis/.gitignore"]);
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.warnings, []);

    assert.equal(fs.existsSync(path.join(repo, ".trellis/bin")), false);
    assert.equal(fs.existsSync(path.join(repo, ".agents")), false);
    assert.equal(fs.existsSync(path.join(repo, ".agent")), false);
    assert.equal(fs.existsSync(path.join(repo, ".trellis/tasks")), false);

    // Re-running without --force preserves existing files
    const again = initProject(repo, { minimal: true });
    assert.deepEqual(again.created, []);
    assert.deepEqual(again.skipped, ["AGENTS.md", ".trellis/.gitignore"]);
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
