import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
import { archiveTask, createTask, resolveActiveTask, startTask } from "../src/core/task.js";
function makeTempRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-task-test-"));
    initProject(dir);
    return dir;
}
test("3-state task lifecycle + placeholder gate + 1-line archive index", () => {
    const repo = makeTempRepo();
    try {
        const created = createTask(repo, "fix-auth", "Fix auth timeout", "sess-1");
        assert.equal(created.record.status, "planning");
        assert.ok(fs.existsSync(path.join(created.absDir, "plan.md")));
        // Untouched placeholder must reject start
        assert.throws(() => startTask(repo, "fix-auth", { sessionId: "sess-1" }), /template placeholder/);
        // Fill plan.md (removing placeholder)
        fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan: Fix auth timeout\n\nFilled.\n", "utf8");
        const started = startTask(repo, "fix-auth", { sessionId: "sess-1" });
        assert.equal(started.record.status, "building");
        // Add delivery.md and archive
        fs.writeFileSync(path.join(created.absDir, "delivery.md"), "# Delivery\n", "utf8");
        const archived = archiveTask(repo, "fix-auth", "sess-1");
        assert.equal(archived.record.status, "archived");
        assert.equal(resolveActiveTask(repo, undefined, "sess-1"), null);
        const indexContent = fs.readFileSync(path.join(repo, archived.indexRelPath), "utf8");
        assert.match(indexContent, /\| \d{4}-\d{2}-\d{2} \| fix-auth \| Fix auth timeout \| \[delivery\.md\]\(/);
    }
    finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});
test("multi-window session isolation keeps active tasks independent", () => {
    const repo = makeTempRepo();
    try {
        createTask(repo, "task-a", "Task A", "window-A");
        createTask(repo, "task-b", "Task B", "window-B");
        const curA = resolveActiveTask(repo, undefined, "window-A");
        const curB = resolveActiveTask(repo, undefined, "window-B");
        const curC = resolveActiveTask(repo, undefined, "window-C");
        assert.equal(curA?.record.slug, "task-a");
        assert.equal(curB?.record.slug, "task-b");
        assert.equal(curC, null);
    }
    finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});
