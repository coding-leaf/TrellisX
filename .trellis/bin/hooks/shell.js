import path from "node:path";
import { parseFlags } from "../core/flags.js";
const NULL_SINK_RE = /^(?:\/dev\/null|nul|\$null)$/i;
const LEADING_ENV_ASSIGN_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/;
const INLINE_WRITE_PATTERN_RE = /(?:\bwriteFile(?:Sync)?\b|\bappendFile(?:Sync)?\b|\bcreateWriteStream\b|\bwrite_text\b|\bwrite_bytes\b|\bopen(?:Sync)?\s*\([^)]*,\s*(?:mode\s*=\s*)?['"][rbtUs]*[wax+][rbtUxwas+]*['"])/i;
const PIPED_INTERPRETER_RE = /\|\s*(?:node|python|python3|py)\b/i;
function resolveTargetAbs(rawTarget, baseCwd) {
    return path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd, rawTarget);
}
/**
 * Matches a PowerShell here-string opener (`@'` or `@"` followed by optional horizontal whitespace and newline).
 */
function matchPowerShellHereStringOpen(text, i) {
    if (text[i] !== "@")
        return null;
    const delim = text[i + 1];
    if (delim !== "'" && delim !== '"')
        return null;
    let j = i + 2;
    while (j < text.length && (text[j] === " " || text[j] === "\t"))
        j += 1;
    if (text[j] === "\r" && text[j + 1] === "\n") {
        return { delim, bodyStart: j + 2 };
    }
    if (text[j] === "\n") {
        return { delim, bodyStart: j + 1 };
    }
    return null;
}
/**
 * Finds the index immediately after the closing PowerShell here-string delimiter (`'@` or `"@` at line start).
 */
function findPowerShellHereStringEnd(text, bodyStart, delim) {
    let pos = bodyStart;
    while (pos < text.length) {
        if (text[pos] === delim && text[pos + 1] === "@") {
            return pos + 2;
        }
        const nl = text.indexOf("\n", pos);
        if (nl === -1)
            return text.length;
        pos = nl + 1;
    }
    return text.length;
}
export function splitShellSegments(cmd) {
    const segments = [];
    let cur = "";
    let quote = null;
    for (let i = 0; i < cmd.length; i += 1) {
        const ch = cmd[i];
        if (quote) {
            cur += ch;
            if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
                cur += cmd[i + 1];
                i += 1;
            }
            else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        const hs = matchPowerShellHereStringOpen(cmd, i);
        if (hs) {
            const end = findPowerShellHereStringEnd(cmd, hs.bodyStart, hs.delim);
            cur += cmd.slice(i, end);
            i = end - 1;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === "\r" || ch === "\n" || ch === ";") {
            if (cur.trim())
                segments.push(cur.trim());
            cur = "";
            continue;
        }
        if (ch === "|") {
            if (cmd[i + 1] === "|")
                i += 1;
            if (cur.trim())
                segments.push(cur.trim());
            cur = "";
            continue;
        }
        if (ch === "&" && cmd[i + 1] === "&") {
            i += 1;
            if (cur.trim())
                segments.push(cur.trim());
            cur = "";
            continue;
        }
        cur += ch;
    }
    if (cur.trim())
        segments.push(cur.trim());
    return segments;
}
export function tokenizeShellArgs(segment) {
    const tokens = [];
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let m;
    while ((m = re.exec(segment)) !== null) {
        tokens.push(m[1] ?? m[2] ?? m[3]);
    }
    return tokens;
}
function stripLeadingEnvAssignments(rawSeg) {
    return rawSeg.replace(LEADING_ENV_ASSIGN_RE, "").trim();
}
function extractUnquotedRedirectTargets(seg) {
    const targets = [];
    let quote = null;
    for (let i = 0; i < seg.length; i += 1) {
        const ch = seg[i];
        if (quote) {
            if (ch === "\\" && quote === '"' && i + 1 < seg.length) {
                i += 1;
            }
            else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        const hs = matchPowerShellHereStringOpen(seg, i);
        if (hs) {
            i = findPowerShellHereStringEnd(seg, hs.bodyStart, hs.delim) - 1;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === ">") {
            let j = i + 1;
            if (seg[j] === ">") {
                j += 1;
                i += 1;
            }
            if (seg[j] === "&")
                continue; // fd duplication like 2>&1, 1>&2
            while (j < seg.length && /\s/.test(seg[j]))
                j += 1;
            if (j >= seg.length)
                continue;
            let target = "";
            if (seg[j] === "'" || seg[j] === '"') {
                const q = seg[j];
                j += 1;
                while (j < seg.length && seg[j] !== q) {
                    target += seg[j];
                    j += 1;
                }
            }
            else {
                while (j < seg.length && !/[\s;&|<>]/.test(seg[j])) {
                    target += seg[j];
                    j += 1;
                }
            }
            const norm = target.trim();
            if (!norm || NULL_SINK_RE.test(norm))
                continue;
            targets.push(norm);
        }
    }
    return targets;
}
/**
 * Scans an entire (possibly compound) shell command and extracts ALL explicit file-write
 * targets plus any opaque in-place write command (e.g. `sed -i`, `git apply`, inline script).
 */
export function analyzeShellWrite(cmd, baseCwd) {
    const explicitTargets = [];
    let opaqueWriteReason = null;
    for (const rawSeg of splitShellSegments(cmd)) {
        for (const rawTarget of extractUnquotedRedirectTargets(rawSeg)) {
            explicitTargets.push({
                rawTarget,
                absTarget: resolveTargetAbs(rawTarget, baseCwd),
                source: "output redirect",
            });
        }
        const seg = stripLeadingEnvAssignments(rawSeg);
        if (!seg)
            continue;
        if (!opaqueWriteReason) {
            if (/^sed\b.*(?:\s-[a-zA-Z]*i[a-zA-Z]*(?:\s|$|=|['".])|\s--in-place\b)/i.test(seg)) {
                opaqueWriteReason = "sed -i";
            }
            else if (/^perl\b.*\s-[a-zA-Z]*i[a-zA-Z]*(?:\s|$|=|['".])/i.test(seg)) {
                opaqueWriteReason = "perl -i";
            }
            else if (/^patch\b/i.test(seg)) {
                opaqueWriteReason = "patch";
            }
            else {
                const gitMut = seg.match(/^git\s+(apply|merge|cherry-pick|revert)\b/i);
                if (gitMut) {
                    opaqueWriteReason = `git ${gitMut[1].toLowerCase()}`;
                }
                else if (/^(?:node|python|python3|py)\b/i.test(seg) &&
                    /\s(?:-[ec]|--eval)\b/i.test(seg) &&
                    INLINE_WRITE_PATTERN_RE.test(seg)) {
                    opaqueWriteReason = "inline script file write";
                }
            }
        }
        const psWrite = seg.match(/^(set-content|add-content|out-file)\b/i);
        if (psWrite) {
            const tokens = tokenizeShellArgs(seg).slice(1);
            let pathArg;
            for (let i = 0; i < tokens.length; i += 1) {
                const tok = tokens[i];
                if (/^-(?:path|literalpath|filepath)$/i.test(tok) && tokens[i + 1]) {
                    pathArg = tokens[i + 1];
                    break;
                }
            }
            if (!pathArg) {
                pathArg = tokens.find((t) => !t.startsWith("-"));
            }
            if (!pathArg) {
                opaqueWriteReason ??= psWrite[1];
            }
            else if (!NULL_SINK_RE.test(pathArg)) {
                explicitTargets.push({
                    rawTarget: pathArg,
                    absTarget: resolveTargetAbs(pathArg, baseCwd),
                    source: psWrite[1],
                });
            }
        }
        if (/^tee\b/i.test(seg)) {
            const targets = tokenizeShellArgs(seg)
                .slice(1)
                .filter((t) => !t.startsWith("-") && !NULL_SINK_RE.test(t));
            for (const t of targets) {
                explicitTargets.push({
                    rawTarget: t,
                    absTarget: resolveTargetAbs(t, baseCwd),
                    source: "tee",
                });
            }
        }
    }
    if (!opaqueWriteReason && PIPED_INTERPRETER_RE.test(cmd) && INLINE_WRITE_PATTERN_RE.test(cmd)) {
        opaqueWriteReason = "inline script file write";
    }
    return { explicitTargets, opaqueWriteReason };
}
export function isGitMutationCommand(cmd) {
    for (const rawSeg of splitShellSegments(cmd)) {
        const seg = stripLeadingEnvAssignments(rawSeg);
        if (/^git\s+(?:merge|cherry-pick|apply|revert)\b/i.test(seg)) {
            return true;
        }
    }
    return false;
}
const SUBAGENT_FORBIDDEN_TASK_SUB_RE = /^(create|use|start|archive)$/i;
const CMD_WRAPPER_TOKEN_RE = /^(?:npx|pnpx|exec|sudo|command|env|\/c|-c|&)$/i;
const SHELL_INLINE_FLAG_RE = /^(?:-c|\/c|-command)$/i;
const CLI_JS_SCRIPT_RE = /(?:^|[\\/])cli\.js$/i;
const BRIDGEABLE_SUBCMD_RE = /^(?:task|spec|diff-tests)$/i;
function extractTlxInvocationsFromSegment(rawSeg, depth = 0) {
    if (depth > 2)
        return [];
    const seg = stripLeadingEnvAssignments(rawSeg);
    if (!seg)
        return [];
    const tokens = tokenizeShellArgs(seg);
    const found = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const bin = tokens[i].toLowerCase();
        if (SHELL_INLINE_FLAG_RE.test(bin) && i + 1 < tokens.length && /\s/.test(tokens[i + 1])) {
            for (const innerSeg of splitShellSegments(tokens[i + 1])) {
                found.push(...extractTlxInvocationsFromSegment(innerSeg, depth + 1));
            }
            continue;
        }
        if (bin === "tlx" || bin === "tlx.cmd") {
            if (i === 0 || CMD_WRAPPER_TOKEN_RE.test(tokens[i - 1])) {
                found.push(tokens.slice(i + 1));
            }
            continue;
        }
        if (/^node(?:\.exe)?$/i.test(bin) && i + 1 < tokens.length && CLI_JS_SCRIPT_RE.test(tokens[i + 1])) {
            if (i === 0 || CMD_WRAPPER_TOKEN_RE.test(tokens[i - 1])) {
                found.push(tokens.slice(i + 2));
            }
        }
    }
    return found;
}
function collectTlxInvocations(cmd) {
    const out = [];
    for (const seg of splitShellSegments(cmd)) {
        out.push(...extractTlxInvocationsFromSegment(seg));
    }
    return out;
}
export function parseTlxTaskStartSlug(cmd) {
    for (const args of collectTlxInvocations(cmd)) {
        if (args[0]?.toLowerCase() !== "task" || args[1]?.toLowerCase() !== "start")
            continue;
        const tail = args.slice(2);
        if (tail.length === 0)
            return { isStart: true };
        const { positional } = parseFlags(tail);
        return positional[0] ? { isStart: true, slug: positional[0] } : { isStart: true };
    }
    return { isStart: false };
}
export function isChainedTaskCreateAndStart(cmd) {
    for (const args of collectTlxInvocations(cmd)) {
        if (args[0]?.toLowerCase() === "task" && args[1]?.toLowerCase() === "create") {
            return true;
        }
    }
    return false;
}
export function matchSubagentForbiddenTaskCommand(cmd) {
    for (const args of collectTlxInvocations(cmd)) {
        if (args[0]?.toLowerCase() !== "task" || !args[1])
            continue;
        if (SUBAGENT_FORBIDDEN_TASK_SUB_RE.test(args[1])) {
            return args[1].toLowerCase();
        }
    }
    return null;
}
export function shouldBridgeSessionCommand(cmd) {
    if (cmd.includes("TLX_SESSION_ID"))
        return false;
    for (const args of collectTlxInvocations(cmd)) {
        if (args[0] && BRIDGEABLE_SUBCMD_RE.test(args[0])) {
            return true;
        }
    }
    return false;
}
export function rewriteSessionCommand(cmd, sessionId, platform = process.platform) {
    if (platform === "win32") {
        return `$env:TLX_SESSION_ID='${sessionId}'; ${cmd}`;
    }
    return `export TLX_SESSION_ID='${sessionId}'; ${cmd}`;
}
