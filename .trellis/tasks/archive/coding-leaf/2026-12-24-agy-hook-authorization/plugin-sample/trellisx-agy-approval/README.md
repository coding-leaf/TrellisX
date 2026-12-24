# Minimal Antigravity Approval Plugin Sample (`trellisx-agy-approval`)

Agent Plugins 1.1.0 minimal portable plugin for Antigravity App and CLI TUI `UserPromptSubmit`.
Do **not** install into `~/.gemini/config/`; load manually inside an isolated workspace only.

## Manual Load in an Isolated Repo

1. Initialize the isolated repo with TrellisX hooks and enhanced policy:
   - `node .trellis/bin/cli.js init --hooks` (needed so native `PreToolUse` bridges `TLX_SESSION_ID`)
   - Write `.trellis/policy.json`: `{"version": 1, "authorization": "required"}`
2. Copy `trellisx-agy-approval/` into `<isolated-repo>/.agents/plugins/trellisx-agy-approval/`.
3. Validate with Antigravity CLI:
   - `agy plugin validate <isolated-repo>/.agents/plugins/trellisx-agy-approval --strict --json`
4. Open a new Antigravity App or CLI TUI session in `<isolated-repo>` (trusting hooks/plugin when prompted).

## Disable or Remove

- Temporarily disable: add `"disabled": true` to `.agents/plugins/trellisx-agy-approval/plugin.json` (or set `TLX_DISABLE_HOOKS=1`).
- Remove: delete `.agents/plugins/trellisx-agy-approval/`.
