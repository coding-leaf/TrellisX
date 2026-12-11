import path from "node:path";
import { parseFlags } from "../core/flags.js";
const NULL_SINK_RE = /^(?:\/dev\/null|nul|\$null)$/i;
const SINGLE_LEADING_ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(?:'([^']*)'|"([^"]*)"|(\S*))\s+/;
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
        if (ch === "&") {
            if (cmd[i + 1] === "&") {
                i += 1;
                if (cur.trim())
                    segments.push(cur.trim());
                cur = "";
                continue;
            }
            const prev = i > 0 ? cmd[i - 1] : "";
            const next = cmd[i + 1] ?? "";
            // Preserve redirections (`2>&1`, `>&2`, `<&0`, `&>`) and leading PowerShell call operator (`& "cmd"`)
            if (prev === ">" || prev === "<" || next === ">" || !cur.trim()) {
                cur += ch;
                continue;
            }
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
function tokenizeShellArgsWithMeta(segment) {
    const tokens = [];
    let i = 0;
    while (i < segment.length) {
        while (i < segment.length && /\s/.test(segment[i]))
            i += 1;
        if (i >= segment.length)
            break;
        let value = "";
        let quoted = false;
        const startsQuoted = segment[i] === "'" || segment[i] === '"';
        while (i < segment.length && !/\s/.test(segment[i])) {
            const ch = segment[i];
            if (ch === "'" || ch === '"') {
                quoted = true;
                const q = ch;
                i += 1;
                while (i < segment.length && segment[i] !== q) {
                    if (q === '"' && segment[i] === "\\" && segment[i + 1] === '"') {
                        value += '"';
                        i += 2;
                        continue;
                    }
                    value += segment[i];
                    i += 1;
                }
                if (i < segment.length && segment[i] === q)
                    i += 1;
            }
            else {
                value += ch;
                i += 1;
            }
        }
        tokens.push({ value, quoted, startsQuoted });
    }
    return tokens;
}
export function tokenizeShellArgs(segment) {
    return tokenizeShellArgsWithMeta(segment).map((t) => t.value);
}
function parseLeadingEnvAssignments(rawSeg) {
    let cur = rawSeg.trimStart();
    let envUser;
    let clearedEnvUser = false;
    while (true) {
        const m = cur.match(SINGLE_LEADING_ENV_ASSIGN_RE);
        if (!m)
            break;
        if (m[1] === "TLX_USER") {
            const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
            if (val) {
                envUser = val;
                clearedEnvUser = false;
            }
            else {
                envUser = undefined;
                clearedEnvUser = true;
            }
        }
        cur = cur.slice(m[0].length);
    }
    return { rest: cur.trim(), envUser, clearedEnvUser };
}
function stripLeadingEnvAssignments(rawSeg) {
    return parseLeadingEnvAssignments(rawSeg).rest;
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
const CMD_WRAPPER_TOKEN_RE = /^(?:npx|pnpx|exec|sudo|command|&)$/i;
const SHELL_EXEC_BIN_RE = /^(?:sh|bash|zsh|dash|ash|ksh|cmd(?:\.exe)?|pwsh(?:\.exe)?|powershell(?:\.exe)?)$/i;
const WINDOWS_SHELL_BIN_RE = /^(?:cmd|pwsh|powershell)(?:\.exe)?$/i;
const PWSH_VALUE_FLAGS = new Set([
    "-executionpolicy",
    "-ep",
    "-windowstyle",
    "-w",
    "-workingdirectory",
    "-wd",
    "-configurationname",
    "-inputformat",
    "-outputformat",
    "-settingsfile",
]);
const SHELL_INLINE_FLAG_RE = /^(?:-[a-z]*c|\/c|-command)$/i;
const CLI_JS_SCRIPT_RE = /(?:^|\/)(?:\.trellis\/bin|trellisx\/dist)\/cli\.js$/i;
const BRIDGEABLE_SUBCMD_RE = /^(?:task|spec|diff-tests)$/i;
const ENV_ASSIGN_TOKEN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const REDIRECT_SELF_CONTAINED_RE = /^(?:\d+|\*)?(?:>&\d+|&>>?\S+|>>?\S+|<<?\S+)$/;
const REDIRECT_OPERATOR_RE = /^(?:\d+|\*)?(?:>>?|<<?|<&|>&|&>>?)$/;
const NODE_INLINE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c", "--check", "--run"]);
const NODE_VALUE_FLAGS = new Set([
    "--allow-fs-read",
    "--allow-fs-write",
    "--build-snapshot-config",
    "--conditions",
    "--cpu-prof-dir",
    "--cpu-prof-interval",
    "--cpu-prof-name",
    "--diagnostic-dir",
    "--disable-proto",
    "--disable-warning",
    "--dns-result-order",
    "--env-file",
    "--env-file-if-exists",
    "--experimental-config-file",
    "--experimental-default-type",
    "--experimental-loader",
    "--experimental-policy",
    "--experimental-sea-config",
    "--experimental-test-isolation",
    "--heap-prof-dir",
    "--heap-prof-interval",
    "--heap-prof-name",
    "--heapsnapshot-near-heap-limit",
    "--heapsnapshot-signal",
    "--icu-data-dir",
    "--import",
    "--input-type",
    "--inspect-port",
    "--inspect-publish-uid",
    "--loader",
    "--localstorage-file",
    "--max-http-header-size",
    "--max-old-space-size-percentage",
    "--network-family-autoselection-attempt-timeout",
    "--openssl-config",
    "--policy-integrity",
    "--redirect-warnings",
    "--report-dir",
    "--report-directory",
    "--report-filename",
    "--report-signal",
    "-r",
    "--require",
    "--secure-heap",
    "--secure-heap-min",
    "--snapshot-blob",
    "--test-concurrency",
    "--test-coverage-branches",
    "--test-coverage-exclude",
    "--test-coverage-functions",
    "--test-coverage-include",
    "--test-coverage-lines",
    "--test-name-pattern",
    "--test-reporter",
    "--test-reporter-destination",
    "--test-shard",
    "--test-skip-pattern",
    "--test-timeout",
    "--title",
    "--tls-cipher-list",
    "--tls-keylog",
    "--trace-event-categories",
    "--trace-event-file-pattern",
    "--trace-require-module",
    "--unhandled-rejections",
    "--use-largepages",
    "--v8-pool-size",
    "--watch-kill-signal",
    "--watch-path",
]);
function stripShellRedirectionArgs(tokens) {
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (!tok.startsQuoted) {
            if (REDIRECT_SELF_CONTAINED_RE.test(tok.value))
                continue;
            if (REDIRECT_OPERATOR_RE.test(tok.value)) {
                i += 1;
                continue;
            }
        }
        out.push(tok.value);
    }
    return out;
}
function normalizePosixScriptPath(raw) {
    return path.posix.normalize(raw.replace(/\\/g, "/"));
}
function executableBaseName(raw) {
    return path.posix.basename(raw.replace(/\\/g, "/")).toLowerCase();
}
function applySegmentEnvUser(seg, current) {
    const trimmed = seg.trim();
    if (!trimmed)
        return current;
    if (/^unset\s+.*\bTLX_USER\b/.test(trimmed) || /^remove-item\s+env:[\\/]?TLX_USER\b/i.test(trimmed)) {
        return { value: undefined, cleared: true };
    }
    const psMatch = trimmed.match(/^\$env:TLX_USER\s*=\s*(?:'([^']*)'|"([^"]*)"|([^\s;]+))$/i);
    if (psMatch) {
        const val = (psMatch[1] ?? psMatch[2] ?? psMatch[3] ?? "").trim();
        return !val || /^\$null$/i.test(val)
            ? { value: undefined, cleared: true }
            : { value: val, cleared: false };
    }
    const cmdSetMatch = trimmed.match(/^set\s+(?:"TLX_USER=([^"]*)"|TLX_USER=(.*))$/i);
    if (cmdSetMatch) {
        const val = (cmdSetMatch[1] ?? cmdSetMatch[2] ?? "").trim();
        return val ? { value: val, cleared: false } : { value: undefined, cleared: true };
    }
    const exportMatch = trimmed.match(/^export\s+(.+)$/);
    if (exportMatch) {
        let next = current;
        const assignRe = /([A-Za-z_][A-Za-z0-9_]*)=(?:'([^']*)'|"([^"]*)"|(\S*))/g;
        let m;
        while ((m = assignRe.exec(exportMatch[1])) !== null) {
            if (m[1] === "TLX_USER") {
                const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
                next = val ? { value: val, cleared: false } : { value: undefined, cleared: true };
            }
        }
        return next;
    }
    return current;
}
function findNodeScriptArgIndex(tokens, nodeIdx) {
    for (let j = nodeIdx + 1; j < tokens.length; j += 1) {
        const tok = tokens[j].value;
        if (tok === "--") {
            return j + 1 < tokens.length ? j + 1 : -1;
        }
        if (!tok.startsWith("-")) {
            return j;
        }
        if (tok === "-C") {
            j += 1;
            continue;
        }
        const lower = tok.toLowerCase();
        const flagName = lower.split("=", 1)[0];
        if (NODE_INLINE_FLAGS.has(flagName)) {
            return -1;
        }
        if (!tok.includes("=") && NODE_VALUE_FLAGS.has(flagName)) {
            j += 1;
        }
    }
    return -1;
}
function extractTlxInvocationsFromSegment(rawSeg, depth = 0, inheritedEnv = { cleared: false }) {
    if (depth > 2)
        return [];
    const { rest: seg, envUser: leadingEnvUser, clearedEnvUser } = parseLeadingEnvAssignments(rawSeg);
    if (!seg)
        return [];
    let envState = clearedEnvUser
        ? { value: undefined, cleared: true }
        : leadingEnvUser !== undefined
            ? { value: leadingEnvUser, cleared: false }
            : inheritedEnv;
    const tokens = tokenizeShellArgsWithMeta(seg);
    const found = [];
    let inEnv = false;
    outer: for (let i = 0; i < tokens.length; i += 1) {
        const rawTok = tokens[i].value;
        const binBase = executableBaseName(rawTok);
        if (binBase === "env" && !inEnv) {
            inEnv = true;
            continue;
        }
        if (inEnv) {
            if (rawTok === "-i" || rawTok === "--ignore-environment") {
                envState = { value: undefined, cleared: true };
                continue;
            }
            if (rawTok === "-u" || rawTok === "--unset" || rawTok === "-C" || rawTok === "--chdir") {
                if ((rawTok === "-u" || rawTok === "--unset") && tokens[i + 1]?.value === "TLX_USER") {
                    envState = { value: undefined, cleared: true };
                }
                i += 1;
                continue;
            }
            if (rawTok.startsWith("--unset=")) {
                if (rawTok.slice(8) === "TLX_USER") {
                    envState = { value: undefined, cleared: true };
                }
                continue;
            }
            if (rawTok.startsWith("-")) {
                continue;
            }
            const envAssign = rawTok.match(ENV_ASSIGN_TOKEN_RE);
            if (envAssign) {
                if (envAssign[1] === "TLX_USER") {
                    const val = envAssign[2].trim();
                    envState = val ? { value: val, cleared: false } : { value: undefined, cleared: true };
                }
                continue;
            }
            inEnv = false;
        }
        // Handle inline env assignments after wrappers like `sudo TLX_USER=bob ...`
        if (!tokens[i].startsQuoted) {
            const envAssign = rawTok.match(ENV_ASSIGN_TOKEN_RE);
            if (envAssign) {
                if (envAssign[1] === "TLX_USER") {
                    const val = envAssign[2].trim();
                    envState = val ? { value: val, cleared: false } : { value: undefined, cleared: true };
                }
                continue;
            }
        }
        if (binBase === "pnpm" && tokens[i + 1]?.value.toLowerCase() === "exec") {
            i += 1;
            continue;
        }
        if (CMD_WRAPPER_TOKEN_RE.test(binBase)) {
            continue;
        }
        if (SHELL_EXEC_BIN_RE.test(binBase)) {
            const isWinShell = WINDOWS_SHELL_BIN_RE.test(binBase);
            for (let j = i + 1; j < tokens.length; j += 1) {
                const flagTok = tokens[j].value;
                if (SHELL_INLINE_FLAG_RE.test(flagTok) && j + 1 < tokens.length) {
                    const scriptBody = tokens[j + 1].value;
                    if (/\s/.test(scriptBody)) {
                        found.push(...collectTlxInvocations(scriptBody, depth + 1, envState));
                        break;
                    }
                    if (isWinShell) {
                        i = j;
                        continue outer;
                    }
                    break;
                }
                if (isWinShell && PWSH_VALUE_FLAGS.has(flagTok.toLowerCase()) && j + 1 < tokens.length) {
                    j += 1;
                    continue;
                }
                if (!flagTok.startsWith("-") && !flagTok.startsWith("/")) {
                    break;
                }
            }
            break;
        }
        if (binBase === "tlx" || binBase === "tlx.cmd" || binBase === "tlx.ps1") {
            found.push({
                args: stripShellRedirectionArgs(tokens.slice(i + 1)),
                ...(envState.value ? { envUser: envState.value } : {}),
                ...(envState.cleared ? { envUserCleared: true } : {}),
            });
            break;
        }
        if (binBase === "node" || binBase === "node.exe") {
            const scriptIdx = findNodeScriptArgIndex(tokens, i);
            if (scriptIdx !== -1 && CLI_JS_SCRIPT_RE.test(normalizePosixScriptPath(tokens[scriptIdx].value))) {
                found.push({
                    args: stripShellRedirectionArgs(tokens.slice(scriptIdx + 1)),
                    ...(envState.value ? { envUser: envState.value } : {}),
                    ...(envState.cleared ? { envUserCleared: true } : {}),
                });
            }
            break;
        }
        break;
    }
    return found;
}
function collectTlxInvocations(cmd, depth = 0, initialEnv = { cleared: false }) {
    const out = [];
    let carriedEnv = initialEnv;
    for (const seg of splitShellSegments(cmd)) {
        carriedEnv = applySegmentEnvUser(seg, carriedEnv);
        out.push(...extractTlxInvocationsFromSegment(seg, depth, carriedEnv));
    }
    return out;
}
export function parseTlxTaskStarts(cmd) {
    const out = [];
    for (const { args, envUser, envUserCleared } of collectTlxInvocations(cmd)) {
        if (args[0]?.toLowerCase() !== "task" || args[1]?.toLowerCase() !== "start")
            continue;
        const tail = args.slice(2);
        const { positional, flags } = tail.length > 0 ? parseFlags(tail) : { positional: [], flags: {} };
        const slug = positional[0];
        const owner = typeof flags.user === "string" && flags.user.trim() ? flags.user.trim() : undefined;
        out.push({
            ...(slug ? { slug } : {}),
            ...(owner ? { owner } : {}),
            ...(envUser ? { envUser } : {}),
            ...(envUserCleared ? { envUserCleared: true } : {}),
        });
    }
    return out;
}
export function parseTlxTaskStartSlug(cmd) {
    const starts = parseTlxTaskStarts(cmd);
    if (starts.length === 0)
        return { isStart: false };
    const first = starts[0];
    return {
        isStart: true,
        ...(first.slug ? { slug: first.slug } : {}),
        ...(first.owner ? { owner: first.owner } : {}),
        ...(first.envUser ? { envUser: first.envUser } : {}),
        ...(first.envUserCleared ? { envUserCleared: true } : {}),
    };
}
export function isChainedTaskCreateAndStart(cmd) {
    for (const { args } of collectTlxInvocations(cmd)) {
        if (args[0]?.toLowerCase() === "task" && args[1]?.toLowerCase() === "create") {
            return true;
        }
    }
    return false;
}
export function matchSubagentForbiddenTaskCommand(cmd) {
    for (const { args } of collectTlxInvocations(cmd)) {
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
    for (const { args } of collectTlxInvocations(cmd)) {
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
