import { useCallback, useEffect, useRef, useState } from "react";
import type { ApprovalMode, DisplayInfo } from "@danzz/contracts";
import {
  IconCheck,
  IconCopy,
  IconDownload,
  IconExternalLink,
  IconGlobe,
  IconKey,
  IconRefresh,
  IconShield,
  IconShieldAlert,
  IconShieldCheck,
  IconWifi,
  IconWifiOff,
  IconX,
  IconZap
} from "../../components/Icons.js";
import { StateBox } from "../../components/StateBox.js";
import {
  AgentApiClient,
  ApiError,
  type ExternalAgentRecord,
  type RemoteAccessInfo,
  type TailscaleState,
  type ToolCatalogEntry
} from "../../lib/api-client.js";

interface ConnectViewProps {
  client: AgentApiClient;
  onAuthRequired: () => void;
  onNotify?: (message: string, variant?: "ok" | "warn" | "err") => void;
  approvalMode?: ApprovalMode | "always_ask";
  onApprovalModeChange?: (mode: ApprovalMode | "always_ask") => void;
  directApprovalMode?: ApprovalMode | "always_ask";
  onDirectApprovalModeChange?: (mode: ApprovalMode | "always_ask") => void;
}

interface SnippetCard {
  id: string;
  title: string;
  note: string;
  content: string;
}

function getTailscaleBadge(state: TailscaleState): {
  label: string;
  className: string;
} {
  switch (state) {
    case "connected":
      return { label: "Connected", className: "badge-ok" };
    case "stopped":
      return { label: "Stopped", className: "badge-warn" };
    case "needs_login":
      return { label: "Needs Login", className: "badge-warn" };
    case "not_installed":
      return { label: "Not Installed", className: "badge-err" };
    default:
      return { label: "Error", className: "badge-err" };
  }
}

async function copyStringToClipboard(value: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  document.body.removeChild(textarea);
}

export function ConnectView({
  client,
  onAuthRequired,
  onNotify,
  approvalMode = "risk_based",
  onApprovalModeChange,
  directApprovalMode = "risk_based",
  onDirectApprovalModeChange
}: ConnectViewProps) {
  const [info, setInfo] = useState<RemoteAccessInfo | null>(null);
  const [tools, setTools] = useState<ToolCatalogEntry[]>([]);
  const [displays, setDisplays] = useState<DisplayInfo[]>([]);
  const [externalMode, setExternalMode] = useState<"auto" | "approve">("auto");
  const [externalClients, setExternalClients] = useState<ExternalAgentRecord[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState("");

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState("");
  const [actionError, setActionError] = useState("");
  const [pendingAuthUrl, setPendingAuthUrl] = useState<string | null>(null);

  const [includeLiveToken, setIncludeLiveToken] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const loadRemoteAccess = useCallback(async () => {
    setLoadState("loading");
    setLoadError("");
    try {
      const [res, toolsRes, displaysRes, extRes] = await Promise.all([
        client.getRemoteAccess(),
        client.getTools().catch(() => ({ tools: [] })),
        client.getDisplays().catch(() => ({ displays: [] })),
        client.getExternalAgents().catch(() => ({ mode: "auto" as const, clients: [] }))
      ]);
      setInfo(res);
      setTools(Array.isArray(toolsRes.tools) ? toolsRes.tools : []);
      setDisplays(Array.isArray(displaysRes.displays) ? displaysRes.displays : []);
      setExternalMode(extRes.mode === "approve" ? "approve" : "auto");
      setExternalClients(Array.isArray(extRes.clients) ? extRes.clients : []);
      setPendingAuthUrl(res.tailscale.auth_url);
      setLoadState("ready");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setLoadError(err instanceof Error ? err.message : String(err));
      setLoadState("error");
    }
  }, [client, onAuthRequired]);

  useEffect(() => {
    void loadRemoteAccess();
  }, [loadRemoteAccess]);

  async function runAction(
    label: string,
    fn: () => Promise<{ remote_access: RemoteAccessInfo; action_message: string; auth_url?: string | null }>
  ) {
    setBusyAction(label);
    setActionMessage("");
    setActionError("");
    try {
      const res = await fn();
      setInfo(res.remote_access);
      setPendingAuthUrl(res.auth_url ?? res.remote_access.tailscale.auth_url);
      setActionMessage(res.action_message);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleOpenUrl(url: string) {
    setBusyAction("open-url");
    setActionMessage("");
    setActionError("");
    try {
      await client.openRemoteAccessUrl(url);
      setActionMessage(`Opened ${url} in browser.`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCommandApprovalToggle(nextMode: "risk_based" | "yolo") {
    setBusyAction("command-mode");
    setActionError("");
    try {
      await client.updateSettings({ approval_mode: nextMode });
      onApprovalModeChange?.(nextMode);
      const msg =
        nextMode === "yolo"
          ? "Task YOLO enabled: autonomous /tasks run without approval."
          : "Task Risk-based enabled: autonomous /tasks ask before shell/launch.";
      onNotify?.(msg, nextMode === "yolo" ? "warn" : "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDirectApprovalToggle(nextMode: "risk_based" | "yolo") {
    setBusyAction("direct-mode");
    setActionError("");
    try {
      await client.updateSettings({ direct_actions_approval_mode: nextMode });
      onDirectApprovalModeChange?.(nextMode);
      const msg =
        nextMode === "yolo"
          ? "Direct /actions YOLO enabled: external shell.execute and process.launch run without approval."
          : "Direct /actions Risk-based enabled: external shell.execute and process.launch require approval.";
      onNotify?.(msg, nextMode === "yolo" ? "warn" : "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleExternalModeChange(nextMode: "auto" | "approve") {
    setBusyAction("external-mode");
    setActionError("");
    try {
      await client.updateSettings({ external_agent_mode: nextMode });
      setExternalMode(nextMode);
      const msg =
        nextMode === "approve"
          ? "External agents now require your popup approval before connecting."
          : "External agents can now connect automatically with a notification.";
      onNotify?.(msg, "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleResolveExternalClient(clientId: string, approved: boolean) {
    setBusyAction(`ext-${clientId}`);
    setActionError("");
    try {
      const updated = await client.resolveExternalAgent(clientId, approved);
      setExternalClients((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c))
      );
      onNotify?.(
        approved
          ? `Approved external agent: ${updated.label}`
          : `Denied external agent: ${updated.label}`,
        approved ? "ok" : "warn"
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRevokeExternalClient(clientId: string) {
    setBusyAction(`revoke-${clientId}`);
    setActionError("");
    try {
      await client.revokeExternalAgent(clientId);
      setExternalClients((prev) => prev.filter((c) => c.id !== clientId));
      onNotify?.("External agent removed from session list.", "ok");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCopy(id: string, content: string) {
    setActionError("");
    try {
      await copyStringToClipboard(content);
      setCopiedId(id);
      onNotify?.("Copied to clipboard.", "ok");
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current));
      }, 2000);
    } catch (err) {
      setActionError(
        `Clipboard copy failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const liveToken = client.getToken() || "<DANZZ_TOKEN>";
  const displayToken = includeLiveToken ? liveToken : "<DANZZ_TOKEN>";
  const ts = info?.tailscale;
  const activeApiBase = ts?.serve_enabled && ts.serve_url
    ? `${ts.serve_url}/api/v1`
    : `${info?.local_url ?? client.getServerUrl()}/api/v1`;
  const tailscaleHost = ts?.dns_name || ts?.ipv4 || "<TAILSCALE_HOST>";
  const sshTarget = `${info?.username ?? "<USER>"}@${tailscaleHost}`;
  const llmConfigured = Boolean(info?.llm_configured);
  const primaryDisplay = displays.find((d) => d.primary) ?? displays[0];
  const displaySummaryLines =
    displays.length > 0
      ? displays.map(
          (d) =>
            `  - ${d.id}: ${d.bounds.width}x${d.bounds.height} at (${d.bounds.x},${d.bounds.y}) scale=${d.scale_factor}x${d.primary ? " [primary]" : ""}`
        )
      : ["  - Call GET /displays to list active monitors"];
  const liveToolNames =
    tools.length > 0
      ? tools.map((t) => t.name).join(", ")
      : "Call GET /tools to fetch the registered tool schemas";

  const snippets: SnippetCard[] = info
    ? [
        {
          id: "agent-prompt",
          title: "AI Agent Prompt / API Info",
          note: "Generated from the live tool registry and connected displays so external agents use exact tool names and endpoints.",
          content: [
            "Vanta Gateway (Direct External Agent Mode)",
            `Base URL: ${activeApiBase}`,
            ...(ts?.serve_enabled
              ? []
              : [
                  `SSH Tunnel (from another device): ssh -N -L ${info.port}:127.0.0.1:${info.port} ${sshTarget}`
                ]),
            `Authorization: Bearer ${displayToken}`,
            `Internal LLM configured: ${llmConfigured ? "yes (POST /tasks available)" : "no (do NOT call POST /tasks; control directly via POST /actions and POST /screenshots)"}`,
            "Connected Displays:",
            ...displaySummaryLines,
            `Registered Tools (${tools.length}): ${liveToolNames}`,
            "Direct Endpoints:",
            "- GET /tools  (full JSON Schemas for every registered tool)",
            "- GET /displays  &  GET /windows",
            `- GET /stream?display_id=${primaryDisplay?.id ?? "eDP-1"}&fps=3&max_width=1280&quality=70  (MJPEG live stream, 1-60 FPS)`,
            `- POST /screenshots  {"display_id": "${primaryDisplay?.id ?? "eDP-1"}"}  (full-res snapshot + display_origin)`,
            `- POST /actions  {"tool": "computer.click", "arguments": {"x": 100, "y": 100, "display_id": "${primaryDisplay?.id ?? "eDP-1"}"}}  (display_id accepts screenshot-local pixels)`,
            "- POST /actions  {\"tool\": \"computer.type_text\", \"arguments\": {\"text\": \"hello\"}}",
            "- POST /actions  {\"tool\": \"computer.press_key\", \"arguments\": {\"keys\": [\"Super\"]}}",
            "- POST /actions  {\"tool\": \"process.launch\", \"arguments\": {\"command\": \"brave-browser\"}}",
            "Approvals (for execute-tier tools like shell.execute or process.launch):",
            "- 403 APPROVAL_REQUIRED returns data.approval_id (valid for 5 min). Operator approves in Vanta Workbench.",
            "- Poll GET /approvals/{approval_id} until status is \"approved\", then retry POST /actions with \"approval_id\".",
            ...(llmConfigured
              ? [
                  "Autonomous Internal Tasks (optional):",
                  "- POST /tasks  {\"prompt\": \"...\", \"max_steps\": 12}",
                  "- Poll GET /tasks/{task_id} for status and result."
                ]
              : [])
          ].join("\n")
        },
        {
          id: "curl",
          title: "REST API Quick Test (curl)",
          note: "Verify connectivity or run a direct desktop action over HTTP without needing an internal LLM key.",
          content: [
            `curl -sS -H "Authorization: Bearer ${displayToken}" "${activeApiBase}/system/info"`,
            "",
            `curl -sS -X POST "${activeApiBase}/screenshots" \\`,
            `  -H "Authorization: Bearer ${displayToken}" \\`,
            `  -H "Content-Type: application/json" \\`,
            `  -d '{}'`
          ].join("\n")
        },
        {
          id: "mcp-local",
          title: "Local MCP Config (JSON)",
          note: "For Antigravity, Hermes, OpenCode, OMP, Claude Code, or Cursor on this machine (includes Virtual Desktop Mode + Workbench approvals).",
          content: JSON.stringify(
            {
              mcpServers: {
                vanta: {
                  command: info.node_path,
                  args: [
                    info.mcp_entry_path,
                    "--transport",
                    "stdio",
                    "--gateway",
                    `http://127.0.0.1:${info.port}`,
                    "--scopes",
                    "observe,interact,execute"
                  ]
                }
              }
            },
            null,
            2
          )
        },
        {
          id: "mcp-http",
          title: "Remote HTTP MCP Endpoint (Streamable HTTP)",
          note: "For remote MCP clients or web agents over Tailscale Serve (or localhost). Requires Bearer token header.",
          content: JSON.stringify(
            {
              mcpUrl: `${activeApiBase}/mcp`,
              headers: {
                Authorization: `Bearer ${displayToken}`
              }
            },
            null,
            2
          )
        },
        {
          id: "mcp-tailscale",
          title: "Remote MCP via SSH over Tailscale (JSON)",
          note: `For an external agent on another device in the same Tailnet. Tunnel alternative: ssh -N -L ${info.port}:127.0.0.1:${info.port} ${sshTarget}`,
          content: JSON.stringify(
            {
              mcpServers: {
                "vanta-remote": {
                  command: "ssh",
                  args: [
                    sshTarget,
                    info.node_path,
                    info.mcp_entry_path,
                    "--transport",
                    "stdio",
                    "--scopes",
                    "observe,interact"
                  ]
                }
              }
            },
            null,
            2
          )
        }
      ]
    : [];

  return (
    <section aria-labelledby="connect-heading" className="stack-md">
      <div className="panel-header" style={{ marginBottom: 0 }}>
        <h1 id="connect-heading" className="page-title" style={{ marginBottom: 0 }}>
          External Agent Access
        </h1>
        <button
          type="button"
          className="btn btn-quiet"
          disabled={loadState === "loading" || busyAction !== null}
          onClick={() => void loadRemoteAccess()}
        >
          <IconRefresh />
          <span>Refresh Status</span>
        </button>
      </div>

      {loadState === "loading" ? (
        <StateBox
          variant="loading"
          title="Checking remote access status"
          detail="Detecting Tailscale installation, Tailnet connection, and local MCP paths."
        />
      ) : null}

      {loadState === "error" ? (
        <StateBox
          variant="error"
          title="Failed to check remote access"
          detail={loadError}
          action={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void loadRemoteAccess()}
            >
              Retry
            </button>
          }
        />
      ) : null}

      {loadState === "ready" && info && ts ? (
        <>
          {info.stale_binaries && info.stale_binaries.length > 0 ? (
            <StateBox
              variant="error"
              title="Updated binary detected on disk"
              detail={`Running process is older than the rebuilt binary on disk (${info.stale_binaries.join(", ")}). Quit and reopen Vanta to load the latest build.`}
            />
          ) : null}

          <div className="panel stack-sm">
            <div className="panel-header" style={{ marginBottom: 0 }}>
              <h2 className="panel-title">Tailscale Remote Access</h2>
              <span className={`badge ${getTailscaleBadge(ts.state).className}`}>
                Tailscale: {getTailscaleBadge(ts.state).label}
              </span>
            </div>

            <div className="row-wrap mono" style={{ fontSize: "0.875rem" }}>
              <span className="badge">Host: {ts.dns_name ?? ts.hostname ?? "unknown"}</span>
              <span className="badge">Tailscale IP: {ts.ipv4 ?? "none"}</span>
              <span className="badge">Version: {ts.version ?? "not installed"}</span>
              <span className={`badge ${ts.serve_enabled ? "badge-ok" : ""}`}>
                HTTPS Proxy: {ts.serve_enabled ? "Active" : "Off"}
              </span>
            </div>

            {ts.error ? (
              <p className="muted-note">{ts.error}</p>
            ) : null}

            {ts.state === "not_installed" ? (
              <div className="stack-sm">
                <p className="muted-note">
                  Tailscale is not installed on this machine. Install it to connect external AI agents outside your laptop without exposing your home router.
                </p>
                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busyAction !== null}
                    onClick={() => void handleOpenUrl(ts.download_url)}
                  >
                    <IconDownload />
                    <span>Download Tailscale</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => void handleCopy("ts-install", ts.install_command)}
                  >
                    {copiedId === "ts-install" ? <IconCheck /> : <IconCopy />}
                    <span>{copiedId === "ts-install" ? "Copied" : "Copy Install Command"}</span>
                  </button>
                </div>
                <pre className="code-trace">{ts.install_command}</pre>
              </div>
            ) : null}

            {ts.state === "stopped" || ts.state === "needs_login" || ts.state === "error" ? (
              <div className="stack-sm">
                <p className="muted-note">
                  {ts.state === "needs_login"
                    ? "Tailscale requires login authorization before joining your Tailnet."
                    : "Tailscale is installed on this machine but currently disconnected."}
                </p>
                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction("connect", () => client.connectTailscale())
                    }
                  >
                    <IconWifi />
                    <span>{busyAction === "connect" ? "Connecting..." : "Connect Tailscale"}</span>
                  </button>
                  {pendingAuthUrl ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busyAction !== null}
                      onClick={() => void handleOpenUrl(pendingAuthUrl)}
                    >
                      <IconExternalLink />
                      <span>Open Tailscale Login</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => void handleCopy("ts-up", "sudo tailscale up")}
                  >
                    {copiedId === "ts-up" ? <IconCheck /> : <IconCopy />}
                    <span>{copiedId === "ts-up" ? "Copied" : "Copy sudo tailscale up"}</span>
                  </button>
                </div>
              </div>
            ) : null}

            {ts.state === "connected" ? (
              <div className="stack-sm">
                <p className="muted-note">
                  {ts.serve_enabled && ts.serve_url
                    ? `Private Tailnet HTTPS endpoint active at ${ts.serve_url}/api/v1 (accessible only inside your Tailnet, protected by bearer token).`
                    : "Tailscale is connected. Enable Private Tailnet HTTPS Proxy for direct REST API calls from other devices, or use SSH/tunnel below."}
                </p>
                <div className="row-wrap">
                  <button
                    type="button"
                    className={`btn ${ts.serve_enabled ? "btn-quiet" : "btn-primary"}`}
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction("serve", () =>
                        client.setTailscaleServe(!ts.serve_enabled)
                      )
                    }
                  >
                    <IconGlobe />
                    <span>
                      {busyAction === "serve"
                        ? "Updating..."
                        : ts.serve_enabled
                          ? "Disable Remote HTTPS Proxy"
                          : "Enable Remote HTTPS Proxy"}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction("disconnect", () => client.disconnectTailscale())
                    }
                  >
                    <IconWifiOff />
                    <span>
                      {busyAction === "disconnect" ? "Disconnecting..." : "Disconnect Tailscale"}
                    </span>
                  </button>
                </div>
              </div>
            ) : null}

            {actionMessage ? (
              <div className="state-box state-box-ok" role="status">
                {actionMessage}
              </div>
            ) : null}

            {actionError ? (
              <StateBox
                variant="error"
                title="Tailscale action failed"
                detail={actionError}
              />
            ) : null}
          </div>

          <div className="panel stack-sm">
            <div className="panel-header" style={{ marginBottom: 0 }}>
              <div>
                <h2 className="panel-title">External Agent Connection Policy</h2>
                <p className="muted-note">
                  Choose whether new external agents connect immediately or trigger an approval popup first.
                </p>
              </div>
              <span className={`badge ${externalMode === "approve" ? "badge-warn" : "badge-ok"}`}>
                Mode: {externalMode === "approve" ? "Require Approval" : "Auto-Allow"}
              </span>
            </div>

            <div className="segmented" role="group" aria-label="External agent connection mode">
              <button
                type="button"
                className="seg-btn"
                aria-pressed={externalMode === "auto"}
                disabled={busyAction !== null}
                onClick={() => void handleExternalModeChange("auto")}
              >
                <IconShieldCheck />
                <span>Auto-Allow</span>
              </button>
              <button
                type="button"
                className="seg-btn"
                aria-pressed={externalMode === "approve"}
                disabled={busyAction !== null}
                onClick={() => void handleExternalModeChange("approve")}
              >
                <IconShieldAlert />
                <span>Require Approval</span>
              </button>
            </div>

            <div className="panel-header" style={{ marginBottom: 0, marginTop: "var(--spacing-xs)" }}>
              <div>
                <h3 className="snippet-title">Autonomous Tasks Approval (POST /tasks)</h3>
                <p className="muted-note">
                  Controls whether internal autonomous tasks auto-approve shell.execute and process.launch.
                </p>
              </div>
              <span
                className={`badge ${
                  approvalMode === "yolo" || approvalMode === "never" ? "badge-err" : "badge-ok"
                }`}
              >
                {approvalMode === "yolo" || approvalMode === "never" ? "Task YOLO" : "Risk-based"}
              </span>
            </div>

            <div className="segmented" role="group" aria-label="Task approval mode">
              <button
                type="button"
                className="seg-btn"
                aria-pressed={approvalMode !== "yolo" && approvalMode !== "never"}
                disabled={busyAction !== null}
                onClick={() => void handleCommandApprovalToggle("risk_based")}
              >
                <IconShield />
                <span>Risk-based</span>
              </button>
              <button
                type="button"
                className="seg-btn seg-danger"
                aria-pressed={approvalMode === "yolo" || approvalMode === "never"}
                disabled={busyAction !== null}
                onClick={() => void handleCommandApprovalToggle("yolo")}
              >
                <IconZap />
                <span>Task YOLO</span>
              </button>
            </div>

            <div className="panel-header" style={{ marginBottom: 0, marginTop: "var(--spacing-xs)" }}>
              <div>
                <h3 className="snippet-title">Direct External Actions Approval (POST /actions)</h3>
                <p className="muted-note">
                  Separate from Task YOLO: controls whether external agents calling POST /actions directly can auto-run shell.execute and process.launch.
                </p>
              </div>
              <span
                className={`badge ${
                  directApprovalMode === "yolo" || directApprovalMode === "never"
                    ? "badge-err"
                    : "badge-ok"
                }`}
              >
                {directApprovalMode === "yolo" || directApprovalMode === "never"
                  ? "Direct YOLO"
                  : "Risk-based"}
              </span>
            </div>

            <div className="segmented" role="group" aria-label="Direct actions approval mode">
              <button
                type="button"
                className="seg-btn"
                aria-pressed={directApprovalMode !== "yolo" && directApprovalMode !== "never"}
                disabled={busyAction !== null}
                onClick={() => void handleDirectApprovalToggle("risk_based")}
              >
                <IconShield />
                <span>Risk-based</span>
              </button>
              <button
                type="button"
                className="seg-btn seg-danger"
                aria-pressed={directApprovalMode === "yolo" || directApprovalMode === "never"}
                disabled={busyAction !== null}
                onClick={() => void handleDirectApprovalToggle("yolo")}
              >
                <IconZap />
                <span>Direct YOLO</span>
              </button>
            </div>

            {externalClients.length > 0 ? (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Status</th>
                      <th>Agent</th>
                      <th>Source IP</th>
                      <th>Last Request</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {externalClients.map((agent) => (
                      <tr key={agent.id}>
                        <td className="col-nowrap">
                          <span
                            className={`badge ${
                              agent.status === "approved"
                                ? "badge-ok"
                                : agent.status === "pending"
                                  ? "badge-warn"
                                  : "badge-err"
                            }`}
                          >
                            {agent.status}
                          </span>
                        </td>
                        <td className="col-wrap">
                          <div className="mono">{agent.label}</div>
                          <div className="muted-note mono">{agent.user_agent}</div>
                        </td>
                        <td className="mono col-nowrap">{agent.ip}</td>
                        <td className="mono col-nowrap">{agent.last_path}</td>
                        <td className="col-nowrap">
                          <div className="row-wrap" style={{ flexWrap: "nowrap" }}>
                            {agent.status !== "approved" ? (
                              <button
                                type="button"
                                className="btn btn-primary"
                                disabled={busyAction !== null}
                                onClick={() => void handleResolveExternalClient(agent.id, true)}
                              >
                                <IconCheck />
                                <span>Approve</span>
                              </button>
                            ) : null}
                            {agent.status !== "denied" ? (
                              <button
                                type="button"
                                className="btn btn-danger"
                                disabled={busyAction !== null}
                                onClick={() => void handleResolveExternalClient(agent.id, false)}
                              >
                                <IconX />
                                <span>Deny</span>
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="btn btn-quiet"
                              disabled={busyAction !== null}
                              onClick={() => void handleRevokeExternalClient(agent.id)}
                            >
                              <IconRefresh />
                              <span>Reset</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="muted-note">
                No external agents have connected in this session yet.
              </p>
            )}
          </div>

          <div className="panel stack-md">
            <div className="panel-header" style={{ marginBottom: 0 }}>
              <div>
                <h2 className="panel-title">Copy Connection Snippets</h2>
                <p className="muted-note">
                  Token is hidden as &lt;DANZZ_TOKEN&gt; by default so snippets stay safe to share until you opt in.
                </p>
              </div>
              <div className="row-wrap">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={includeLiveToken}
                    onChange={(e) => setIncludeLiveToken(e.target.checked)}
                  />
                  <span>Include live bearer token</span>
                </label>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={!client.getToken()}
                  onClick={() => void handleCopy("bearer-token", liveToken)}
                >
                  {copiedId === "bearer-token" ? <IconCheck /> : <IconKey />}
                  <span>{copiedId === "bearer-token" ? "Copied" : "Copy Bearer Token"}</span>
                </button>
              </div>
            </div>

            <div className="stack-md">
              {snippets.map((snippet) => (
                <article key={snippet.id} className="snippet-card">
                  <div className="snippet-header">
                    <div>
                      <h3 className="snippet-title">{snippet.title}</h3>
                      <p className="muted-note">{snippet.note}</p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-quiet"
                      aria-label={copiedId === snippet.id ? "Copied" : `Copy ${snippet.title}`}
                      onClick={() => void handleCopy(snippet.id, snippet.content)}
                    >
                      {copiedId === snippet.id ? <IconCheck /> : <IconCopy />}
                      <span>{copiedId === snippet.id ? "Copied" : "Copy"}</span>
                    </button>
                  </div>
                  <pre className="code-trace">{snippet.content}</pre>
                </article>
              ))}
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
