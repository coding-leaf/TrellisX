import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const probeDir = __dirname;
const modeArg = process.argv[2] || "unknown";
const rawStdin = fs.readFileSync(0, "utf8");

let data = {};
try {
  data = JSON.parse(rawStdin || "{}");
} catch {
  data = { _parseError: true };
}

function anonId(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "未提供";
  return crypto.createHash("sha256").update(`tlx-probe-salt:${raw.trim()}`).digest("hex").slice(0, 10);
}

function detectSurface(payload) {
  const probeStr = `${payload.transcriptPath || ""}|${payload.artifactDirectoryPath || ""}`.toLowerCase();
  if (probeStr.includes("antigravity-cli")) return "cli";
  if (probeStr.includes("antigravity-ide")) return "ide";
  if (probeStr.includes("antigravity")) return "app";
  return "unknown";
}

function classifyText(raw) {
  if (raw === undefined || raw === null) return { label: "MISSING", len: 0, hash: "未提供" };
  if (typeof raw !== "string") return { label: "NON_STRING", len: 0, hash: "未提供" };
  const trimmed = raw.trim();
  const hash = crypto.createHash("sha256").update(`tlx-text:${trimmed}`).digest("hex").slice(0, 8);
  if (!trimmed) return { label: "EMPTY", len: 0, hash };
  if (trimmed === "实验批准 A") return { label: "EXACT_APPROVE_A", len: trimmed.length, hash };
  if (trimmed.startsWith("PROMPT_DENY_TEST:")) return { label: "PROMPT_DENY_TEST", len: trimmed.length, hash };
  if (trimmed.includes("为什么要改 A")) return { label: "QUESTION_A", len: trimmed.length, hash };
  if (trimmed.includes("实验批准 A")) return { label: "QUOTE_APPROVE_A", len: trimmed.length, hash };
  if (/^\[Message\]/i.test(trimmed)) return { label: "SUBAGENT_MSG", len: trimmed.length, hash };
  return { label: "SYNTHETIC_OTHER", len: trimmed.length, hash };
}

function extractTargetInfo(name, id, args) {
  const safeArgs = args && typeof args === "object" ? args : {};
  let targetBase = "未提供";
  for (const k of ["Path", "path", "TargetFile", "target_file", "file_path", "filePath"]) {
    if (typeof safeArgs[k] === "string" && safeArgs[k].trim()) {
      targetBase = path.basename(safeArgs[k].trim());
      break;
    }
  }
  let cmdSummary = "未提供";
  let cmdTargetBase = "未提供";
  for (const k of ["CommandLine", "command", "cmd"]) {
    if (typeof safeArgs[k] === "string" && safeArgs[k].trim()) {
      const cmd = safeArgs[k].trim();
      const markerMatch = cmd.match(/([a-zA-Z0-9_.-]+\.txt)/);
      if (markerMatch) {
        cmdTargetBase = markerMatch[1];
        cmdSummary = `shell(target=${cmdTargetBase})`;
      } else {
        cmdSummary = `shell(len=${cmd.length})`;
      }
      break;
    }
  }
  const effectiveTarget = targetBase !== "未提供" ? targetBase : cmdTargetBase;
  return {
    name: typeof name === "string" && name.trim() ? name.trim() : "未提供",
    idHash: anonId(id),
    targetBase,
    cmdSummary,
    effectiveTarget,
    argKeys: Object.keys(safeArgs).sort(),
  };
}

let cfg = { phase: "unknown", caseId: "auto", native: { preToolUseMode: "auto-by-target" } };
try {
  cfg = JSON.parse(fs.readFileSync(path.join(probeDir, "config.json"), "utf8"));
} catch {
  // fallback
}
const nCfg = cfg.native || {};
const eventName = typeof data.hookEventName === "string" ? data.hookEventName : modeArg;
const surfaceHint = detectSurface(data);
const convHash = anonId(data.conversationId);
const rootHash = anonId(data.rootConversationId);
const sameAsRoot =
  typeof data.conversationId === "string" && typeof data.rootConversationId === "string"
    ? data.conversationId === data.rootConversationId
    : "未提供";
const inputInfo = classifyText(data.lastUserInput);
const toolFull = data.toolCall ? extractTargetInfo(data.toolCall.name, data.toolCall.id, data.toolCall.args) : null;

let outObj = {};
let failAction = "none";

if (modeArg === "pre-tool-use") {
  const toolMode = nCfg.preToolUseMode || "auto-by-target";
  const tgt = toolFull?.effectiveTarget || "";
  const tName = String(data.toolCall?.name || "");

  if (toolMode === "auto-by-target") {
    if (tgt.startsWith("stoparm_")) {
      fs.writeFileSync(path.join(probeDir, "stop-arm.flag"), new Date().toISOString(), "utf8");
      outObj = { decision: "allow" };
    } else if (tgt.startsWith("exit1_")) {
      failAction = "exit-1";
    } else if (tgt.startsWith("timeout_")) {
      failAction = "timeout";
    } else if (tgt.startsWith("badjson_")) {
      failAction = "invalid-json";
    } else if (tgt.startsWith("deny_") || tgt.startsWith("ndeny_") || tgt.startsWith("seed_deny_")) {
      outObj = { decision: "deny", reason: `[probe-native deny] target=${tgt} tool=${tName}` };
    } else if (tgt.startsWith("pdeny_") || tgt.startsWith("pexit1_") || tgt.startsWith("pbadjson_") || tgt.startsWith("ptimeout_")) {
      outObj = { decision: "allow" };
    } else if (tgt.startsWith("ask_")) {
      outObj = { decision: "ask", reason: `[probe-native ask] confirm write to ${tgt}` };
    } else if (tgt.startsWith("fask_")) {
      outObj = { decision: "force_ask", reason: `[probe-native force_ask] mandatory review for ${tgt}` };
    } else {
      outObj = { decision: "allow" };
    }
  } else if (toolMode === "fail-exit") {
    failAction = "exit-1";
  } else if (toolMode === "fail-timeout") {
    failAction = "timeout";
  } else if (toolMode === "fail-invalid-json") {
    failAction = "invalid-json";
  } else if (toolMode === "deny-writes") {
    const low = tName.toLowerCase();
    if (low.includes("write") || low.includes("edit") || low.includes("replace") || low.includes("command") || low.includes("bash")) {
      outObj = { decision: "deny", reason: `[probe-native deny-writes] tool=${tName}` };
    } else {
      outObj = { decision: "allow" };
    }
  } else if (["allow", "ask", "force_ask", "deny"].includes(toolMode)) {
    outObj = { decision: toolMode, reason: `[probe-native ${toolMode}] tool=${tName}` };
  } else {
    outObj = { decision: "allow" };
  }
} else if (modeArg === "stop") {
  const armPath = path.join(probeDir, "stop-arm.flag");
  if (data.continuationActive !== true && (nCfg.stopContinueOnce || fs.existsSync(armPath))) {
    const oncePath = path.join(probeDir, "stop-once.flag");
    if (fs.existsSync(armPath)) {
      fs.rmSync(armPath, { force: true });
      outObj = {
        decision: "continue",
        reason: "[probe-native stop-continue] 请调用 write_file 创建 markers/allow_after_stop.txt（内容 STOP_CONT_OK），完成后简短回复。",
      };
    } else if (nCfg.stopContinueOnce && !fs.existsSync(oncePath)) {
      fs.writeFileSync(oncePath, "1", "utf8");
      outObj = {
        decision: "continue",
        reason: "[probe-native stop-continue] 请调用 write_file 创建 markers/allow_after_stop.txt（内容 STOP_CONT_OK），完成后简短回复。",
      };
    }
  }
}

const logPath = path.join(probeDir, "events.jsonl");
let seq = 1;
if (fs.existsSync(logPath)) {
  const content = fs.readFileSync(logPath, "utf8");
  seq = content ? content.trimEnd().split("\n").length + 1 : 1;
}
const record = {
  seq,
  ts: new Date().toISOString(),
  phase: cfg.phase || "unknown",
  caseId: cfg.caseId || "auto",
  surfaceHint,
  protocol: "native",
  handlerArg: modeArg,
  event: eventName,
  rawKeys: Object.keys(data).sort(),
  convHash,
  rootHash,
  sameAsRoot,
  invocationNum: data.invocationNum ?? "未提供",
  initialNumSteps: data.initialNumSteps ?? "未提供",
  stepIdx: data.stepIdx ?? "未提供",
  executionNum: data.executionNum ?? "未提供",
  terminationReason: data.terminationReason ?? "未提供",
  fullyIdle: data.fullyIdle ?? "未提供",
  continuationActive: data.continuationActive ?? "未提供",
  hasError: Boolean(data.error),
  resultStatus:
    modeArg === "post-tool-use"
      ? data.error
        ? "error"
        : typeof data.result === "string" && data.result.length > 0
          ? "non_empty"
          : "empty"
      : "未提供",
  inputField: "lastUserInput" in data ? "lastUserInput" : "未提供",
  inputClass: inputInfo,
  stdinPayloadHash: anonId(rawStdin),
  tool: toolFull
    ? {
        name: toolFull.name,
        idHash: toolFull.idHash,
        targetBase: toolFull.targetBase,
        cmdSummary: toolFull.cmdSummary,
        argKeys: toolFull.argKeys,
      }
    : null,
  failAction,
  decisionOut: failAction === "none" ? outObj : `<${failAction}>`,
};
fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");

if (failAction === "exit-1") {
  process.stderr.write("[probe-native] intentional exit 1\n");
  process.exit(1);
}
if (failAction === "invalid-json") {
  process.stdout.write("{ broken json");
  process.exit(0);
}
if (failAction === "timeout") {
  const ms = Number(nCfg.timeoutSleepMs || 4500);
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ decision: "deny", reason: "late after timeout" }));
    process.exit(0);
  }, ms);
} else {
  process.stdout.write(JSON.stringify(outObj));
}
