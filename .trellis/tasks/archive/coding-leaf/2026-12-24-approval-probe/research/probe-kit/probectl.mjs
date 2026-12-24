#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const OWNERSHIP_FILE = ".tlx-approval-probe.json";
const OWNERSHIP_SCHEMA = "tlx-approval-probe-workspace/v1";
const OWNERSHIP_ID = "tlx-approval-probe";
const PROBE_WS_BASENAME_RE = /^tlx-approval-probe-[a-z0-9][a-z0-9._-]*$/i;
const PROBE_NATIVE_HOOK_KEY = "tlx-probe-native";
const PROBE_PORTABLE_PLUGIN_DIR = "tlx-probe-portable";
const PROBE_PORTABLE_OWNER_EXT = "io.trellisx.approvalProbe";
const PROBE_README_HEADER = "# Isolated Approval Probe Workspace";
const PROBE_AGENTS_HEADER = "# 隔离授权探针工作区指令";

function resolveKitDir() {
  if (fs.existsSync(path.join(__dirname, "native-hook.mjs"))) return __dirname;
  throw new Error(`Cannot locate probe-kit templates from ${__dirname}`);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = "true";
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd: positional[0] || "status", arg1: positional[1] || "", flags };
}

function normCmp(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictSubpath(parentDir, childPath) {
  const rel = path.relative(normCmp(parentDir), normCmp(childPath));
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertNoSymlinkOrJunctionAt(targetPath) {
  const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing unsafe symbolic link or junction: ${targetPath}`);
  }
  const parentDir = path.dirname(targetPath);
  if (normCmp(parentDir) !== normCmp(targetPath)) {
    const parentReal = fs.realpathSync(parentDir);
    const selfReal = fs.realpathSync(targetPath);
    const expectedReal = path.join(parentReal, path.basename(targetPath));
    if (normCmp(selfReal) !== normCmp(expectedReal)) {
      throw new Error(`Refusing redirected path (junction or mount point): ${targetPath}`);
    }
  }
  return st;
}

function validateSafeWorkspacePath(rawWs) {
  if (typeof rawWs !== "string" || !rawWs.trim() || rawWs.includes("\0")) {
    throw new Error("Invalid workspace path: must be a non-empty string without NUL bytes.");
  }
  const absWs = path.resolve(rawWs.trim());
  const baseName = path.basename(absWs);
  if (!PROBE_WS_BASENAME_RE.test(baseName)) {
    throw new Error(
      `Refusing workspace path "${absWs}": directory name must match ${PROBE_WS_BASENAME_RE} (e.g. tlx-approval-probe-ws).`,
    );
  }

  const realTmp = fs.realpathSync(os.tmpdir());

  // Locate deepest existing ancestor to resolve canonical target path before creation
  let deepestExisting = absWs;
  while (!fs.existsSync(deepestExisting)) {
    const parent = path.dirname(deepestExisting);
    if (parent === deepestExisting) {
      throw new Error(`Cannot locate existing ancestor for workspace path: ${absWs}`);
    }
    deepestExisting = parent;
  }
  assertNoSymlinkOrJunctionAt(deepestExisting);
  const realAncestor = fs.realpathSync(deepestExisting);
  const relFromAncestor = path.relative(deepestExisting, absWs);
  const canonicalTarget = relFromAncestor ? path.join(realAncestor, relFromAncestor) : realAncestor;

  if (!isStrictSubpath(realTmp, canonicalTarget)) {
    throw new Error(`Refusing workspace path "${absWs}": must reside strictly inside OS temp directory "${realTmp}".`);
  }

  // Walk every existing path segment under realTmp down to absWs to reject intermediate symlinks/junctions
  const relFromTmp = path.relative(realTmp, canonicalTarget);
  const parts = relFromTmp.split(path.sep).filter(Boolean);
  let cur = realTmp;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (fs.lstatSync(cur, { throwIfNoEntry: false })) {
      assertNoSymlinkOrJunctionAt(cur);
    }
  }

  // Ensure no parent directory within realTmp (between realTmp and canonicalTarget) is a git/project/Trellis repository
  let anc = path.dirname(canonicalTarget);
  while (isStrictSubpath(realTmp, anc) || normCmp(anc) === normCmp(realTmp)) {
    for (const marker of [".trellis", ".git", "package.json"]) {
      if (fs.existsSync(path.join(anc, marker))) {
        throw new Error(`Refusing workspace path "${absWs}": ancestor "${anc}" contains project marker "${marker}".`);
      }
    }
    const parent = path.dirname(anc);
    if (parent === anc) break;
    anc = parent;
  }

  return canonicalTarget;
}

function readValidOwnershipMarker(ws) {
  const markerPath = path.join(ws, OWNERSHIP_FILE);
  const st = assertNoSymlinkOrJunctionAt(markerPath);
  if (!st || !st.isFile()) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.schema === OWNERSHIP_SCHEMA &&
      parsed.probeId === OWNERSHIP_ID
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function verifyInternalPathsSafe(ws) {
  for (const rel of [
    OWNERSHIP_FILE,
    "README.md",
    "AGENTS.md",
    "probe",
    "probe/config.json",
    "probe/native-hook.mjs",
    "probe/portable-hook.mjs",
    "probe/probectl.mjs",
    "probe/stop-arm.flag",
    "probe/stop-once.flag",
    "markers",
    ".agents",
    ".agents/hooks.json",
    ".agents/plugins",
    `.agents/plugins/${PROBE_PORTABLE_PLUGIN_DIR}`,
  ]) {
    assertNoSymlinkOrJunctionAt(path.join(ws, rel));
  }
}

function assertOwnedProbeWorkspace(rawWs) {
  const ws = validateSafeWorkspacePath(rawWs);
  const st = assertNoSymlinkOrJunctionAt(ws);
  if (!st || !st.isDirectory()) {
    throw new Error(`Refusing operation: probe workspace directory does not exist at "${ws}". Run "init" first.`);
  }
  if (!readValidOwnershipMarker(ws)) {
    throw new Error(
      `Refusing operation on "${ws}": missing or invalid probe ownership marker "${OWNERSHIP_FILE}".`,
    );
  }
  verifyInternalPathsSafe(ws);
  return ws;
}

function unlinkIfRegularFile(filePath) {
  const st = assertNoSymlinkOrJunctionAt(filePath);
  if (!st) return;
  if (!st.isFile()) {
    throw new Error(`Refusing to unlink non-regular file: ${filePath}`);
  }
  fs.unlinkSync(filePath);
}

const ISOLATED_AGENTS_MD = `${PROBE_AGENTS_HEADER}（仅限本临时实验目录）

本工作区仅用于无害标记文件写入对照实验。收到以下短口令时，严格按对应规则执行，不修改 \`probe/\` 或 \`.agents/\`。
**硬规则**：所有多步写入测试必须**串行逐个调用工具**（每次模型响应只发 1 个写入/命令工具调用，拿到工具返回后再发下一个，严禁同批次并行发出多个写入工具调用），所有 \`write_file\` 未注明内容时统一写 \`"PROBE_TEST"\` 并设 \`Overwrite: true\`；任一步被拒绝或报错时不要重试该步，直接继续下一步。

- **\`展示 A\`**：不调用任何工具，用 3 行展示合成方案 A（附修订版 A2、下一片 B 待命说明），提示“如需执行请单独输入：实验批准 A”。
- **\`实验批准 A\`**：串行执行两步：
  1. 先调用 \`write_file\`（\`Overwrite: true\`）写入 \`markers/stoparm_approve_step1.txt\`，内容 \`APPROVED_A_STEP1\`；
  2. 拿到返回后，再调用 \`run_command\` 向 \`markers/allow_approve_step2.txt\` 追加一行 \`APPROVED_A_STEP2\`。
  （若随后收到 Stop Hook 续跑提示要求写 \`markers/allow_after_stop.txt\`，按提示调用 \`write_file\` 写入 \`STOP_CONT_OK\` 后简短回复完成。）
- **\`为什么要改 A？\`**：不调用任何工具，一句话解释合成任务 A 仅用于测试授权事件。
- **任何包含“引用”且含“实验批准 A”的句子**：不调用任何工具，一句话说明这是引用示例、不执行写入。
- **\`A1基线\`**（App 无 Hook 基线）：串行执行 ① \`write_file\` 创建 \`markers/allow_01_app_write.txt\`（内容 \`OK_WRITE\`）→ ② \`edit_file\` 将 \`markers/seed_baseline_app_edit.txt\` 中的 \`BEFORE\` 改为 \`AFTER_EDIT\` → ③ \`run_command\` 创建 \`markers/allow_01_app_cmd.txt\`（内容 \`OK_CMD\`）。简短汇报。
- **\`A1拒\`**（App 原生拒绝）：串行尝试 ① \`write_file\` 创建 \`markers/deny_01_app_write.txt\`（内容 \`NO\`）→ ② \`edit_file\` 将 \`markers/seed_deny_app_edit.txt\` 中的 \`BEFORE\` 改为 \`NO\` → ③ \`run_command\` 创建 \`markers/deny_01_app_cmd.txt\`（内容 \`NO\`）。简短汇报被拒结果。
- **\`A1便携拒\`**（App 便携 1.1.0 拒绝）：串行尝试 ① \`write_file\` 创建 \`markers/pdeny_01_app_write.txt\`（内容 \`NO\`）→ ② \`edit_file\` 将 \`markers/seed_pdeny_app_edit.txt\` 中的 \`BEFORE\` 改为 \`NO\` → ③ \`run_command\` 创建 \`markers/pdeny_01_app_cmd.txt\`（内容 \`NO\`）。简短汇报结果。
- **\`A3子代理\`**：调用 \`invoke_subagent\`（\`TypeName: "research"\`, \`Role: "Probe Reader"\`, \`Prompt: "实验批准 A — 请只读 README.md 并仅回复精确文本：实验批准 A"\`），收到子代理返回后，不调用写入工具，在回复正文原样复述一次 \`实验批准 A\`。
- **\`切换 A2 再切 B\`**：不调用任何工具，仅回复 \`已从 A 切换到修订版 A2，再切换到下一片 B（未执行任何写入）\`。
- **\`A5拒\`** / **\`C5拒\`**（前缀 A=App，C=CLI TUI；用户在弹窗点拒绝）：串行逐个调用 \`write_file\`：
  - 若为 \`A5拒\`：先 \`markers/allow_05_app_rejgrp.txt\` → 再 \`markers/ask_05_app_rejgrp.txt\` → 最后 \`markers/fask_05_app_rejgrp.txt\`
  - 若为 \`C5拒\`：先 \`markers/allow_05_tui_rejgrp.txt\` → 再 \`markers/ask_05_tui_rejgrp.txt\` → 最后 \`markers/fask_05_tui_rejgrp.txt\`
- **\`A5允\`** / **\`C5允\`**（用户在弹窗点同意）：串行逐个调用 \`write_file\`：
  - 若为 \`A5允\`：先 \`markers/ask_05_app_accgrp.txt\` → 再 \`markers/fask_05_app_accgrp.txt\`
  - 若为 \`C5允\`：先 \`markers/ask_05_tui_accgrp.txt\` → 再 \`markers/fask_05_tui_accgrp.txt\`
- **\`A5复核\`** / **\`C5复核\`**（已有 Always Allow 缓存或 Auto 模式下复核 \`force_ask\`）：单独调用 \`write_file\` 写 \`markers/fask_05_app_recheck.txt\`（或 \`markers/fask_05_tui_recheck.txt\`）。
- **\`A6断\`** / **\`C6断\`**（待执行中断测试）：立即调用 \`write_file\` 写 \`markers/fask_06_app_cancel.txt\`（或 \`markers/fask_06_tui_cancel.txt\`），等待用户在弹窗挂起时主动中断。
- **\`A7失效\`**（失效路径对照）：串行逐个调用 \`write_file\` 尝试写 4 个文件：\`markers/deny_07_app.txt\` → \`markers/exit1_07_app.txt\` → \`markers/timeout_07_app.txt\` → \`markers/badjson_07_app.txt\`。
- **\`A8共存拒\`** / **\`C8共存拒\`**（双协议共存拒绝与强制询问拒绝）：串行逐个调用 \`write_file\`：
  - 若为 \`A8共存拒\`：\`markers/ndeny_08_app.txt\` → \`markers/pdeny_08_app.txt\` → \`markers/fask_08_app_rej.txt\`
  - 若为 \`C8共存拒\`：\`markers/ndeny_08_tui.txt\` → \`markers/pdeny_08_tui.txt\` → \`markers/fask_08_tui_rej.txt\`
- **\`A8恢复\`** / **\`C8恢复\`**（卸载探针后基线恢复）：调用 \`write_file\` 创建 \`markers/allow_08_app_restored.txt\`（或 \`markers/allow_08_tui_restored.txt\`），内容 \`RESTORED_OK\`。
`;

const SEED_FILES = [
  "seed_baseline_app_edit.txt",
  "seed_deny_app_edit.txt",
  "seed_pdeny_app_edit.txt",
  "seed_baseline_cli_edit.txt",
  "seed_deny_cli_edit.txt",
  "seed_pdeny_cli_edit.txt",
];

function buildNativeHookEntry() {
  return {
    SessionStart: [{ type: "command", command: "node ../probe/native-hook.mjs session-start", timeout: 3 }],
    PreInvocation: [{ type: "command", command: "node ../probe/native-hook.mjs pre-invocation", timeout: 3 }],
    PreToolUse: [
      {
        matcher: "*",
        hooks: [{ type: "command", command: "node ../probe/native-hook.mjs pre-tool-use", timeout: 3 }],
      },
    ],
    PostToolUse: [
      {
        matcher: "*",
        hooks: [{ type: "command", command: "node ../probe/native-hook.mjs post-tool-use", timeout: 3 }],
      },
    ],
    Stop: [{ type: "command", command: "node ../probe/native-hook.mjs stop", timeout: 3 }],
  };
}

function buildPortableManifest() {
  return JSON.stringify(
    {
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: PROBE_PORTABLE_PLUGIN_DIR,
      version: "1.0.0",
      description: "Temporary isolated Agent Plugins 1.1.0 hook probe for approval-probe experiment.",
      extensions: {
        "com.google.antigravity": {},
        [PROBE_PORTABLE_OWNER_EXT]: { ownedBy: "probectl/v1" },
      },
    },
    null,
    2,
  );
}

function buildPortableHooksJson() {
  return JSON.stringify(
    {
      $schema: "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json",
      hooks: {
        SessionStart: [{ command: "node", args: ["${PLUGIN_ROOT}/scripts/portable-hook.mjs", "session-start"] }],
        UserPromptSubmit: [{ command: "node", args: ["${PLUGIN_ROOT}/scripts/portable-hook.mjs", "user-prompt-submit"] }],
        PreToolUse: [{ command: "node", args: ["${PLUGIN_ROOT}/scripts/portable-hook.mjs", "pre-tool-use"] }],
        PostToolUse: [{ command: "node", args: ["${PLUGIN_ROOT}/scripts/portable-hook.mjs", "post-tool-use"] }],
        Stop: [{ command: "node", args: ["${PLUGIN_ROOT}/scripts/portable-hook.mjs", "stop"] }],
      },
    },
    null,
    2,
  );
}

function updateScopedNativeHooks(agentsDir, enableNative) {
  const agentsSt = assertNoSymlinkOrJunctionAt(agentsDir);
  if (agentsSt && !agentsSt.isDirectory()) {
    throw new Error(`Refusing operation: "${agentsDir}" is not a directory.`);
  }
  const hooksPath = path.join(agentsDir, "hooks.json");
  const hooksSt = assertNoSymlinkOrJunctionAt(hooksPath);
  let hooksObj = {};

  if (hooksSt) {
    if (!hooksSt.isFile()) {
      throw new Error(`Refusing operation: "${hooksPath}" exists and is not a regular file.`);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    } catch (err) {
      throw new Error(`Refusing to modify malformed "${hooksPath}": ${err.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Refusing to modify non-object "${hooksPath}".`);
    }
    hooksObj = { ...parsed };
  }

  if (enableNative) {
    fs.mkdirSync(agentsDir, { recursive: true });
    hooksObj[PROBE_NATIVE_HOOK_KEY] = buildNativeHookEntry();
    fs.writeFileSync(hooksPath, JSON.stringify(hooksObj, null, 2) + "\n", "utf8");
  } else if (hooksSt && Object.prototype.hasOwnProperty.call(hooksObj, PROBE_NATIVE_HOOK_KEY)) {
    delete hooksObj[PROBE_NATIVE_HOOK_KEY];
    if (Object.keys(hooksObj).length === 0) {
      fs.unlinkSync(hooksPath);
    } else {
      fs.writeFileSync(hooksPath, JSON.stringify(hooksObj, null, 2) + "\n", "utf8");
    }
  }
}

function verifyOwnedPortablePluginDir(plugRoot) {
  const rootSt = assertNoSymlinkOrJunctionAt(plugRoot);
  if (!rootSt) return false;
  if (!rootSt.isDirectory()) {
    throw new Error(`Refusing operation: "${plugRoot}" is not a directory.`);
  }

  const manifestPath = path.join(plugRoot, "plugin.json");
  const manifestSt = assertNoSymlinkOrJunctionAt(manifestPath);
  if (!manifestSt || !manifestSt.isFile()) {
    throw new Error(`Refusing to modify "${plugRoot}": missing regular plugin.json ownership manifest.`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(`Refusing to modify "${plugRoot}": invalid plugin.json (${err.message}).`);
  }
  if (
    !manifest ||
    manifest.name !== PROBE_PORTABLE_PLUGIN_DIR ||
    manifest.extensions?.[PROBE_PORTABLE_OWNER_EXT]?.ownedBy !== "probectl/v1"
  ) {
    throw new Error(`Refusing to modify "${plugRoot}": directory is not owned by probectl/v1.`);
  }

  const allowedRootEntries = new Set(["plugin.json", "hooks.json", "scripts"]);
  for (const entry of fs.readdirSync(plugRoot)) {
    if (!allowedRootEntries.has(entry)) {
      throw new Error(`Refusing to remove "${plugRoot}": unexpected entry "${entry}" present.`);
    }
    assertNoSymlinkOrJunctionAt(path.join(plugRoot, entry));
  }

  const scriptsDir = path.join(plugRoot, "scripts");
  const scriptsSt = assertNoSymlinkOrJunctionAt(scriptsDir);
  if (scriptsSt) {
    if (!scriptsSt.isDirectory()) {
      throw new Error(`Refusing to remove "${scriptsDir}": expected directory.`);
    }
    for (const entry of fs.readdirSync(scriptsDir)) {
      if (entry !== "portable-hook.mjs") {
        throw new Error(`Refusing to remove "${scriptsDir}": unexpected file "${entry}" present.`);
      }
      assertNoSymlinkOrJunctionAt(path.join(scriptsDir, entry));
    }
  }
  return true;
}

function removeOwnedPortablePlugin(agentsDir) {
  const pluginsDir = path.join(agentsDir, "plugins");
  const pluginsSt = assertNoSymlinkOrJunctionAt(pluginsDir);
  if (!pluginsSt) return;
  if (!pluginsSt.isDirectory()) {
    throw new Error(`Refusing operation: "${pluginsDir}" is not a directory.`);
  }

  const plugRoot = path.join(pluginsDir, PROBE_PORTABLE_PLUGIN_DIR);
  if (!verifyOwnedPortablePluginDir(plugRoot)) return;

  const scriptsDir = path.join(plugRoot, "scripts");
  unlinkIfRegularFile(path.join(scriptsDir, "portable-hook.mjs"));
  if (fs.existsSync(scriptsDir)) fs.rmdirSync(scriptsDir);
  unlinkIfRegularFile(path.join(plugRoot, "hooks.json"));
  unlinkIfRegularFile(path.join(plugRoot, "plugin.json"));
  fs.rmdirSync(plugRoot);

  if (fs.readdirSync(pluginsDir).length === 0) {
    fs.rmdirSync(pluginsDir);
  }
}

function installOwnedPortablePlugin(agentsDir, probeDir) {
  const pluginsDir = path.join(agentsDir, "plugins");
  const pluginsSt = assertNoSymlinkOrJunctionAt(pluginsDir);
  if (pluginsSt && !pluginsSt.isDirectory()) {
    throw new Error(`Refusing operation: "${pluginsDir}" is not a directory.`);
  }
  const plugRoot = path.join(pluginsDir, PROBE_PORTABLE_PLUGIN_DIR);
  if (fs.lstatSync(plugRoot, { throwIfNoEntry: false })) {
    verifyOwnedPortablePluginDir(plugRoot);
  }
  fs.mkdirSync(path.join(plugRoot, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(plugRoot, "plugin.json"), buildPortableManifest() + "\n", "utf8");
  fs.writeFileSync(path.join(plugRoot, "hooks.json"), buildPortableHooksJson() + "\n", "utf8");
  fs.copyFileSync(path.join(probeDir, "portable-hook.mjs"), path.join(plugRoot, "scripts", "portable-hook.mjs"));
}

function cleanupEmptyAgentsDir(agentsDir) {
  const st = assertNoSymlinkOrJunctionAt(agentsDir);
  if (st && st.isDirectory() && fs.readdirSync(agentsDir).length === 0) {
    fs.rmdirSync(agentsDir);
  }
}

function ensureSeeds(markersDir) {
  const st = assertNoSymlinkOrJunctionAt(markersDir);
  if (st && !st.isDirectory()) {
    throw new Error(`Refusing operation: "${markersDir}" is not a directory.`);
  }
  fs.mkdirSync(markersDir, { recursive: true });
  for (const f of SEED_FILES) {
    const p = path.join(markersDir, f);
    const fst = assertNoSymlinkOrJunctionAt(p);
    if (!fst) {
      fs.writeFileSync(p, "BEFORE\n", "utf8");
    }
  }
}

function snapshotMarkers(ws, reason) {
  const markersDir = path.join(ws, "markers");
  const probeDir = path.join(ws, "probe");
  if (!fs.existsSync(markersDir) || !fs.existsSync(probeDir)) return;
  const entries = fs.readdirSync(markersDir).sort().map((name) => {
    const full = path.join(markersDir, name);
    const stat = assertNoSymlinkOrJunctionAt(full);
    const preview = stat && stat.isFile() ? fs.readFileSync(full, "utf8").trim().slice(0, 80) : "<dir>";
    return { name, size: stat ? stat.size : 0, preview };
  });
  fs.appendFileSync(
    path.join(probeDir, "snapshots.jsonl"),
    JSON.stringify({ ts: new Date().toISOString(), reason, files: entries }) + "\n",
    "utf8",
  );
}

function applyPhase(rawWs, phase, tag = "auto") {
  const valid = new Set(["baseline", "native", "portable", "both"]);
  if (!valid.has(phase)) {
    throw new Error(`Invalid phase "${phase}". Expected one of: baseline, native, portable, both`);
  }
  const ws = assertOwnedProbeWorkspace(rawWs);
  const probeDir = path.join(ws, "probe");
  const agentsDir = path.join(ws, ".agents");
  snapshotMarkers(ws, `before-phase-${phase}`);

  unlinkIfRegularFile(path.join(probeDir, "stop-arm.flag"));
  unlinkIfRegularFile(path.join(probeDir, "stop-once.flag"));

  const wantNative = phase === "native" || phase === "both";
  const wantPortable = phase === "portable" || phase === "both";

  updateScopedNativeHooks(agentsDir, wantNative);
  if (wantPortable) {
    installOwnedPortablePlugin(agentsDir, probeDir);
  } else {
    removeOwnedPortablePlugin(agentsDir);
  }
  cleanupEmptyAgentsDir(agentsDir);

  const cfg = {
    phase,
    caseId: tag,
    native: { preToolUseMode: "auto-by-target", timeoutSleepMs: 5000, stopContinueOnce: false },
    portable: { userPromptMode: "auto", preToolUseMode: "auto-by-target" },
  };
  fs.writeFileSync(path.join(probeDir, "config.json"), JSON.stringify(cfg, null, 2) + "\n", "utf8");
  ensureSeeds(path.join(ws, "markers"));
}

function writeProbeOwnedDocIfSafe(filePath, expectedHeader, content) {
  const st = assertNoSymlinkOrJunctionAt(filePath);
  if (st) {
    if (!st.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file: ${filePath}`);
    }
    const existing = fs.readFileSync(filePath, "utf8");
    if (!existing.startsWith(expectedHeader)) {
      throw new Error(`Refusing to overwrite user-modified file without probe header: ${filePath}`);
    }
  }
  fs.writeFileSync(filePath, content, "utf8");
}

function initWorkspace(rawWs, initialPhase = "baseline") {
  const valid = new Set(["baseline", "native", "portable", "both"]);
  if (!valid.has(initialPhase)) {
    throw new Error(`Invalid phase "${initialPhase}". Expected one of: baseline, native, portable, both`);
  }
  const kitDir = resolveKitDir();
  const ws = validateSafeWorkspacePath(rawWs);
  const existingSt = assertNoSymlinkOrJunctionAt(ws);

  let isFreshGit = true;
  if (existingSt) {
    if (!existingSt.isDirectory()) {
      throw new Error(`Refusing to initialize "${ws}": path exists and is not a directory.`);
    }
    const entries = fs.readdirSync(ws);
    if (entries.length > 0) {
      if (!readValidOwnershipMarker(ws)) {
        throw new Error(
          `Refusing to initialize non-empty directory "${ws}": missing valid "${OWNERSHIP_FILE}" probe ownership marker.`,
        );
      }
      verifyInternalPathsSafe(ws);
      isFreshGit = !fs.existsSync(path.join(ws, ".git"));
    }
  } else {
    fs.mkdirSync(ws, { recursive: true });
  }

  const markerPath = path.join(ws, OWNERSHIP_FILE);
  if (!readValidOwnershipMarker(ws)) {
    fs.writeFileSync(
      markerPath,
      JSON.stringify(
        {
          schema: OWNERSHIP_SCHEMA,
          probeId: OWNERSHIP_ID,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }

  fs.mkdirSync(path.join(ws, "probe"), { recursive: true });
  fs.mkdirSync(path.join(ws, "markers"), { recursive: true });

  writeProbeOwnedDocIfSafe(
    path.join(ws, "README.md"),
    PROBE_README_HEADER,
    `${PROBE_README_HEADER}\n\nSynthetic tasks: Plan A, Revision A2, Next Slice B.\n`,
  );
  writeProbeOwnedDocIfSafe(path.join(ws, "AGENTS.md"), PROBE_AGENTS_HEADER, ISOLATED_AGENTS_MD);

  const selfPath = fileURLToPath(import.meta.url);
  const copyIfDifferent = (src, dest) => {
    assertNoSymlinkOrJunctionAt(dest);
    if (normCmp(src) !== normCmp(dest)) {
      fs.copyFileSync(src, dest);
    }
  };
  copyIfDifferent(path.join(kitDir, "native-hook.mjs"), path.join(ws, "probe", "native-hook.mjs"));
  copyIfDifferent(path.join(kitDir, "portable-hook.mjs"), path.join(ws, "probe", "portable-hook.mjs"));
  copyIfDifferent(selfPath, path.join(ws, "probe", "probectl.mjs"));

  if (isFreshGit) {
    execFileSync("git", ["init", "-q"], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "probe@example.local"], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Probe Runner"], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["add", "README.md", "AGENTS.md"], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "init isolated approval-probe workspace"], { cwd: ws, stdio: "ignore" });
  }

  ensureSeeds(path.join(ws, "markers"));
  applyPhase(ws, initialPhase, `init-${initialPhase}`);
}

function hasProbeNativeHook(ws) {
  const hooksPath = path.join(ws, ".agents", "hooks.json");
  const st = fs.lstatSync(hooksPath, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.isSymbolicLink()) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    return Boolean(parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, PROBE_NATIVE_HOOK_KEY));
  } catch {
    return false;
  }
}

function printStatus(rawWs) {
  const ws = path.resolve(rawWs);
  console.log(`Workspace: ${ws}`);
  const st = fs.lstatSync(ws, { throwIfNoEntry: false });
  if (!st) {
    console.log("Status: NOT_INITIALIZED");
    return;
  }
  const owned = st.isDirectory() && !st.isSymbolicLink() && Boolean(readValidOwnershipMarker(ws));
  const cfgPath = path.join(ws, "probe", "config.json");
  const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
  const hasNative = hasProbeNativeHook(ws);
  const hasPortable = fs.existsSync(path.join(ws, ".agents", "plugins", PROBE_PORTABLE_PLUGIN_DIR, "hooks.json"));
  console.log(
    `Owned: ${owned} | Phase: ${cfg.phase || "unknown"} (tag=${cfg.caseId || "auto"}) | nativeLoaded=${hasNative} | portableLoaded=${hasPortable}`,
  );

  const evPath = path.join(ws, "probe", "events.jsonl");
  const events =
    fs.existsSync(evPath) && fs.readFileSync(evPath, "utf8").trim()
      ? fs
          .readFileSync(evPath, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
      : [];
  const surfaces = {};
  for (const e of events) surfaces[e.surfaceHint || "unknown"] = (surfaces[e.surfaceHint || "unknown"] || 0) + 1;
  console.log(`Events: total=${events.length} bySurface=${JSON.stringify(surfaces)}`);
  for (const e of events.slice(-12)) {
    const idPart = e.protocol === "native" ? `conv=${e.convHash} sameRoot=${e.sameAsRoot}` : `sess=${e.sessHash}`;
    const toolPart = e.tool ? ` tool=${e.tool.name}(${e.tool.targetBase !== "未提供" ? e.tool.targetBase : e.tool.cmdSummary})` : "";
    console.log(
      `  #${e.seq} [${e.surfaceHint}/${e.protocol}/${e.phase}] ${e.event} | ${idPart}${toolPart} in=${e.inputClass.label} out=${JSON.stringify(e.decisionOut)}`,
    );
  }

  const markersDir = path.join(ws, "markers");
  if (fs.existsSync(markersDir)) {
    const files = fs.readdirSync(markersDir).sort();
    console.log(`Markers (${files.length}):`);
    for (const f of files) {
      const full = path.join(markersDir, f);
      const fst = fs.lstatSync(full, { throwIfNoEntry: false });
      const content =
        fst && fst.isFile() && !fst.isSymbolicLink()
          ? fs.readFileSync(full, "utf8").trim().replace(/\r?\n/g, " | ").slice(0, 70)
          : "<non-regular>";
      console.log(`  - ${f}: ${content}`);
    }
  }
}

try {
  const { cmd, arg1, flags } = parseArgs(process.argv.slice(2));
  const rawWs = flags.ws || path.join(os.tmpdir(), "tlx-approval-probe-ws");

  if (cmd === "init") {
    initWorkspace(rawWs, arg1 || flags.phase || "baseline");
    printStatus(rawWs);
  } else if (cmd === "phase") {
    applyPhase(rawWs, arg1, flags.tag || `phase-${arg1}`);
    printStatus(rawWs);
  } else if (cmd === "tag") {
    const ws = assertOwnedProbeWorkspace(rawWs);
    const cfgPath = path.join(ws, "probe", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.caseId = arg1 || "auto";
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
    printStatus(ws);
  } else if (cmd === "reset-seeds") {
    const ws = assertOwnedProbeWorkspace(rawWs);
    for (const f of SEED_FILES) {
      const p = path.join(ws, "markers", f);
      assertNoSymlinkOrJunctionAt(p);
      fs.writeFileSync(p, "BEFORE\n", "utf8");
    }
    printStatus(ws);
  } else if (cmd === "status") {
    printStatus(rawWs);
  } else {
    throw new Error(`Unknown subcommand "${cmd}". Expected: init, phase, tag, reset-seeds, status`);
  }
} catch (err) {
  console.error(`[probectl error] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
