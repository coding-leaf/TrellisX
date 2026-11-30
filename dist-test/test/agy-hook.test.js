import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initProject } from "../src/core/init.js";
import { createTask, startTask } from "../src/core/task.js";
import { handlePreInvocation, handlePreToolUse } from "../src/hooks/agy.js";
function makeRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tlx-hook-test-"));
    initProject(dir);
    return dir;
}
test("AGY hook: zero injection w/o task, 1-2 line w/ task, planning whitelist, anti-same-turn start, subagent exemption", () => {
    const repo = makeRepo();
    try {
        // 1. No active task -> zero injection
        const emptyInv = handlePreInvocation(repo, { conversationId: "main-1", cwd: repo });
        assert.deepEqual(emptyInv, {});
        // 2. Create task in main-1 (turn 1)
        const created = createTask(repo, "checkout-fix", "Fix checkout", "main-1");
        // 3. Planning phase blocks editing business code with clear reason
        const denyBiz = handlePreToolUse(repo, {
            conversationId: "main-1",
            cwd: repo,
            toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/checkout.ts") } },
        });
        assert.equal(denyBiz.decision, "deny");
        assert.match(denyBiz.reason || "", /planning phase/);
        // 4. Planning phase WHITELISTS task dir (plan.md & research/*.md) and files outside repo
        const allowPlan = handlePreToolUse(repo, {
            conversationId: "main-1",
            cwd: repo,
            toolCall: { name: "write_file", args: { Path: path.join(created.absDir, "plan.md") } },
        });
        assert.equal(allowPlan.decision, "allow");
        const allowResearch = handlePreToolUse(repo, {
            conversationId: "main-1",
            cwd: repo,
            toolCall: { name: "write_file", args: { Path: path.join(created.absDir, "research/trace.md") } },
        });
        assert.equal(allowResearch.decision, "allow");
        const allowOutside = handlePreToolUse(repo, {
            conversationId: "main-1",
            cwd: repo,
            toolCall: { name: "write_file", args: { Path: path.join(os.tmpdir(), "artifact.md") } },
        });
        assert.equal(allowOutside.decision, "allow");
        // 5. Fill plan.md, then attempt SAME-TURN `tlx task start` -> MUST DENY!
        fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan: Fix checkout\n\nReady.\n", "utf8");
        const denySameTurn = handlePreToolUse(repo, {
            conversationId: "main-1",
            cwd: repo,
            toolCall: { name: "run_command", args: { CommandLine: "tlx task start checkout-fix" } },
        });
        assert.equal(denySameTurn.decision, "deny");
        assert.match(denySameTurn.reason || "", /same turn/);
        // 6. Parallel window-2 has NO task -> NOT blocked by main-1's planning gate!
        const allowWindow2 = handlePreToolUse(repo, {
            conversationId: "window-2",
            cwd: repo,
            toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/other.ts") } },
        });
        assert.equal(allowWindow2.decision, "allow");
        // 7. Next user turn in main-1 -> injects concise status & unlocks `tlx task start` with session bridge
        const turn2Inv = handlePreInvocation(repo, { conversationId: "main-1", cwd: repo });
        const msg = turn2Inv.injectSteps?.[0]?.systemMessage?.systemMessage || "";
        assert.match(msg, /task=checkout-fix/);
        assert.match(msg, /status=planning/);
        const allowStart = handlePreToolUse(repo, {
            conversationId: "main-1",
            cwd: repo,
            toolCall: { name: "run_command", args: { CommandLine: "tlx task start checkout-fix" } },
        });
        assert.equal(allowStart.decision, "allow");
        assert.match(String(allowStart.overwrite?.CommandLine || ""), /TLX_SESSION_ID='main-1'/);
        // 8. Subagent spawned from main-1 is exempt from main-session status & planning gates
        handlePreToolUse(repo, {
            conversationId: "main-1",
            cwd: repo,
            toolCall: { name: "invoke_subagent", args: { TypeName: "research", Prompt: "inspect" } },
        });
        const childInv = handlePreInvocation(repo, { conversationId: "child-sub-1", cwd: repo });
        assert.deepEqual(childInv, {});
        const childEdit = handlePreToolUse(repo, {
            conversationId: "child-sub-1",
            cwd: repo,
            toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/checkout.ts") } },
        });
        assert.equal(childEdit.decision, "allow");
        // 9. Flip to building -> main-1 business code edit is now allowed
        startTask(repo, "checkout-fix", { sessionId: "main-1" });
        const allowBizAfterStart = handlePreToolUse(repo, {
            conversationId: "main-1",
            cwd: repo,
            toolCall: { name: "edit_file", args: { Path: path.join(repo, "src/checkout.ts") } },
        });
        assert.equal(allowBizAfterStart.decision, "allow");
    }
    finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});
test("AGY hook: deduplicates PreInvocation within same user turn and blocks same-turn start across multi-tool loops", () => {
    const repo = makeRepo();
    const transcriptFile = path.join(repo, ".trellis/.runtime/mock-transcript.jsonl");
    try {
        // User Turn 1 (step_index 0)
        fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
        fs.writeFileSync(transcriptFile, JSON.stringify({ step_index: 0, source: "USER", type: "USER_INPUT", content: "audit repo" }) + "\n", "utf8");
        const basePayload = {
            conversationId: "main-loop",
            cwd: repo,
            lastUserInput: "audit repo",
            transcriptPath: transcriptFile,
        };
        // Call 1 in turn 1: no active task -> 0 injection
        assert.deepEqual(handlePreInvocation(repo, basePayload), {});
        // Create task and fill plan.md during turn 1
        const created = createTask(repo, "audit-1", "Audit 1", "main-loop");
        fs.writeFileSync(path.join(created.absDir, "plan.md"), "# Plan: Audit 1\n\nFilled.\n", "utf8");
        handlePreToolUse(repo, {
            ...basePayload,
            toolCall: { name: "write_file", args: { Path: path.join(created.absDir, "plan.md") } },
        });
        // Call 2 in turn 1: task now exists -> injects ONCE
        const firstInject = handlePreInvocation(repo, basePayload);
        assert.match(firstInject.injectSteps?.[0]?.systemMessage?.systemMessage || "", /status=planning/);
        // Calls 3..12 in the SAME turn (10 model tool loops) -> MUST deduplicate to {} every single time!
        for (let i = 0; i < 10; i += 1) {
            assert.deepEqual(handlePreInvocation(repo, basePayload), {});
        }
        // Attempting `tlx task start` after 10 tool loops in the SAME turn -> MUST STILL BE DENIED!
        const stillSameTurn = handlePreToolUse(repo, {
            ...basePayload,
            toolCall: { name: "run_command", args: { CommandLine: "tlx task start audit-1" } },
        });
        assert.equal(stillSameTurn.decision, "deny");
        assert.match(stillSameTurn.reason || "", /same turn/);
        // User Turn 2 arrives (new USER_INPUT step_index 25, even with identical short text "ok")
        fs.appendFileSync(transcriptFile, JSON.stringify({ step_index: 25, source: "USER", type: "USER_INPUT", content: "ok" }) + "\n", "utf8");
        const turn2Payload = { ...basePayload, lastUserInput: "ok" };
        // First call of turn 2 injects ONCE, second call deduplicates
        const turn2Inject = handlePreInvocation(repo, turn2Payload);
        assert.match(turn2Inject.injectSteps?.[0]?.systemMessage?.systemMessage || "", /status=planning/);
        assert.deepEqual(handlePreInvocation(repo, turn2Payload), {});
        // Now `tlx task start` IS allowed!
        const allowStart = handlePreToolUse(repo, {
            ...turn2Payload,
            toolCall: { name: "run_command", args: { CommandLine: "tlx task start audit-1" } },
        });
        assert.equal(allowStart.decision, "allow");
        // After status flips to building, next call within turn 2 injects the new status ONCE then deduplicates
        startTask(repo, "audit-1", { sessionId: "main-loop" });
        const buildInject = handlePreInvocation(repo, turn2Payload);
        assert.match(buildInject.injectSteps?.[0]?.systemMessage?.systemMessage || "", /status=building/);
        assert.deepEqual(handlePreInvocation(repo, turn2Payload), {});
        // Established main session must NOT accidentally claim another session's spawn window
        handlePreToolUse(repo, {
            conversationId: "other-main",
            cwd: repo,
            toolCall: { name: "invoke_subagent", args: { TypeName: "research", Prompt: "check" } },
        });
        const stillMain = handlePreToolUse(repo, {
            ...turn2Payload,
            toolCall: { name: "run_command", args: { CommandLine: "tlx task current" } },
        });
        assert.match(String(stillMain.overwrite?.CommandLine || ""), /TLX_SESSION_ID='main-loop'/);
    }
    finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});
