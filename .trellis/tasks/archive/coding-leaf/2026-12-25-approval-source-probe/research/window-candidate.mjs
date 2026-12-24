#!/usr/bin/env node
/**
 * Isolated experimental candidate for Slice 4 (`approval-source-probe`):
 * Independent local OS confirmation window as the sole Manual approval source.
 *
 * Strictly lives inside this task's research/ directory; never modifies formal src/,
 * .trellis/bin/, existing hooks, or user config.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIALOG_PS1_PATH = path.join(__dirname, "confirm-dialog.ps1");

export const WINDOW_APPROVAL_FILENAME = "window-approval.json";
export const WINDOW_APPROVAL_SOURCE = "local_confirm_window";

const TASK_ID_RE = /^tsk_[0-9a-f]{32}$/;
const REVISION_ID_RE = /^rev_\d{4}_[0-9a-f]{16}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export class CandidateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CandidateError";
    this.code = code;
  }
}

export function normalizePlanContent(raw) {
  return String(raw).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function computePlanSha256(raw) {
  return crypto.createHash("sha256").update(normalizePlanContent(raw), "utf8").digest("hex");
}

export function canonicalRepoKey(repoRoot) {
  let resolved;
  try {
    resolved = fs.realpathSync(repoRoot);
  } catch {
    resolved = path.resolve(repoRoot);
  }
  const normalized = path.resolve(resolved);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function toPosix(p) {
  return String(p).replace(/\\/g, "/");
}

function equalsRelPath(a, b) {
  const na = toPosix(a).replace(/\/+$/, "");
  const nb = toPosix(b).replace(/\/+$/, "");
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function assertNoSymlinkChain(rootAbs, targetAbs) {
  const resolvedRoot = path.resolve(rootAbs);
  const resolvedTarget = path.resolve(targetAbs);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new CandidateError("CORRUPTED_RECORD", `Path escapes repository root: ${targetAbs}`);
  }
  let cur = resolvedRoot;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new CandidateError("CORRUPTED_RECORD", `Symlink rejected in path: ${cur}`);
      }
    } catch (err) {
      if (err instanceof CandidateError) throw err;
      if (err && err.code === "ENOENT") return;
      throw err;
    }
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonStrict(repoRoot, filePath, missingCode = null) {
  assertNoSymlinkChain(repoRoot, filePath);
  if (!fs.existsSync(filePath)) {
    if (missingCode) throw new CandidateError(missingCode, `Missing required file: ${path.basename(filePath)}`);
    return null;
  }
  const st = fs.lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new CandidateError("CORRUPTED_RECORD", `Expected regular file: ${path.basename(filePath)}`);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed;
  } catch (err) {
    throw new CandidateError("CORRUPTED_RECORD", `Invalid JSON in ${path.basename(filePath)}: ${err.message}`);
  }
}

export function windowApprovalPath(repoRoot, taskId) {
  return path.join(repoRoot, ".trellis", ".runtime", "approvals", taskId, WINDOW_APPROVAL_FILENAME);
}

export function approvalStatePath(repoRoot, taskId) {
  return path.join(repoRoot, ".trellis", ".runtime", "approvals", taskId, "state.json");
}

export function challengePath(repoRoot, taskId) {
  return path.join(repoRoot, ".trellis", ".runtime", "approvals", taskId, "challenge.json");
}

export function findActiveTask(repoRoot, slug) {
  const tasksRoot = path.join(repoRoot, ".trellis", "tasks");
  if (!fs.existsSync(tasksRoot)) return null;
  const matches = [];
  for (const entry of fs.readdirSync(tasksRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "archive" || entry.name.startsWith(".")) continue;
    const entryAbs = path.join(tasksRoot, entry.name);
    const directTaskJson = path.join(entryAbs, "task.json");
    if (fs.existsSync(directTaskJson)) {
      const rec = readJsonStrict(repoRoot, directTaskJson);
      if (rec && rec.slug === slug && rec.status !== "archived") {
        matches.push({ relDir: toPosix(path.relative(repoRoot, entryAbs)), absDir: entryAbs, record: rec });
      }
      continue;
    }
    for (const child of fs.readdirSync(entryAbs, { withFileTypes: true })) {
      if (!child.isDirectory() || child.name.startsWith(".")) continue;
      const childAbs = path.join(entryAbs, child.name);
      const taskJson = path.join(childAbs, "task.json");
      if (!fs.existsSync(taskJson)) continue;
      const rec = readJsonStrict(repoRoot, taskJson);
      if (rec && rec.slug === slug && rec.status !== "archived") {
        matches.push({ relDir: toPosix(path.relative(repoRoot, childAbs)), absDir: childAbs, record: rec });
      }
    }
  }
  if (matches.length !== 1) return null;
  return matches[0];
}

function readPolicyStrict(repoRoot) {
  const p = path.join(repoRoot, ".trellis", "policy.json");
  const obj = readJsonStrict(repoRoot, p);
  if (!obj) return { mode: "basic" };
  if (obj.version !== 1 || (obj.authorization !== "required" && obj.authorization !== "basic")) {
    throw new CandidateError("CORRUPTED_RECORD", `Invalid policy file: expected { version: 1, authorization: "required" | "basic" }.`);
  }
  return { mode: obj.authorization };
}

function verifyPendingRevisionForCandidate(repoRoot, slug) {
  const policy = readPolicyStrict(repoRoot);
  const active = findActiveTask(repoRoot, slug);
  if (!active) {
    throw new CandidateError("TASK_NOT_FOUND", `Active task "${slug}" not found.`);
  }
  const rec = active.record;
  const authRequired = policy.mode === "required" || rec.authorizationRequired === true;
  if (!authRequired) {
    throw new CandidateError("NOT_ENHANCED", `Task "${slug}" does not require enhanced approval.`);
  }
  if (rec.status === "building") {
    throw new CandidateError("ALREADY_STARTED", `Task "${slug}" is already in building status.`);
  }
  if (rec.status !== "planning") {
    throw new CandidateError("INVALID_TASK_STATE", `Task "${slug}" is in unexpected status "${rec.status}".`);
  }
  if (!rec.taskId || !TASK_ID_RE.test(rec.taskId)) {
    throw new CandidateError("NOT_REVIEWED", `Task "${slug}" has not been submitted for review.`);
  }
  const state = readJsonStrict(repoRoot, approvalStatePath(repoRoot, rec.taskId));
  if (!state) {
    throw new CandidateError("NOT_REVIEWED", `No review state found for task "${slug}".`);
  }
  if (state.archivedAt) {
    throw new CandidateError("INVALID_TASK_STATE", `Task "${rec.taskId}" is archived.`);
  }
  if (state.consumedRevisionId !== null) {
    throw new CandidateError("ALREADY_CONSUMED", `Task "${slug}" approval was already consumed.`);
  }
  const currentRev = state.revisions?.[state.currentRevisionId];
  if (!currentRev || !REVISION_ID_RE.test(currentRev.revisionId) || !SHA256_RE.test(currentRev.planSha256)) {
    throw new CandidateError("CORRUPTED_RECORD", `Invalid current revision record for "${slug}".`);
  }
  if (!rec.lastReviewRevisionId || rec.lastReviewRevisionId !== currentRev.revisionId) {
    throw new CandidateError("REVISION_MISMATCH", `Task revision pointer mismatches approval state.`);
  }
  const snapshotAbs = path.resolve(repoRoot, currentRev.snapshotRelPath);
  assertNoSymlinkChain(repoRoot, snapshotAbs);
  if (!fs.existsSync(snapshotAbs)) {
    throw new CandidateError("MISSING_SNAPSHOT", `Snapshot missing for revision "${currentRev.revisionId}".`);
  }
  const snapshotSha = computePlanSha256(fs.readFileSync(snapshotAbs, "utf8"));
  if (snapshotSha !== currentRev.planSha256) {
    throw new CandidateError("CORRUPTED_SNAPSHOT", `Snapshot digest mismatch for "${currentRev.revisionId}".`);
  }
  const planAbs = path.join(active.absDir, "plan.md");
  assertNoSymlinkChain(repoRoot, planAbs);
  if (!fs.existsSync(planAbs)) {
    throw new CandidateError("REVISION_INVALIDATED", `plan.md missing for "${slug}".`);
  }
  const livePlanSha = computePlanSha256(fs.readFileSync(planAbs, "utf8"));
  if (livePlanSha !== currentRev.planSha256) {
    throw new CandidateError(
      "REVISION_INVALIDATED",
      `plan.md was modified after revision "${currentRev.revisionId}"; re-submit review before approval/start.`,
    );
  }
  return { active, rec, state, currentRev, snapshotAbs, livePlanSha };
}

export function inspectCandidateTask(repoRoot, slug) {
  const active = findActiveTask(repoRoot, slug);
  if (!active) return { found: false };
  const taskId = active.record.taskId ?? null;
  let state = null;
  let challengeExists = false;
  let windowApproval = null;
  if (taskId && TASK_ID_RE.test(taskId)) {
    const sPath = approvalStatePath(repoRoot, taskId);
    if (fs.existsSync(sPath)) {
      try {
        state = JSON.parse(fs.readFileSync(sPath, "utf8"));
      } catch {
        state = { corrupted: true };
      }
    }
    challengeExists = fs.existsSync(challengePath(repoRoot, taskId));
    const wPath = windowApprovalPath(repoRoot, taskId);
    if (fs.existsSync(wPath)) {
      try {
        windowApproval = JSON.parse(fs.readFileSync(wPath, "utf8"));
      } catch {
        windowApproval = { corrupted: true };
      }
    }
  }
  const currentRev = state && state.currentRevisionId ? state.revisions?.[state.currentRevisionId] ?? null : null;
  return {
    found: true,
    slug: active.record.slug,
    taskRelDir: active.relDir,
    taskId,
    taskStatus: active.record.status,
    consumedApproval: active.record.consumedApproval ?? null,
    currentRevisionId: currentRev?.revisionId ?? null,
    legacyRevisionStatus: currentRev?.status ?? null,
    planSha256: currentRev?.planSha256 ?? null,
    challengeExists,
    windowApprovalPresent: Boolean(windowApproval),
    windowApprovalSource: windowApproval?.source ?? null,
    windowApprovalRevisionId: windowApproval?.revisionId ?? null,
    windowApprovalConsumedAt: windowApproval?.consumedAt ?? null,
  };
}

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--") && (key === "repo" || key === "session" || key === "user" || key === "banner")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function assertAllowedFlags(cmd, flags, allowed) {
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      throw new CandidateError("FORGED_OR_UNSUPPORTED_FLAG", `Unsupported flag "--${key}" for candidate "${cmd}".`);
    }
  }
}

export function candidateReview(repoRoot, slug, options = {}) {
  const cliPath = path.join(repoRoot, ".trellis", "bin", "cli.js");
  const args = [cliPath, "task", "review", slug];
  if (options.sessionId) args.push("--session", options.sessionId);
  const env = { ...process.env };
  if (options.sessionId) env.TLX_SESSION_ID = options.sessionId;
  const res = spawnSync(process.execPath, args, { cwd: repoRoot, env, encoding: "utf8" });
  if (res.status !== 0) {
    throw new CandidateError("REVIEW_FAILED", (res.stderr || res.stdout || "task review failed").trim());
  }
  const active = findActiveTask(repoRoot, slug);
  if (!active || !active.record.taskId) {
    throw new CandidateError("CORRUPTED_RECORD", "Task missing taskId after review.");
  }
  // Candidate does NOT use chat short-code challenge.json; remove any challenge created by legacy CLI.
  const chPath = challengePath(repoRoot, active.record.taskId);
  try {
    if (fs.existsSync(chPath)) fs.unlinkSync(chPath);
  } catch {
    // ignore
  }
  // Also invalidate any stale window-approval from an older revision by leaving revisionId check fail-closed.
  return inspectCandidateTask(repoRoot, slug);
}

export function candidateRequestApproval(repoRoot, slug, options = {}) {
  const ctx = verifyPendingRevisionForCandidate(repoRoot, slug);
  if (ctx.currentRev.status === "consumed") {
    throw new CandidateError("ALREADY_CONSUMED", `Revision "${ctx.currentRev.revisionId}" is already consumed.`);
  }

  // Negative-only deterministic probe harness: CANNOT ever produce "approved".
  const simOutcome = (process.env.TLX_PROBE_SIMULATE_OUTCOME || "").trim();
  if (simOutcome) {
    if (simOutcome === "reject") {
      throw new CandidateError("USER_REJECTED", "Confirmation window rejected by user (simulated negative outcome).");
    }
    if (simOutcome === "close") {
      throw new CandidateError("WINDOW_CLOSED", "Confirmation window closed without approval (simulated negative outcome).");
    }
    if (simOutcome === "hang_for_kill") {
      // Wait cleanly without writing anything until killed by caller (used to test SIGTERM/interrupt)
      const waitRes = spawnSync(process.execPath, ["-e", "setTimeout(() => process.exit(3), 15000)"], {
        stdio: "ignore",
      });
      throw new CandidateError("INTERRUPTED", `Confirmation wait interrupted/ended without approval (status=${waitRes.status}, signal=${waitRes.signal}).`);
    }
    throw new CandidateError(
      "FORGED_OUTCOME_REJECTED",
      `Environment variable TLX_PROBE_SIMULATE_OUTCOME="${simOutcome}" cannot grant approval.`,
    );
  }

  if (process.platform !== "win32" || process.env.TLX_PROBE_FORCE_NONINTERACTIVE === "1") {
    throw new CandidateError(
      "NON_INTERACTIVE_ENVIRONMENT",
      "Cannot request confirmation: no interactive Windows desktop session available (fail-closed).",
    );
  }

  // Launch standalone OS modal confirmation window.
  // Stdin is explicitly ignored; decision can ONLY come from explicit human GUI click + nonce echo.
  const requestNonce = crypto.randomBytes(24).toString("hex");
  const reqFile = path.join(os.tmpdir(), `tlx-confirm-req-${process.pid}-${crypto.randomBytes(6).toString("hex")}.json`);
  const reqPayload = {
    requestNonce,
    repoDisplay: path.basename(repoRoot),
    slug: ctx.rec.slug,
    taskId: ctx.rec.taskId,
    taskRelDir: ctx.active.relDir,
    revisionId: ctx.currentRev.revisionId,
    planSha256: ctx.currentRev.planSha256,
    snapshotAbsPath: ctx.snapshotAbs,
    stepBanner: options.banner || "",
  };

  let res;
  try {
    fs.writeFileSync(reqFile, JSON.stringify(reqPayload, null, 2), "utf8");
    const psExe = "pwsh";
    res = spawnSync(
      psExe,
      ["-NoProfile", "-STA", "-File", DIALOG_PS1_PATH, "-RequestPath", reqFile],
      {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      },
    );
  } finally {
    try {
      if (fs.existsSync(reqFile)) fs.unlinkSync(reqFile);
    } catch {
      // ignore
    }
  }

  if (res.error) {
    throw new CandidateError("DIALOG_LAUNCH_FAILED", `Failed to launch confirmation window: ${res.error.message}`);
  }
  if (res.signal) {
    throw new CandidateError("INTERRUPTED", `Confirmation window terminated by signal ${res.signal}.`);
  }

  const lines = String(res.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let parsed = null;
  if (lines.length > 0) {
    try {
      parsed = JSON.parse(lines[lines.length - 1]);
    } catch {
      parsed = null;
    }
  }

  if (res.status !== 0 || !parsed || parsed.decision !== "approved") {
    const decision = parsed?.decision || "error";
    const reason = parsed?.reason || (res.stderr || "").trim() || `exit_${res.status}`;
    if (decision === "non_interactive") {
      throw new CandidateError("NON_INTERACTIVE_ENVIRONMENT", `Confirmation window refused (${reason}).`);
    }
    if (decision === "rejected") {
      throw new CandidateError("USER_REJECTED", `User rejected revision ${ctx.currentRev.revisionId} (${reason}).`);
    }
    if (decision === "closed") {
      throw new CandidateError("WINDOW_CLOSED", `Confirmation window closed without approval (${reason}).`);
    }
    throw new CandidateError("APPROVAL_NOT_GRANTED", `Confirmation did not produce approval (decision=${decision}, reason=${reason}).`);
  }

  if (parsed.requestNonce !== requestNonce || parsed.planSha256 !== ctx.currentRev.planSha256) {
    throw new CandidateError("NONCE_OR_DIGEST_MISMATCH", "Dialog response failed nonce or plan SHA-256 verification.");
  }

  // Re-verify live plan.md & snapshot after dialog closed (blocks concurrent edit while dialog was open)
  const postCtx = verifyPendingRevisionForCandidate(repoRoot, slug);
  if (
    postCtx.currentRev.revisionId !== ctx.currentRev.revisionId ||
    postCtx.livePlanSha !== ctx.currentRev.planSha256
  ) {
    throw new CandidateError(
      "REVISION_INVALIDATED",
      "plan.md or revision changed while confirmation window was open; approval discarded.",
    );
  }

  const approvalRecord = {
    version: 1,
    source: WINDOW_APPROVAL_SOURCE,
    repoKey: canonicalRepoKey(repoRoot),
    taskId: postCtx.rec.taskId,
    taskRelDir: postCtx.active.relDir,
    revisionId: postCtx.currentRev.revisionId,
    planSha256: postCtx.currentRev.planSha256,
    snapshotRelPath: postCtx.currentRev.snapshotRelPath,
    approvedAt: new Date().toISOString(),
    consumedAt: null,
    consumedBySessionId: null,
  };

  const wPath = windowApprovalPath(repoRoot, postCtx.rec.taskId);
  assertNoSymlinkChain(repoRoot, wPath);
  writeJsonAtomic(wPath, approvalRecord);
  return { approved: true, record: approvalRecord };
}

export function candidateStart(repoRoot, slug, options = {}) {
  const ctx = verifyPendingRevisionForCandidate(repoRoot, slug);
  const wPath = windowApprovalPath(repoRoot, ctx.rec.taskId);
  const approval = readJsonStrict(repoRoot, wPath, "NO_WINDOW_APPROVAL");

  if (approval.version !== 1 || approval.source !== WINDOW_APPROVAL_SOURCE) {
    throw new CandidateError("INVALID_APPROVAL_SOURCE", `Approval source "${String(approval.source)}" is not accepted.`);
  }
  if (approval.repoKey !== canonicalRepoKey(repoRoot)) {
    throw new CandidateError("REPO_MISMATCH", "Approval record belongs to a different repository.");
  }
  if (approval.taskId !== ctx.rec.taskId || !equalsRelPath(approval.taskRelDir, ctx.active.relDir)) {
    throw new CandidateError("IDENTITY_MISMATCH", "Approval record does not match active task identity.");
  }
  if (approval.revisionId !== ctx.currentRev.revisionId) {
    throw new CandidateError(
      "REVISION_MISMATCH",
      `Approval record is bound to "${approval.revisionId}", not current revision "${ctx.currentRev.revisionId}".`,
    );
  }
  if (approval.planSha256 !== ctx.currentRev.planSha256 || approval.planSha256 !== ctx.livePlanSha) {
    throw new CandidateError("REVISION_INVALIDATED", "Approval digest does not match live plan.md.");
  }
  if (approval.consumedAt !== null) {
    throw new CandidateError("ALREADY_CONSUMED", `Approval for revision "${approval.revisionId}" was already consumed.`);
  }

  // Note: `--large` is accepted solely for slice-scope compatibility and NEVER bypasses window-approval verification.
  void options.large;

  // Final pre-commit check of live plan.md
  const finalPlanSha = computePlanSha256(fs.readFileSync(path.join(ctx.active.absDir, "plan.md"), "utf8"));
  if (finalPlanSha !== approval.planSha256) {
    throw new CandidateError("REVISION_INVALIDATED", "plan.md changed concurrently before start commit.");
  }

  const now = new Date().toISOString();
  const consumedBy = (options.sessionId || process.env.TLX_SESSION_ID || "default").trim() || "default";

  const nextApproval = {
    ...approval,
    consumedAt: now,
    consumedBySessionId: consumedBy,
  };
  const nextTask = {
    ...ctx.rec,
    authorizationRequired: true,
    status: "building",
    startedAt: now,
    consumedApproval: {
      taskId: ctx.rec.taskId,
      revisionId: ctx.currentRev.revisionId,
      planSha256: ctx.currentRev.planSha256,
      snapshotRelPath: ctx.currentRev.snapshotRelPath,
      approvedAt: approval.approvedAt,
      consumedAt: now,
    },
  };
  const nextState = {
    ...ctx.state,
    consumedRevisionId: ctx.currentRev.revisionId,
    revisions: {
      ...ctx.state.revisions,
      [ctx.currentRev.revisionId]: {
        ...ctx.currentRev,
        status: "consumed",
        approvedAt: approval.approvedAt,
        consumedAt: now,
        consumedBySessionId: consumedBy,
      },
    },
  };

  writeJsonAtomic(wPath, nextApproval);
  writeJsonAtomic(path.join(ctx.active.absDir, "task.json"), nextTask);
  writeJsonAtomic(approvalStatePath(repoRoot, ctx.rec.taskId), nextState);

  return inspectCandidateTask(repoRoot, slug);
}

function main() {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  const { positional, flags } = parseCliArgs(argv.slice(1));
  const repoRoot = typeof flags.repo === "string" && flags.repo.trim() ? path.resolve(flags.repo.trim()) : process.cwd();
  const slug = positional[0];

  if (!sub || !["review", "request-approval", "start", "inspect"].includes(sub)) {
    throw new CandidateError("UNKNOWN_SUBCOMMAND", "Usage: window-candidate.mjs <review|request-approval|start|inspect> <slug> [--repo <dir>]");
  }
  if (!slug) {
    throw new CandidateError("MISSING_SLUG", `Missing <slug> for "${sub}".`);
  }

  if (sub === "review") {
    assertAllowedFlags("review", flags, new Set(["repo", "session", "user"]));
    const out = candidateReview(repoRoot, slug, { sessionId: typeof flags.session === "string" ? flags.session : undefined });
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  if (sub === "request-approval") {
    assertAllowedFlags("request-approval", flags, new Set(["repo", "session", "user", "banner"]));
    const out = candidateRequestApproval(repoRoot, slug, {
      sessionId: typeof flags.session === "string" ? flags.session : undefined,
      banner: typeof flags.banner === "string" ? flags.banner : undefined,
    });
    process.stdout.write(JSON.stringify({ approved: out.approved, revisionId: out.record.revisionId }) + "\n");
    return;
  }

  if (sub === "start") {
    assertAllowedFlags("start", flags, new Set(["repo", "large", "session", "user"]));
    const out = candidateStart(repoRoot, slug, {
      large: Boolean(flags.large),
      sessionId: typeof flags.session === "string" ? flags.session : undefined,
    });
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  if (sub === "inspect") {
    assertAllowedFlags("inspect", flags, new Set(["repo"]));
    process.stdout.write(JSON.stringify(inspectCandidateTask(repoRoot, slug)) + "\n");
  }
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  }
}

if (isDirectRun()) {
  try {
    main();
  } catch (err) {
    const code = err instanceof CandidateError ? err.code : "UNEXPECTED_ERROR";
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(JSON.stringify({ ok: false, code, message }) + "\n");
    process.exit(1);
  }
}
