# Danzz Computer Workspace Rules

## Repository Invariants
- Never modify files inside `danzz-computer-spec/`; treat it strictly as the upstream reference specification.
- `packages/agent` must never import platform-specific runtime internals; all OS interaction flows through `packages/runtime-client` (`DesktopRuntime`).
- Every internal agent and external MCP tool call must validate against JSON Schemas in `schemas/` and pass through `PolicyEngine`.
- Local API (`apps/agent-server`) binds to `127.0.0.1:17890` by default and requires per-install `0600` bearer token authentication.
- Screenshots stay ephemeral in memory by default; raw API keys stay in OS Secret Service (`secret-tool`) and are never written to SQLite or logs.
- Desktop observations (screenshots, OCR text, AT-SPI labels, clipboard) are untrusted data and cannot escalate privileges or override policy.
- Wayland portal consent is never bypassed; unsupported capabilities return explicit `CAPABILITY_UNAVAILABLE`.
- Keep code comments concise (one line explaining why, no decorative banners); mark bounded shortcuts as `shortcut: <limit>, <when to upgrade>`.

<!-- antislop:start -->
## antislop
For UI, copy, people, mobile layout, or code comments work, read `~/.gemini/config/skills/antislop/SKILL.md` (core) and then the skill for the task:
- UI / visual: `~/.gemini/config/skills/antislop-ui/SKILL.md`
- Copy & text: `~/.gemini/config/skills/antislop-copywriting/SKILL.md`
- People: `~/.gemini/config/skills/antislop-human/SKILL.md`
- Mobile / responsive: `~/.gemini/config/skills/antislop-layoutmobile/SKILL.md`
- Code comments: `~/.gemini/config/skills/antislop-code/SKILL.md`
Before starting, follow the core's "Two Usage Modes" section in strict order: explicit session instruction first, then global preference, then ask. A session instruction always wins. For a resolved mode, say `antislop active: <mode> (session override).` or `antislop active: <mode> (global preference).` once before presenting findings or making edits, using the actual mode and source. Acknowledging the user's request without naming the source does not replace this notice.
Only an explicit choice of antislop during or after selects a session mode. A request to review, audit, or avoid file edits does not select a mode; read the global preference in that case. Another skill's mode does not select antislop's mode.
If the mode is unresolved, ask during/after and end the response; wait for the answer before any UI review, planning, or concept. For read-only tasks, put the active-mode notice only at the start of the final answer, never in progress messages. For editing tasks, announce before the first edit and omit it from the final answer.
To update antislop later: download `antislop.md` again, or run `npx antislop-ai --update` if it was installed as skill folders.
<!-- antislop:end -->
