import crypto from "node:crypto";
import path from "node:path";
import { computeTestDiffFingerprint, filterRiskyModifiedTests, scanTestDiff, } from "../core/diff-tests.js";
import { isGitRepo, resolveGitCommit } from "../core/git.js";
import { findRepoRoot, repoCliCommand, sanitizeSessionId } from "../core/paths.js";
import { advanceSessionTurn, clearSessionStatusSig, isColdStartBypassInput, isColdStartGateEnabled, isColdStartLocked, markUnboundHintShown, readSessionState, recordPlanWritten, recordStatusInjection, writeSessionState, } from "../core/session.js";
import { checkSpecs } from "../core/spec.js";
import { AmbiguousTaskError, isPlanPlaceholderUntouched, listActiveTasks, resolveActiveTask, } from "../core/task.js";
import { InvalidUserError, normalizeEnvUserId, resolveUser } from "../core/user.js";
import { classifyAgyTool, evaluateFileWrite, evaluatePlanStartCommand, evaluateShellCommand, evaluateSpawn, evaluateSubagentTaskCommand, evaluateWorkflow, extractCommandLine, extractTargetFilePath, resolveWriteGuard, } from "./agy-guard.js";
import { getChildParentId, hasReviewedTestDiffFingerprint, hasSeenStopFingerprint, isKnownChildSession, isSessionTouched, markSessionTouched, recordReviewedTestDiffFingerprint, recordSpawnWindow, recordStopFingerprint, } from "./agy-runtime.js";
import { computeTurnFingerprint, getLatestUserInputStep, isChildOrWorkerSession, resolveTranscriptPath, } from "./agy-transcript.js";
import { rewriteSessionCommand, shouldBridgeSessionCommand } from "./shell.js";
export { rewriteSessionCommand };
function normalizeRepoKey(root) {
    const resolved = path.resolve(root);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
/**
 * Resolves deduplicated `.trellis/` repository roots from workspace context
 * (`data.cwd` -> `data.workspacePaths[]`, falling back to `process.cwd()` only when neither is provided).
 */
export function resolveWorkspaceRepoRoots(data) {
    const candidates = [];
    if (typeof data.cwd === "string" && data.cwd.trim()) {
        candidates.push(data.cwd.trim());
    }
    if (Array.isArray(data.workspacePaths)) {
        for (const p of data.workspacePaths) {
            if (typeof p === "string" && p.trim())
                candidates.push(p.trim());
        }
    }
    if (candidates.length === 0) {
        candidates.push(process.cwd());
    }
    const seen = new Set();
    const roots = [];
    for (const cand of candidates) {
        const root = findRepoRoot(cand);
        if (!root)
            continue;
        const key = normalizeRepoKey(root);
        if (seen.has(key))
            continue;
        seen.add(key);
        roots.push(root);
    }
    return roots;
}
/**
 * Resolves the target repository root for a hook event.
 * Priority:
 *  1. For file edit/write/replace tool calls, walk up from `toolCall.args.Path` first (multi-workspace safe)
 *  2. Workspace roots (`data.cwd` -> `data.workspacePaths[]` -> fallback `process.cwd()`)
 */
export function resolveHookRepoRoot(data) {
    const toolCall = data.toolCall;
    if (toolCall && typeof toolCall === "object" && toolCall.args && typeof toolCall.args === "object") {
        const rawTarget = extractTargetFilePath(toolCall.args);
        if (rawTarget) {
            const baseCwd = (typeof data.cwd === "string" && data.cwd.trim()) || process.cwd();
            const absTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd, rawTarget);
            const targetRoot = findRepoRoot(path.dirname(absTarget));
            if (targetRoot)
                return targetRoot;
        }
    }
    return resolveWorkspaceRepoRoots(data)[0] ?? null;
}
function isColdStartLockedForToolUse(repoRoot, ownerSid, ownerSess, data) {
    if (!ownerSess || !ownerSid)
        return false;
    if (!isColdStartGateEnabled())
        return false;
    if (ownerSess.turnSeq > 0) {
        return isColdStartLocked(ownerSess);
    }
    // Target repo has no initialized session state for this session (e.g. cross-repo edit):
    // fall back to primary workspace repo(s) for turn state.
    const targetKey = normalizeRepoKey(repoRoot);
    for (const wsRoot of resolveWorkspaceRepoRoots(data)) {
        if (normalizeRepoKey(wsRoot) === targetKey)
            continue;
        const wsSess = readSessionState(wsRoot, ownerSid);
        if (wsSess.turnSeq > 0) {
            return isColdStartLocked(wsSess);
        }
    }
    // Primary workspace is not a TrellisX repo (or has no initialized session):
    // unlock via leading `!go` or transcript evidence of turn >= 2 (`step_index > 0`).
    if (isColdStartBypassInput(data.lastUserInput)) {
        return false;
    }
    const tp = resolveTranscriptPath(data);
    if (tp) {
        const stepIdx = getLatestUserInputStep(tp);
        if (stepIdx !== null && stepIdx > 0) {
            return false;
        }
    }
    return isColdStartLocked(ownerSess);
}
export function handlePreInvocation(repoRoot, data) {
    if (isChildOrWorkerSession(repoRoot, data)) {
        return {};
    }
    const sessionId = sanitizeSessionId(data.conversationId || "default");
    const sess = readSessionState(repoRoot, sessionId);
    const fingerprint = computeTurnFingerprint(data);
    let dirty = advanceSessionTurn(sess, fingerprint, data.lastUserInput);
    const active = resolveActiveTask(repoRoot, undefined, sessionId);
    if (!active) {
        if (clearSessionStatusSig(sess)) {
            dirty = true;
        }
        // 1A: If unbound session opens in a repo with current user's active task(s), emit a 1-line hint ONCE per session (no lock)
        if (!sess.unboundHintShown) {
            const currentUser = resolveUser(repoRoot).user;
            const repoTasks = listActiveTasks(repoRoot, { owner: currentUser, includeUnowned: true });
            if (repoTasks.length > 0) {
                markUnboundHintShown(repoRoot, sess);
                const cliCmd = repoCliCommand(repoRoot);
                const summary = repoTasks.map((t) => `${t.record.slug} (${t.record.status})`).join(", ");
                return {
                    injectSteps: [
                        {
                            systemMessage: {
                                systemMessage: `[tlx] Active task(s) in repo: ${summary}. Run \`${cliCmd} task use <slug>\` to continue; ignore for unrelated work.`,
                            },
                        },
                    ],
                };
            }
        }
        if (dirty)
            writeSessionState(repoRoot, sess);
        return {};
    }
    if (active.record.status !== "planning" && active.record.status !== "building") {
        if (dirty)
            writeSessionState(repoRoot, sess);
        return {};
    }
    const statusSig = `${active.record.slug}:${active.record.status}`;
    if (sess.lastInjectedTurn === sess.turnSeq && sess.lastInjectedStatusSig === statusSig) {
        if (dirty)
            writeSessionState(repoRoot, sess);
        return {};
    }
    recordStatusInjection(repoRoot, sess, statusSig);
    const cliCmd = repoCliCommand(repoRoot);
    const statusLine = active.record.status === "planning"
        ? `[tlx] task=${active.record.slug} (${active.relDir}) | status=planning\n` +
            `Next: finish plan.md, present to user, wait for approval in next turn, then run \`${cliCmd} task start ${active.record.slug}\`. Only ${active.relDir}/** may be edited now.`
        : `[tlx] task=${active.record.slug} (${active.relDir}) | status=building\n` +
            `Next: implement per plan.md -> read-only tlx-verify (and \`${cliCmd} spec check\` if specs exist) -> commit & \`${cliCmd} task archive ${active.record.slug}\`.`;
    return {
        injectSteps: [
            {
                systemMessage: {
                    systemMessage: statusLine,
                },
            },
        ],
    };
}
export function handlePreToolUse(repoRoot, data) {
    const toolCall = data.toolCall;
    if (!toolCall || typeof toolCall !== "object") {
        return { decision: "allow" };
    }
    const toolKind = classifyAgyTool(toolCall.name);
    if (toolKind === "other") {
        return { decision: "allow" };
    }
    const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
    const convId = (data.conversationId || "").trim();
    const baseCwd = (typeof data.cwd === "string" && data.cwd.trim()) || repoRoot;
    const isChild = isChildOrWorkerSession(repoRoot, data);
    const parentId = isChild ? getChildParentId(repoRoot, convId) : null;
    const ownerConvId = isChild ? parentId : convId;
    const ownerSid = ownerConvId ? sanitizeSessionId(ownerConvId) : isChild ? null : sanitizeSessionId("default");
    const ownerSess = ownerSid ? readSessionState(repoRoot, ownerSid) : null;
    const active = ownerSid ? resolveActiveTask(repoRoot, undefined, ownerSid) : null;
    const coldStartLocked = !active && isColdStartLockedForToolUse(repoRoot, ownerSid, ownerSess, data);
    let cachedCliCmd;
    const getCliCmd = () => {
        if (cachedCliCmd === undefined) {
            cachedCliCmd = repoCliCommand(repoRoot);
        }
        return cachedCliCmd;
    };
    const getBuildingSlugs = coldStartLocked
        ? () => listActiveTasks(repoRoot, { owner: resolveUser(repoRoot).user, includeUnowned: true })
            .filter((t) => t.record.status === "building")
            .map((t) => t.record.slug)
        : undefined;
    const guard = resolveWriteGuard({
        repoRoot,
        isChild,
        activeTask: active ? { slug: active.record.slug, relDir: active.relDir, status: active.record.status } : null,
        coldStartLocked,
        cliCmd: getCliCmd,
        buildingSlugs: getBuildingSlugs,
    });
    // Case 1: Swarm `add` or `invoke_subagent` -> enforce isolated workspace guard & open inherit spawn window
    if (toolKind === "swarm" || toolKind === "subagent") {
        const res = evaluateSpawn({ kind: toolKind, args, guard });
        if (res.decision === "deny") {
            return { decision: "deny", reason: res.reason };
        }
        if (res.openSpawnWindowCount > 0) {
            recordSpawnWindow(repoRoot, parentId || convId, res.openSpawnWindowCount);
        }
        return { decision: "allow" };
    }
    // Case 1b: `run_workflow` -> deny while any WriteGuard is active
    if (toolKind === "workflow") {
        const res = evaluateWorkflow(guard);
        return res.decision === "deny" ? { decision: "deny", reason: res.reason } : { decision: "allow" };
    }
    // Case 2: File edit / write / replace tools -> unified WriteGuard + planWrittenTurn + touched tracking
    if (toolKind === "file-write") {
        const rawTarget = extractTargetFilePath(args);
        const res = evaluateFileWrite({ repoRoot, baseCwd, rawTarget, guard });
        if (res.decision === "deny") {
            return { decision: "deny", reason: res.reason };
        }
        if (res.touchedPlanMd && ownerSess) {
            recordPlanWritten(repoRoot, ownerSess);
        }
        if (res.touchedRepoCode && ownerSid) {
            markSessionTouched(repoRoot, ownerSid);
        }
        return { decision: "allow" };
    }
    // Case 3: Shell command tool -> subagent task-mutation guard + unified WriteGuard + anti-same-turn plan start gate + touched + TLX_SESSION_ID bridge
    const extracted = extractCommandLine(args);
    if (!extracted)
        return { decision: "allow" };
    const { key, cmd } = extracted;
    if (isChild) {
        const subTaskRes = evaluateSubagentTaskCommand(cmd, getCliCmd);
        if (subTaskRes.decision === "deny") {
            return { decision: "deny", reason: subTaskRes.reason };
        }
    }
    const shellRes = evaluateShellCommand({ repoRoot, baseCwd, cmd, guard });
    if (!isChild && ownerSess && ownerSid) {
        const effectivePlanWrittenTurn = shellRes.touchedPlanMd ? ownerSess.turnSeq : ownerSess.planWrittenTurn;
        const planStartRes = evaluatePlanStartCommand({
            cmd,
            cliCmd: getCliCmd,
            resolveTargetTask: ({ slug, owner, envUser, envUserCleared }) => {
                try {
                    const normalizedEnvOwner = envUser ? normalizeEnvUserId(envUser) : null;
                    const effectiveOwner = owner ?? (normalizedEnvOwner ?? undefined);
                    const ignoreEnvUser = !owner && (Boolean(envUserCleared) || (Boolean(envUser) && !normalizedEnvOwner));
                    const target = resolveActiveTask(repoRoot, slug, ownerSid, effectiveOwner, { ignoreEnvUser }) ?? (slug ? null : active);
                    if (!target)
                        return { ok: true, task: null };
                    return {
                        ok: true,
                        task: {
                            slug: target.record.slug,
                            relDir: target.relDir,
                            status: target.record.status,
                            isPlaceholderUntouched: isPlanPlaceholderUntouched(target.absDir),
                        },
                    };
                }
                catch (err) {
                    if (err instanceof AmbiguousTaskError || err instanceof InvalidUserError) {
                        return { ok: false, reason: err.message };
                    }
                    throw err;
                }
            },
            turnSeq: ownerSess.turnSeq,
            planWrittenTurn: effectivePlanWrittenTurn,
        });
        if (planStartRes.decision === "deny") {
            return { decision: "deny", reason: planStartRes.reason };
        }
    }
    if (shellRes.decision === "deny") {
        return { decision: "deny", reason: shellRes.reason };
    }
    if (shellRes.touchedPlanMd && ownerSess) {
        recordPlanWritten(repoRoot, ownerSess);
    }
    if (shellRes.touchedRepoCode && ownerSid) {
        markSessionTouched(repoRoot, ownerSid);
    }
    if (!isChild && convId && ownerSid && shouldBridgeSessionCommand(cmd)) {
        return {
            decision: "allow",
            overwrite: { [key]: rewriteSessionCommand(cmd, ownerSid) },
        };
    }
    return { decision: "allow" };
}
function resolveStopBaseCommit(repoRoot, taskBase) {
    if (!taskBase || !isGitRepo(repoRoot))
        return null;
    return resolveGitCommit(repoRoot, taskBase);
}
/**
 * Stop hook: O(1) fast-path for untouched / read-only / child / planning sessions.
 * Only when this session (or its spawned workers) actually modified non-.trellis repo files
 * does it run stale-spec and weakened-test checks, deduplicated per (sessionId, fingerprint).
 */
export function handleStop(repoRoot, data) {
    if (typeof data.terminationReason === "string" && data.terminationReason && data.terminationReason !== "NO_TOOL_CALL") {
        return {};
    }
    if (data.fullyIdle === false || data.continuationActive === true) {
        return {};
    }
    if (isChildOrWorkerSession(repoRoot, data)) {
        return {};
    }
    const sessionId = sanitizeSessionId((data.conversationId || "").trim() || "default");
    if (!isSessionTouched(repoRoot, sessionId)) {
        return {};
    }
    const active = resolveActiveTask(repoRoot, undefined, sessionId);
    if (active && active.record.status === "planning") {
        return {};
    }
    const baseCommit = resolveStopBaseCommit(repoRoot, active?.record.baseCommit);
    const specRes = checkSpecs(repoRoot, { baseCommit });
    const testRes = scanTestDiff(repoRoot, baseCommit);
    const allRiskyTests = filterRiskyModifiedTests(testRes);
    const testFp = computeTestDiffFingerprint(allRiskyTests);
    const riskyTests = testFp && hasReviewedTestDiffFingerprint(repoRoot, sessionId, testFp) ? [] : allRiskyTests;
    if (specRes.stale.length === 0 && riskyTests.length === 0) {
        return {};
    }
    const fpPayload = JSON.stringify({
        stale: specRes.stale
            .map((s) => ({ spec: s.spec, changed: [...s.changedFiles].sort() }))
            .sort((a, b) => a.spec.localeCompare(b.spec)),
        tests: riskyTests
            .map((t) => ({
            file: t.file,
            del: t.deletedEntireFile,
            cnt: t.removedLineCount,
            lines: t.suspectedAssertionLines,
        }))
            .sort((a, b) => a.file.localeCompare(b.file)),
    });
    const fingerprint = crypto.createHash("sha256").update(fpPayload, "utf8").digest("hex").slice(0, 16);
    if (hasSeenStopFingerprint(repoRoot, sessionId, fingerprint)) {
        return {};
    }
    recordStopFingerprint(repoRoot, sessionId, fingerprint);
    const cliCmd = repoCliCommand(repoRoot);
    const parts = [];
    if (specRes.stale.length > 0) {
        const staleList = specRes.stale
            .map((s) => `${s.spec} (changed: ${s.changedFiles.slice(0, 5).join(", ")}${s.changedFiles.length > 5 ? ", ..." : ""})`)
            .join("; ");
        parts.push(`Stale Spec(s): ${staleList}. Run \`${cliCmd} spec check\` and sync affected Spec(s) if contracts/boundaries changed.`);
    }
    if (riskyTests.length > 0) {
        const testList = riskyTests
            .map((t) => `${t.file}${t.deletedEntireFile ? " [DELETED]" : ` (-${t.removedLineCount} lines)`}`)
            .join(", ");
        parts.push(`Existing test assertion diff detected in: ${testList}. Run \`${cliCmd} diff-tests\` to confirm no existing assertions were weakened or deleted without justification.`);
    }
    return {
        decision: "continue",
        reason: `[tlx stop gate] ${parts.join(" ")}`,
    };
}
export function recordCliReviewedTestDiff(repoRoot, explicitSessionId, riskyTests) {
    const sid = explicitSessionId.trim();
    if (!sid || isKnownChildSession(repoRoot, sid))
        return;
    const testFp = computeTestDiffFingerprint(riskyTests);
    if (!testFp)
        return;
    try {
        recordReviewedTestDiffFingerprint(repoRoot, sid, testFp);
    }
    catch {
        // Non-fatal: CLI audit output already succeeded
    }
}
export function runAgyHook(mode, rawStdin) {
    const fallback = mode === "pre-tool-use" ? { decision: "allow" } : {};
    if (process.env.TLX_DISABLE_HOOKS === "1" || process.env.TRELLIS_DISABLE_HOOKS === "1") {
        return JSON.stringify(fallback);
    }
    try {
        const data = rawStdin.trim() ? JSON.parse(rawStdin) : {};
        if (mode === "pre-invocation") {
            const roots = resolveWorkspaceRepoRoots(data);
            if (roots.length === 0)
                return JSON.stringify(fallback);
            const injectSteps = [];
            for (const root of roots) {
                const out = handlePreInvocation(root, data);
                if (out.injectSteps && out.injectSteps.length > 0) {
                    injectSteps.push(...out.injectSteps);
                }
            }
            return JSON.stringify(injectSteps.length > 0 ? { injectSteps } : {});
        }
        if (mode === "pre-tool-use") {
            const repoRoot = resolveHookRepoRoot(data);
            if (!repoRoot)
                return JSON.stringify(fallback);
            return JSON.stringify(handlePreToolUse(repoRoot, data));
        }
        if (mode === "stop") {
            const roots = resolveWorkspaceRepoRoots(data);
            if (roots.length === 0)
                return JSON.stringify(fallback);
            const reasons = [];
            for (const root of roots) {
                const out = handleStop(root, data);
                if (out.decision === "continue" && out.reason) {
                    reasons.push(out.reason);
                }
            }
            if (reasons.length > 0) {
                return JSON.stringify({ decision: "continue", reason: reasons.join("\n") });
            }
            return JSON.stringify({});
        }
        return JSON.stringify(fallback);
    }
    catch {
        return JSON.stringify(fallback);
    }
}
