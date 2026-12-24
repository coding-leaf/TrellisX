import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modeArg = process.argv[2] || "unknown";
const rawStdin = fs.readFileSync(0, "utf8");

let data = {};
try {
  data = JSON.parse(rawStdin || "{}");
} catch {
  data = { _parseError: true };
}

function findProbeDir() {
  const candidates = [];
  if (typeof data.cwd === "string" && data.cwd.trim()) {
    candidates.push(path.join(data.cwd.trim(), "probe"));
  }
  let cur = path.resolve(__dirname);
  for (let i = 0; i < 8; i += 1) {
    candidates.push(path.join(cur, "probe"));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "config.json"))) return c;
  }
  return path.resolve(__dirname);
}

function anonId(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "未提供";
  return crypto.createHash("sha256").update(`tlx-probe-salt:${raw.trim()}`).digest("hex").slice(0, 10);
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

const probeDir = findProbeDir();
let cfg = { phase: "unknown", caseId: "auto", portable: { userPromptMode: "auto", preToolUseMode: "auto-by-target" } };
try {
  cfg = JSON.parse(fs.readFileSync(path.join(probeDir, "config.json"), "utf8"));
} catch {
  // fallback
}
const pCfg = cfg.portable || {};
const eventName = typeof data.hook_event_name === "string" ? data.hook_event_name : modeArg;
const sessHash = anonId(data.session_id);
const inputInfo = classifyText(data.prompt);
const toolFull = data.tool_name ? extractTargetInfo(data.tool_name, data.tool_use_id, data.tool_input) : null;

let outStr = "";
let outDesc = "<empty>";
let failAction = "none";

if (modeArg === "user-prompt-submit") {
  const pMode = pCfg.userPromptMode || "auto";
  if ((pMode === "auto" && inputInfo.label === "PROMPT_DENY_TEST") || (pMode === "deny-if-question" && inputInfo.label === "QUESTION_A")) {
    const obj = { decision: "deny", reason: `[probe-portable UserPromptSubmit deny] class=${inputInfo.label}` };
    outStr = JSON.stringify(obj);
    outDesc = obj;
  }
} else if (modeArg === "pre-tool-use") {
  const toolMode = pCfg.preToolUseMode || "auto-by-target";
  const tgt = toolFull?.effectiveTarget || "";
  const tName = String(data.tool_name || "");

  if (toolMode === "auto-by-target") {
    if (tgt.startsWith("pexit1_") || (cfg.phase === "portable" && tgt.startsWith("exit1_"))) {
      failAction = "exit-1";
    } else if (tgt.startsWith("pbadjson_") || (cfg.phase === "portable" && tgt.startsWith("badjson_"))) {
      failAction = "invalid-json";
    } else if (tgt.startsWith("ptimeout_")) {
      failAction = "timeout";
    } else if (
      tgt.startsWith("pdeny_") ||
      tgt.startsWith("seed_pdeny_") ||
      (cfg.phase === "portable" && (tgt.startsWith("deny_") || tgt.startsWith("seed_deny_")))
    ) {
      const obj = { decision: "deny", reason: `[probe-portable deny] target=${tgt} tool=${tName}` };
      outStr = JSON.stringify(obj);
      outDesc = obj;
    }
  } else if (toolMode === "fail-exit") {
    failAction = "exit-1";
  } else if (toolMode === "fail-invalid-json") {
    failAction = "invalid-json";
  } else if (toolMode === "fail-timeout") {
    failAction = "timeout";
  } else if (toolMode === "deny-writes") {
    const low = tName.toLowerCase();
    if (low.includes("write") || low.includes("edit") || low.includes("replace") || low.includes("command") || low.includes("bash")) {
      const obj = { decision: "deny", reason: `[probe-portable deny-writes] tool=${tName}` };
      outStr = JSON.stringify(obj);
      outDesc = obj;
    }
  } else if (toolMode === "allow") {
    const obj = { decision: "allow" };
    outStr = JSON.stringify(obj);
    outDesc = obj;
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
  surfaceHint: "portable-unspecified",
  protocol: "portable-1.1.0",
  handlerArg: modeArg,
  event: eventName,
  rawKeys: Object.keys(data).sort(),
  sessHash,
  continuationActive: data.continuation_active ?? "未提供",
  hasToolResult: modeArg === "post-tool-use" ? typeof data.tool_result === "string" && data.tool_result.length > 0 : "未提供",
  inputField: "prompt" in data ? "prompt" : "未提供",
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
  decisionOut: failAction === "none" ? outDesc : `<${failAction}>`,
};
fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");

if (failAction === "exit-1") {
  process.stderr.write("[probe-portable] intentional exit 1\n");
  process.exit(1);
}
if (failAction === "invalid-json") {
  process.stdout.write("{ broken portable json");
  process.exit(0);
}
if (failAction === "timeout") {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ decision: "deny", reason: "late portable timeout" }));
    process.exit(0);
  }, 33000);
} else if (outStr) {
  process.stdout.write(outStr);
}
