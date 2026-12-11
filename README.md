# Vanta

Vanta is a local-first desktop automation gateway and operator workbench for AI agents. It connects native desktop runtimes (Linux Wayland via XDG Portals, PipeWire, AT-SPI2, and XWayland; plus Windows 10/11 via Win32 `SendInput`, GDI+ screen capture, and UI Automation) with an OpenAI-compatible + CLI-backed autonomous agent runner, a local REST/WebSocket/MJPEG API, an MCP STDIO server, and a Tauri 2 + React desktop UI.

## Platform Support

| Platform / Desktop | Host Control & Capture | Isolated Virtual Desktop | Credential Store | Notes |
| --- | --- | --- | --- | --- |
| **Linux (GNOME Wayland: Fedora, Debian, Ubuntu, Arch)** | Full | Full (headless Mutter) | OS Keyring (`secret-tool`) | Primary tested desktop target (Tauri UI + native Rust runtime) |
| **Linux (KDE Plasma / Hyprland / Other Wayland)** | Portal-backed (ScreenCast + RemoteDesktop + AT-SPI2) | Requires `mutter` + `Xwayland` | OS Keyring (`secret-tool`) | Requires `xdg-desktop-portal-kde` / `xdg-desktop-portal-hyprland` |
| **Windows 10 / 11** | Full (`WindowsDesktopRuntime`: Win32 + GDI+ + UI Automation) | Not applicable | Windows DPAPI (`CurrentUser`) | Gateway + MCP + REST/MJPEG run natively via Node.js |
| **Linux X11 / macOS** | Roadmap | Roadmap | Roadmap | Architecture is abstracted via `DesktopRuntime` |

## What Vanta Does

- **Observe the desktop safely**: Full-resolution verification screenshots (`POST /api/v1/screenshots`) with optional labeled coordinate grid overlay (`grid: true`, `grid_step`), live MJPEG desktop streaming up to 60 FPS (`GET /api/v1/stream`), AT-SPI2 / Windows UIA accessibility tree inspection, and Tesseract OCR.
- **Control desktop input with policy enforcement**: Pointer click/move/scroll/drag (with automatic display-local coordinate translation when `display_id` is passed), keyboard typing, key chords, clipboard read/write, process list/launch/kill, desktop notifications, and shell execution (23 schema-validated core tools + 2 runtime mode tools).
- **Keep the human in control**:
  - **Security Profile Presets** (`read_only`, `safe`, `full`) and **per-tool overrides** (`allow`, `ask`, `deny`) plus separate approval policies for **Autonomous Tasks** (`POST /tasks`) and **Direct External Actions** (`POST /actions`).
  - SHA-256 argument-bound approvals with 5-minute TTL, desktop notifications (`notify-send`), and a one-click **Emergency Stop All Tasks** action in the system tray.
  - **Privacy & Excluded Apps**: Block AI agents from seeing, listing, clicking, typing into, or launching selected apps (masked solid black in screenshots and live streams, enforced even in YOLO mode).
  - **Per-Monitor Access Control**: Restrict agent observation and clicks to specific monitors (`allowed_displays`) and reset GNOME portal share tokens from Settings.
- **Isolated Virtual Desktop Mode (Zero Cursor Conflict)**:
  - Switch between `host` desktop and an isolated headless Mutter virtual display (`virtual-0`) from Settings, `POST /api/v1/runtime/mode`, or the `runtime.set_mode` MCP tool so AI agents can launch, click, and type in GUI apps without moving your physical mouse cursor.
- **Connect any LLM or external agent**:
  - Dedicated **LLM** tab with auto-detection and 1-click connect for local OpenAI-compatible providers (`OpenCode`, `Hermes`, `OMP`, `Ollama`, `LM Studio`, `LiteLLM`, `VansRouter`) and direct CLI bridge support (`OpenCode-Hop`).
  - Dedicated **Connect** tab with Tailscale Private HTTPS Proxy helpers, live-generated external agent API prompts, and Gateway-backed MCP STDIO configuration.

## Architecture

- `runtimes/linux/`: Rust workspace (`danzz-runtime-proto` and `danzz-runtime-linux`). Interactive session daemon for Linux Wayland (`GNOME`, `KDE Plasma`, `Hyprland`, and other XDG Portal compositors) using `ScreenCast` + `RemoteDesktop` portals (`ashpd`), PipeWire frame capture with JPEG downscaling and pixel redaction, AT-SPI2 + XWayland (`wmctrl`) window listing, and Unix Domain Socket RPC (`0600`, `SO_PEERCRED` peer UID verification).
- `schemas/`: JSON Schema Draft 2020-12 definitions for all 23 core desktop/system tools, capabilities, and WebSocket event envelopes.
- `packages/contracts`: Shared TypeScript contracts and `Ajv2020` schema validation.
- `packages/runtime-client`: `UdsDesktopRuntime` (with RPC ping heartbeat and auto-recovery watchdog), `VirtualDesktopRuntime` (headless Mutter + Xwayland isolated display), `SwitchableDesktopRuntime`, `WindowsDesktopRuntime` (Win32 `SendInput`, multi-monitor GDI+ capture, UI Automation), and `FakeDesktopRuntime`.
- `packages/vision`: `EphemeralScreenshotStore` (in-memory ring buffer, never written to disk by default), `TesseractOcrEngine`, and untrusted observation wrapping.
- `packages/agent`: `SqliteStore` (`node:sqlite`), `LibsecretStore` (Linux OS Secret Service via `secret-tool`), `WindowsDpapiSecretStore` (Windows DPAPI `CurrentUser`), `PolicyEngine`, `PrivacyGuard`, `ToolRegistry`, `OpenAICompatProvider`, `OpenCodeHopProvider`, `EventBus`, and `AgentRunner`.
- `apps/agent-server`: Local HTTP/WS/MJPEG gateway (`127.0.0.1:17890` by default) with per-install `0600` bearer token authentication, RPC health probe (`/api/v1/health/rpc`), runtime mode switching (`/api/v1/runtime/mode`), and emergency stop (`/api/v1/emergency-stop`).
- `apps/mcp-server`: MCP STDIO server supporting both direct runtime mode and gateway-backed mode (`--gateway http://127.0.0.1:17890`) with Virtual Desktop switching (`runtime.get_mode`, `runtime.set_mode`).
- `skills/vanta/SKILL.md`: Built-in agent skill teaching AI coding agents how to use Vanta MCP tools, Virtual Desktop Mode, coordinate rules, and privacy guardrails.
- `scripts/install-agent-integrations.mjs`: One-command installer for registering Vanta MCP and the Vanta skill across local agents.
- `apps/desktop`: Tauri 2 + React operator workbench with single-instance UDS lock, system tray, live observation preview with pointer overlay, Activity/Audit export (JSON/CSV), Connect, LLM, and Settings views.

## Security & Privacy Model

- Local gateway binds to `127.0.0.1:17890` by default and requires a `0600` bearer token (`~/.local/share/danzz-computer/auth.token`).
- LLM API keys are stored in the OS Secret Service (`libsecret` / `secret-tool` on Linux) or encrypted via Windows DPAPI (`CurrentUser` on Windows) and are never written to SQLite, logs, or returned over HTTP.
- Screenshots stay ephemeral in RAM by default.
- Desktop observations (screenshots, OCR text, AT-SPI labels, clipboard) are treated as untrusted data and cannot override policy or escalate privileges.
- Wayland portal consent is never bypassed; unsupported capabilities return explicit `CAPABILITY_UNAVAILABLE`.

## System Requirements

### Linux (Fedora / Debian / Ubuntu / Arch)

- Node.js `>= 22` (for built-in `node:sqlite`) and `pnpm` `9+`
- Rust (`rustc` and `cargo`) and `clang`
- PipeWire, `xdg-desktop-portal-gnome` (or `xdg-desktop-portal-kde` / `xdg-desktop-portal-hyprland`), `at-spi2-core`, `libsecret` (`secret-tool`), and optional `wmctrl` for XWayland window listing
- For isolated Virtual Desktop Mode: `mutter`, `Xwayland`, `xdotool`, `wmctrl`, and `imagemagick` (`import` / `convert`)

**Fedora:**
```bash
sudo dnf install -y \
  webkit2gtk4.1-devel \
  javascriptcoregtk4.1-devel \
  librsvg2-devel \
  libayatana-appindicator-gtk3-devel \
  tesseract \
  tesseract-devel
```

**Debian / Ubuntu:**
```bash
sudo apt install -y \
  libwebkit2gtk-4.1-dev \
  librsvg2-dev \
  libayatana-appindicator3-dev \
  tesseract-ocr \
  libtesseract-dev \
  libsecret-tools \
  wmctrl \
  xdotool \
  imagemagick
```

### Windows 10 / 11

- Node.js `>= 22` and `pnpm` `9+`
- Built-in Windows PowerShell (.NET Framework / Win32 APIs, no extra native runtime install required)

## Quickstart

### Linux
```bash
# 1. Install workspace dependencies
pnpm install

# 2. Build TypeScript packages and apps
pnpm -r build

# 3. Build native Linux runtime (Rust)
cargo build --manifest-path runtimes/linux/Cargo.toml

# 4. Build desktop app (Tauri 2)
pnpm --filter @danzz/desktop tauri build --debug --no-bundle

# 5. Launch Vanta (auto-spawns runtime + gateway)
./vanta
# or install a GNOME desktop entry:
pnpm run install:launcher
```

### Windows (PowerShell)
```powershell
# 1. Install dependencies and build
pnpm install
pnpm -r build

# 2. Start the Vanta Gateway (auto-selects WindowsDesktopRuntime + DPAPI secret store)
node apps/agent-server/dist/index.js --port 17890

# 3. (Optional) Register Vanta MCP + skill in your local coding agents
node scripts/install-agent-integrations.mjs
```

Note: On Windows, the Gateway (`apps/agent-server`), MCP STDIO server (`apps/mcp-server`), and REST/MJPEG API run natively via Node.js. The Tauri desktop shell single-instance lock (`apps/desktop/src-tauri`) currently targets Linux (`UnixListener`); on Windows you can run the web workbench UI with `pnpm --filter @danzz/desktop dev`.

## Environment Variables

- `VANTA_HOST` / `VANTA_PORT`: Gateway bind address and port (default `127.0.0.1` and `17890`)
- `VANTA_DB_PATH` / `VANTA_TOKEN_PATH`: Override SQLite database or bearer token path
- `VANTA_GATEWAY_URL` / `VANTA_TOKEN`: Gateway URL and bearer token for `apps/mcp-server` (auto-reads `~/.local/share/danzz-computer/auth.token` by default)

## Verification & Tests

```bash
pnpm run lint:design
pnpm -r typecheck
pnpm -r test
cargo test --manifest-path runtimes/linux/Cargo.toml
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
```

## Connecting Local Coding Agents (MCP + Skill)

Vanta ships with a **Gateway-backed MCP STDIO server** (`apps/mcp-server`) and a built-in **Agent Skill** ([skills/vanta/SKILL.md](skills/vanta/SKILL.md)) so local coding agents can see screens, click buttons, type text, and switch into isolated Virtual Desktop Mode without Tailscale or manual curl calls.

### One-Command Installer

After running `pnpm -r build`, register the `vanta` MCP server and install `skills/vanta` into all detected agents on your machine (**Antigravity**, **Gemini CLI**, **Hermes**, **OpenCode / OpenCode-Hop**, **OMP**, **Claude Code**, **Codex**, **Cursor**, and **OpenBot**):

```bash
# Preview what will be installed
node scripts/install-agent-integrations.mjs --dry-run

# Install MCP config + Vanta skill into all detected agents
node scripts/install-agent-integrations.mjs
```

Optional flags:
- `--gateway <url>`: Target gateway URL (default `http://127.0.0.1:17890`)
- `--scopes <list>`: Comma-separated MCP scopes from `observe,interact,execute` (default `observe,interact,execute`)

Restart your agent/IDE after installing, and make sure the **Vanta desktop app** is running when invoking GUI tools.

### Why Use `--gateway` Mode?

Passing `--gateway http://127.0.0.1:17890` connects MCP calls through Vanta's local gateway (auto-reading `~/.local/share/danzz-computer/auth.token` or `VANTA_TOKEN`) instead of opening a separate UDS connection:

- Exposes all **23 core desktop/system tools** (including `clipboard.read`, `clipboard.write`, `process.list`, `process.kill`, `desktop.notify`) plus `runtime.get_mode` and `runtime.set_mode` (`host` / `virtual` switching).
- Also available directly over **Streamable HTTP MCP** at `POST /api/v1/mcp` (local or over Tailscale Serve with `Authorization: Bearer <TOKEN>`) for remote MCP clients and web agents.
- Returns `computer.screenshot` directly as a native MCP `image` content block alongside coordinate metadata.
- Respects Vanta Workbench settings: **Virtual Desktop Mode**, `blocked_apps`, `allowed_displays`, approval popups / Direct YOLO, and Activity logs.
- Advertises tool schemas immediately at IDE startup even before Vanta is opened (and returns a clear `RUNTIME_DISCONNECTED` hint if Vanta is closed when called).

### Manual MCP Configuration Examples

**Antigravity (`~/.gemini/antigravity/mcp_config.json`), Gemini CLI (`~/.gemini/settings.json`), OMP (`~/.omp/agent/mcp.json`), Claude Code (`~/.claude.json`), or Cursor (`~/.cursor/mcp.json`):**

```json
{
  "mcpServers": {
    "vanta": {
      "command": "node",
      "args": [
        "/path/to/Vanta/apps/mcp-server/dist/index.js",
        "--transport",
        "stdio",
        "--gateway",
        "http://127.0.0.1:17890",
        "--scopes",
        "observe,interact,execute"
      ]
    }
  }
}
```

**Hermes (`~/.hermes/config.yaml` under `mcp_servers:`):**

```yaml
  vanta:
    command: node
    args:
      - /path/to/Vanta/apps/mcp-server/dist/index.js
      - --transport
      - stdio
      - --gateway
      - http://127.0.0.1:17890
      - --scopes
      - observe,interact,execute
    enabled: true
```

**OpenCode / OpenCode-Hop (`~/.config/opencode/opencode.json` under `mcp.servers`):**

```json
{
  "vanta": {
    "type": "local",
    "command": [
      "node",
      "/path/to/Vanta/apps/mcp-server/dist/index.js",
      "--transport",
      "stdio",
      "--gateway",
      "http://127.0.0.1:17890",
      "--scopes",
      "observe,interact,execute"
    ]
  }
}
```

**Codex (`~/.codex/config.toml`):**

```toml
[mcp_servers.vanta]
command = "node"
args = ["/path/to/Vanta/apps/mcp-server/dist/index.js", "--transport", "stdio", "--gateway", "http://127.0.0.1:17890", "--scopes", "observe,interact,execute"]
startup_timeout_sec = 30
```

## API & MCP Quick Reference

All `/api/v1/*` endpoints (except `GET /health`) require `Authorization: Bearer <TOKEN>`.

- `GET /api/v1/health/rpc` - Live runtime RPC ping and latency (`healthy`, `hung`, `disconnected`)
- `GET /api/v1/runtime/mode` and `POST /api/v1/runtime/mode` - Check or switch between `host` and isolated `virtual` desktop mode
- `GET /api/v1/displays` and `GET /api/v1/windows` - Active monitors and visible windows
- `GET /api/v1/stream?display_id=<id>&fps=5&max_width=1280&quality=70` - Live MJPEG stream (`1-60` FPS)
- `POST /api/v1/mcp` - Streamable HTTP MCP JSON-RPC endpoint (`initialize`, `tools/list`, `tools/call`) with dynamic policy filtering
- `POST /api/v1/screenshots` - Full-resolution verification capture with `display_origin` and optional `grid: true` coordinate overlay
- `POST /api/v1/actions` - Direct tool execution (`computer.click`, `computer.type_text`, `a11y.get_tree`, etc.)
- `POST /api/v1/tasks` - Autonomous multi-step task execution
- `POST /api/v1/emergency-stop` - Immediately cancel all active tasks
- `GET /api/v1/tools` - Live JSON Schemas for all registered tools

For a standalone MCP JSON template, see [examples/mcp-config.json](examples/mcp-config.json).

## License

MIT. See [LICENSE](LICENSE) for details.
