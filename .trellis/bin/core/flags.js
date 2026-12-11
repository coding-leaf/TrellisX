const BOOLEAN_FLAGS = new Set(["force", "f", "help", "h", "json", "strict", "with-agy"]);
export function parseFlags(args) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i];
        if (tok.startsWith("--")) {
            const body = tok.slice(2);
            const eqIdx = body.indexOf("=");
            if (eqIdx > 0) {
                const key = body.slice(0, eqIdx);
                const val = body.slice(eqIdx + 1);
                flags[key] = val;
            }
            else if (BOOLEAN_FLAGS.has(body)) {
                flags[body] = true;
            }
            else if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
                flags[body] = args[i + 1];
                i += 1;
            }
            else {
                flags[body] = true;
            }
        }
        else if (tok === "-f" || tok === "-h") {
            flags[tok.slice(1)] = true;
        }
        else {
            positional.push(tok);
        }
    }
    return { positional, flags };
}
