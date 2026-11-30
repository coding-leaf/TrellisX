import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
import { ackSpec, checkSpecs, matchSpecs, writeAckMap } from "../src/core/spec.js";
function git(cwd, ...args) {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
function makeGitRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-spec-test-"));
    git(dir, "init");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test User");
    initProject(dir);
    fs.mkdirSync(path.join(dir, ".trellis/spec/backend"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".trellis/spec/backend/api.md"), `---\ncovers:\n  - src/api/routes/**\n  - src/middleware/auth.ts\nignore:\n  - "**/*.test.ts"\n---\n# API Spec\n`, "utf8");
    fs.writeFileSync(path.join(dir, ".trellis/spec/logging.md"), `# Global Logging Spec\n\nNo covers frontmatter.\n`, "utf8");
    fs.mkdirSync(path.join(dir, "src/api/routes"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src/middleware"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/api/routes/user.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "src/middleware/auth.ts"), "export const auth = true;\n", "utf8");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "initial commit");
    return dir;
}
test("spec match dual-mode (explicit paths + git diff) and global cross-cutting footer", () => {
    const repo = makeGitRepo();
    try {
        // Explicit mode (Plan phase: directory + file)
        const planRes = matchSpecs(repo, ["src/middleware/"]);
        assert.equal(planRes.mode, "explicit");
        assert.equal(planRes.matched.length, 1);
        assert.equal(planRes.matched[0].spec, ".trellis/spec/backend/api.md");
        assert.deepEqual(planRes.globalSpecs, [".trellis/spec/logging.md"]);
        // Git-diff mode (Build/Verify phase: no args)
        fs.writeFileSync(path.join(repo, "src/api/routes/user.ts"), "export const v = 2;\n", "utf8");
        const diffRes = matchSpecs(repo);
        assert.equal(diffRes.mode, "git-diff");
        assert.equal(diffRes.matched.length, 1);
        assert.equal(diffRes.matched[0].spec, ".trellis/spec/backend/api.md");
        assert.deepEqual(diffRes.globalSpecs, [".trellis/spec/logging.md"]);
    }
    finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});
test("spec check survives committed code, acks cleanly in git-tracked .ack.json, handles rebase fallback & unmapped FYI", () => {
    const repo = makeGitRepo();
    try {
        // Clean initially
        assert.equal(checkSpecs(repo).stale.length, 0);
        // Modify covered file AND commit it (must STILL be detected as stale!)
        fs.writeFileSync(path.join(repo, "src/api/routes/user.ts"), "export const v = 2;\n", "utf8");
        git(repo, "add", "src/api/routes/user.ts");
        git(repo, "commit", "-m", "update user route");
        const staleAfterCommit = checkSpecs(repo);
        assert.equal(staleAfterCommit.stale.length, 1);
        assert.deepEqual(staleAfterCommit.stale[0].changedFiles, ["src/api/routes/user.ts"]);
        // Cross-cutting spec never false-alarms
        assert.deepEqual(staleAfterCommit.globalSpecs, [".trellis/spec/logging.md"]);
        // Ack spec -> writes .trellis/spec/.ack.json -> staleness clears
        ackSpec(repo, "backend/api.md");
        assert.ok(fs.existsSync(path.join(repo, ".trellis/spec/.ack.json")));
        assert.equal(checkSpecs(repo).stale.length, 0);
        // Simulate rebase/squash invalid SHA in .ack.json -> must NOT crash, falls back to spec last commit
        writeAckMap(repo, { ".trellis/spec/backend/api.md": "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" });
        const afterRebase = checkSpecs(repo);
        assert.equal(afterRebase.stale.length, 1);
        assert.match(afterRebase.stale[0].note || "", /rebased\/squashed/);
        // New unmapped files across any directory depth report pure parent directories (zero language hardcoding)
        fs.mkdirSync(path.join(repo, "src/billing"), { recursive: true });
        fs.writeFileSync(path.join(repo, "src/billing/charge.ts"), "export const ok = true;\n", "utf8");
        fs.mkdirSync(path.join(repo, "internal/billing"), { recursive: true });
        fs.writeFileSync(path.join(repo, "internal/billing/charge.go"), "package billing\n", "utf8");
        fs.mkdirSync(path.join(repo, "web/src/views/billing"), { recursive: true });
        fs.writeFileSync(path.join(repo, "web/src/views/billing/index.vue"), "<template />\n", "utf8");
        const withUnmapped = checkSpecs(repo);
        assert.ok(withUnmapped.unmappedAreas.includes("src/billing/"));
        assert.ok(withUnmapped.unmappedAreas.includes("internal/billing/"));
        assert.ok(withUnmapped.unmappedAreas.includes("web/src/views/billing/"));
    }
    finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});
