import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { ApprovalMode, EventEnvelope } from "@danzz/contracts";
import { DialogModal } from "./components/DialogModal.js";
import {
  IconActivity,
  IconCheck,
  IconCpu,
  IconMoon,
  IconPlug,
  IconSettings,
  IconShieldAlert,
  IconSun,
  IconTerminal,
  IconWrench,
  IconX,
  IconZap
} from "./components/Icons.js";
import { ActivityView } from "./features/activity/ActivityView.js";
import { ConnectView } from "./features/connect/ConnectView.js";
import { LlmView } from "./features/llm/LlmView.js";
import { SettingsView } from "./features/settings/SettingsView.js";
import { ToolsView } from "./features/tools/ToolsView.js";
import { WorkbenchView } from "./features/workbench/WorkbenchView.js";
import {
  AgentApiClient,
  resolveTauriBootstrap,
  type ExternalAgentRecord,
  type WsConnectionState
} from "./lib/api-client.js";

interface ToastItem {
  id: number;
  message: string;
  variant: "ok" | "warn" | "err";
}

type NavTab = "workbench" | "activity" | "tools" | "connect" | "llm" | "settings";
type ThemeMode = "light" | "dark";

const THEME_STORAGE_KEY = "danzz_theme";
const MAX_EVENT_BUFFER = 200;

function readInitialLocalTheme(): ThemeMode | null {
  if (typeof window === "undefined") return null;
  const stored = localStorage.getItem(THEME_STORAGE_KEY);
  return stored === "dark" || stored === "light" ? stored : null;
}

function readInitialTheme(): ThemeMode {
  const local = readInitialLocalTheme();
  if (local) return local;
  const attr = document.documentElement.dataset.theme;
  return attr === "dark" ? "dark" : "light";
}

export function App() {
  const hadLocalThemeRef = useRef(readInitialLocalTheme() !== null);
  const [activeTab, setActiveTab] = useState<NavTab>("workbench");
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [credentialsEpoch, setCredentialsEpoch] = useState(0);
  const client = useMemo(() => new AgentApiClient(), [credentialsEpoch]);

  const [wsState, setWsState] = useState<WsConnectionState>("disconnected");
  const [events, setEvents] = useState<EventEnvelope[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [defaultApprovalMode, setDefaultApprovalMode] = useState<
    ApprovalMode | "always_ask"
  >("risk_based");
  const [directApprovalMode, setDirectApprovalMode] = useState<
    ApprovalMode | "always_ask"
  >("risk_based");
  const [activeModelLabel, setActiveModelLabel] = useState<string>("");
  const [runtimeMode, setRuntimeMode] = useState<"host" | "virtual">("host");
  const [rpcHealth, setRpcHealth] = useState<{
    status: "healthy" | "hung" | "disconnected";
    latency_ms: number | null;
  }>({ status: "disconnected", latency_ms: null });

  const [authRequired, setAuthRequired] = useState(() => !client.getToken());
  const [tokenInput, setTokenInput] = useState("");
  const [bootstrapWarning, setBootstrapWarning] = useState<string | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<
    Array<{ id: string; expiresAt: string }>
  >([]);
  const [incomingAgent, setIncomingAgent] = useState<ExternalAgentRecord | null>(null);
  const [resolvingAgent, setResolvingAgent] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextToastIdRef = useRef(1);

  const pushToast = useCallback(
    (message: string, variant: "ok" | "warn" | "err" = "ok") => {
      const id = nextToastIdRef.current++;
      setToasts((prev) => [...prev.slice(-3), { id, message, variant }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, 3500);
    },
    []
  );

  useEffect(() => {
    let active = true;
    void resolveTauriBootstrap().then((boot) => {
      if (!active || !boot) return;
      setBootstrapWarning(boot.token_warning);
      if (boot.token) {
        client.setCredentials(boot.base_url, boot.token);
        setAuthRequired(false);
        setCredentialsEpoch((n) => n + 1);
      } else if (boot.base_url && boot.base_url !== client.getServerUrl()) {
        client.setCredentials(boot.base_url, client.getToken());
        setCredentialsEpoch((n) => n + 1);
      }
    });
    return () => {
      active = false;
    };
    // Run once on mount so Tauri IPC supplies initial credentials without looping on client epochs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const token = client.getToken();
    setAuthRequired(!token);
    if (!token) {
      setWsState("disconnected");
      return;
    }

    const disconnect = client.connectEvents(
      (envelope) => {
        setEvents((prev) => {
          const next = [...prev, envelope];
          return next.length > MAX_EVENT_BUFFER
            ? next.slice(next.length - MAX_EVENT_BUFFER)
            : next;
        });
        if (
          envelope.event === "approval.required" &&
          typeof envelope.data.approval_id === "string"
        ) {
          const id = envelope.data.approval_id;
          const expiresAt =
            typeof envelope.data.expires_at === "string" ? envelope.data.expires_at : "";
          setPendingApprovals((prev) =>
            prev.some((item) => item.id === id) ? prev : [...prev, { id, expiresAt }]
          );
        } else if (
          envelope.event === "approval.resolved" &&
          typeof envelope.data.approval_id === "string"
        ) {
          const id = envelope.data.approval_id;
          setPendingApprovals((prev) => prev.filter((item) => item.id !== id));
        } else if (
          envelope.event === "external_agent.approval_required" &&
          typeof envelope.data.id === "string"
        ) {
          setIncomingAgent({
            id: envelope.data.id,
            label: String(envelope.data.label ?? "External Agent"),
            ip: String(envelope.data.ip ?? "unknown"),
            user_agent: String(envelope.data.user_agent ?? "unknown"),
            status: "pending",
            first_seen_at: String(envelope.data.first_seen_at ?? envelope.timestamp),
            last_seen_at: String(envelope.data.last_seen_at ?? envelope.timestamp),
            last_path: String(envelope.data.last_path ?? "")
          });
        } else if (
          envelope.event === "external_agent.connected" &&
          typeof envelope.data.label === "string"
        ) {
          pushToast(
            `External agent connected: ${envelope.data.label} (${String(envelope.data.ip ?? "unknown")})`,
            "ok"
          );
        } else if (
          envelope.event === "external_agent.resolved" &&
          typeof envelope.data.id === "string"
        ) {
          const resolvedId = envelope.data.id;
          setIncomingAgent((prev) => (prev?.id === resolvedId ? null : prev));
        }
      },
      (state) => {
        setWsState(state);
      }
    );

    void client
      .listApprovals()
      .then((res) => {
        setPendingApprovals(
          Array.isArray(res.approvals)
            ? res.approvals.map((a) => ({ id: a.id, expiresAt: a.expires_at }))
            : []
        );
      })
      .catch(() => {});

    void client
      .getSettings()
      .then((settings) => {
        if (settings.approval_mode) {
          setDefaultApprovalMode(
            settings.approval_mode as ApprovalMode | "always_ask"
          );
        }
        if (settings.direct_actions_approval_mode) {
          setDirectApprovalMode(
            settings.direct_actions_approval_mode as ApprovalMode | "always_ask"
          );
        }
        if (settings.model) {
          setActiveModelLabel(settings.model);
        }
        if (
          !hadLocalThemeRef.current &&
          (settings.theme === "light" || settings.theme === "dark")
        ) {
          setTheme(settings.theme);
          document.documentElement.dataset.theme = settings.theme;
        }
      })
      .catch(() => {
        // View-level requests report specific auth or connectivity failures.
      });

    void client
      .getRuntimeMode()
      .then((res) => {
        if (res.mode === "virtual" || res.mode === "host") {
          setRuntimeMode(res.mode);
        }
      })
      .catch(() => {
        // Optional endpoint on older servers.
      });

    let heartbeatAlive = true;
    const checkRpc = () => {
      void client
        .getRpcHealth()
        .then((res) => {
          if (!heartbeatAlive) return;
          setRpcHealth({
            status: res.ok ? "healthy" : res.status,
            latency_ms: typeof res.latency_ms === "number" ? res.latency_ms : null
          });
        })
        .catch(() => {
          if (!heartbeatAlive) return;
          setRpcHealth({ status: "hung", latency_ms: null });
        });
    };
    checkRpc();
    const heartbeatTimer = window.setInterval(checkRpc, 10_000);

    return () => {
      heartbeatAlive = false;
      window.clearInterval(heartbeatTimer);
      disconnect();
    };
  }, [client, pushToast]);

  async function handleResolveIncomingAgent(approved: boolean) {
    if (!incomingAgent) return;
    setResolvingAgent(true);
    try {
      await client.resolveExternalAgent(incomingAgent.id, approved);
      pushToast(
        approved
          ? `Approved external agent: ${incomingAgent.label}`
          : `Denied external agent: ${incomingAgent.label}`,
        approved ? "ok" : "warn"
      );
      setIncomingAgent(null);
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : "Failed to update external agent",
        "err"
      );
    } finally {
      setResolvingAgent(false);
    }
  }

  useEffect(() => {
    if (pendingApprovals.length === 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setPendingApprovals((prev) =>
        prev.filter((item) => {
          const exp = Date.parse(item.expiresAt);
          return Number.isNaN(exp) || exp > now;
        })
      );
    }, 5000);
    return () => window.clearInterval(timer);
  }, [pendingApprovals.length]);

  const handleThemeChange = useCallback(
    (nextTheme: ThemeMode) => {
      hadLocalThemeRef.current = true;
      setTheme(nextTheme);
      document.documentElement.dataset.theme = nextTheme;
      localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
      if (client.getToken()) {
        void client.updateSettings({ theme: nextTheme }).catch(() => {
          // Local theme preference persists even when server is offline.
        });
      }
    },
    [client]
  );

  const handleCredentialsSaved = useCallback(
    (serverUrl: string, token: string) => {
      client.setCredentials(serverUrl, token);
      const hasToken = Boolean(token.trim());
      setAuthRequired(!hasToken);
      if (hasToken) {
        setBootstrapWarning(null);
      }
      setCredentialsEpoch((n) => n + 1);
    },
    [client]
  );

  const handleTokenBannerSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!tokenInput.trim()) return;
    handleCredentialsSaved(client.getServerUrl(), tokenInput.trim());
    setTokenInput("");
  };

  const handleOpenTaskInWorkbench = useCallback((taskId: string) => {
    setSelectedTaskId(taskId);
    setActiveTab("workbench");
  }, []);

  const handleAuthRequired = useCallback(() => {
    setAuthRequired(true);
  }, []);

  const rpcHung = !authRequired && wsState === "connected" && rpcHealth.status === "hung";
  const statusText = authRequired
    ? "Token required"
    : rpcHung
      ? "RPC Hung"
      : wsState === "connected"
        ? rpcHealth.status === "healthy" && rpcHealth.latency_ms !== null
          ? `Connected (${rpcHealth.latency_ms}ms)`
          : "Connected"
        : wsState === "connecting"
          ? "Connecting"
          : wsState === "error"
            ? "Error"
            : "Disconnected";

  const statusClass = authRequired
    ? "status-warn"
    : rpcHung || wsState === "error"
      ? "status-err"
      : wsState === "connected"
        ? "status-ok"
        : "";

  const taskYolo = defaultApprovalMode === "yolo" || defaultApprovalMode === "never";
  const directYolo = directApprovalMode === "yolo" || directApprovalMode === "never";
  const yoloBadgeText =
    taskYolo && directYolo
      ? "YOLO: Tasks + Direct"
      : taskYolo
        ? "YOLO: Tasks"
        : directYolo
          ? "YOLO: Direct"
          : null;

  return (
    <div className="app-shell">
      <header className="instrument-header">
        <div className="brand-lockup">
          <svg
            className="brand-mark"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <line x1="12" y1="7" x2="12" y2="17" />
            <line x1="7" y1="12" x2="17" y2="12" />
          </svg>
          <p className="brand-name">Vanta</p>
        </div>

        <nav className="primary-nav" aria-label="Primary">
          <button
            type="button"
            className="nav-tab"
            aria-current={activeTab === "workbench" ? "page" : undefined}
            onClick={() => setActiveTab("workbench")}
          >
            <IconTerminal />
            <span>Workbench</span>
          </button>
          <button
            type="button"
            className="nav-tab"
            aria-current={activeTab === "activity" ? "page" : undefined}
            onClick={() => setActiveTab("activity")}
          >
            <IconActivity />
            <span>Activity</span>
          </button>
          <button
            type="button"
            className="nav-tab"
            aria-current={activeTab === "tools" ? "page" : undefined}
            onClick={() => setActiveTab("tools")}
          >
            <IconWrench />
            <span>Tools</span>
          </button>
          <button
            type="button"
            className="nav-tab"
            aria-current={activeTab === "connect" ? "page" : undefined}
            onClick={() => setActiveTab("connect")}
          >
            <IconPlug />
            <span>Connect</span>
          </button>
          <button
            type="button"
            className="nav-tab"
            aria-current={activeTab === "llm" ? "page" : undefined}
            onClick={() => setActiveTab("llm")}
          >
            <IconCpu />
            <span>LLM</span>
          </button>
          <button
            type="button"
            className="nav-tab"
            aria-current={activeTab === "settings" ? "page" : undefined}
            onClick={() => setActiveTab("settings")}
          >
            <IconSettings />
            <span>Settings</span>
          </button>
        </nav>

        <div className="header-controls">
          {runtimeMode === "virtual" ? (
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setActiveTab("settings")}
              title="AI agents are running in an isolated virtual desktop (zero cursor conflict)"
            >
              <IconCpu />
              <span>Virtual Desktop</span>
            </button>
          ) : null}

          {yoloBadgeText ? (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => setActiveTab("connect")}
            >
              <IconZap />
              <span>{yoloBadgeText}</span>
            </button>
          ) : null}

          {pendingApprovals.length > 0 ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setActiveTab("workbench")}
            >
              <IconShieldAlert />
              <span>Pending Approvals: {pendingApprovals.length}</span>
            </button>
          ) : null}

          <span className={`gateway-status ${statusClass}`}>
            <span className="status-square" aria-hidden="true" />
            <span>Gateway: {statusText}</span>
          </span>

          <button
            type="button"
            className="btn btn-quiet"
            aria-pressed={theme === "dark"}
            onClick={() =>
              handleThemeChange(theme === "light" ? "dark" : "light")
            }
          >
            {theme === "light" ? <IconSun /> : <IconMoon />}
            <span>Theme: {theme === "light" ? "Light" : "Dark"}</span>
          </button>
        </div>
      </header>

      <main className="app-main">
        {authRequired ? (
          <section className="auth-gate-banner" aria-label="Gateway authentication">
            <div>
              <strong>Bearer token required</strong>
              <div>
                Paste the token from <code className="mono">auth.token</code> to
                connect to <code className="mono">{client.getServerUrl()}</code>.
              </div>
              {bootstrapWarning ? (
                <div role="alert" style={{ marginTop: "var(--spacing-xs)" }}>
                  {bootstrapWarning}
                </div>
              ) : null}
            </div>
            <form className="auth-gate-form" onSubmit={handleTokenBannerSubmit}>
              <div className="field" style={{ flex: "1 1 220px" }}>
                <label className="field-label" htmlFor="inline-gateway-token">
                  Bearer Token
                </label>
                <input
                  id="inline-gateway-token"
                  className="input mono"
                  type="password"
                  autoComplete="off"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder="Paste auth.token"
                />
              </div>
              <button type="submit" className="btn btn-primary">
                Connect
              </button>
            </form>
          </section>
        ) : bootstrapWarning ? (
          <section
            className="auth-gate-banner"
            role="alert"
            aria-label="Gateway bootstrap warning"
          >
            <div>
              <strong>Gateway bootstrap warning</strong>
              <div>{bootstrapWarning}</div>
            </div>
          </section>
        ) : null}

        {activeTab === "workbench" ? (
          <WorkbenchView
            client={client}
            events={events}
            selectedTaskId={selectedTaskId}
            onSelectTask={setSelectedTaskId}
            onAuthRequired={handleAuthRequired}
            defaultApprovalMode={defaultApprovalMode}
            activeModelLabel={activeModelLabel}
            onOpenLlmTab={() => setActiveTab("llm")}
          />
        ) : null}

        {activeTab === "activity" ? (
          <ActivityView
            client={client}
            onOpenTask={handleOpenTaskInWorkbench}
            onAuthRequired={handleAuthRequired}
          />
        ) : null}

        {activeTab === "tools" ? (
          <ToolsView
            client={client}
            onAuthRequired={handleAuthRequired}
          />
        ) : null}

        {activeTab === "connect" ? (
          <ConnectView
            client={client}
            onAuthRequired={handleAuthRequired}
            onNotify={pushToast}
            approvalMode={defaultApprovalMode}
            onApprovalModeChange={setDefaultApprovalMode}
            directApprovalMode={directApprovalMode}
            onDirectApprovalModeChange={setDirectApprovalMode}
          />
        ) : null}

        {activeTab === "llm" ? (
          <LlmView
            client={client}
            onAuthRequired={handleAuthRequired}
            onNotify={pushToast}
          />
        ) : null}

        {activeTab === "settings" ? (
          <SettingsView
            client={client}
            theme={theme}
            onThemeChange={handleThemeChange}
            onDefaultApprovalModeChange={setDefaultApprovalMode}
            onCredentialsSaved={handleCredentialsSaved}
            onAuthRequired={handleAuthRequired}
            onNotify={pushToast}
            onRuntimeModeChange={setRuntimeMode}
          />
        ) : null}
      </main>

      {incomingAgent ? (
        <DialogModal
          title="External Agent Wants to Connect"
          onClose={() => setIncomingAgent(null)}
        >
          <div className="stack-sm">
            <p style={{ margin: 0 }}>
              An external AI agent is requesting access to your Vanta gateway.
            </p>
            <div className="row-wrap mono" style={{ fontSize: "0.875rem" }}>
              <span className="badge">Agent: {incomingAgent.label}</span>
              <span className="badge">IP: {incomingAgent.ip}</span>
              {incomingAgent.last_path ? (
                <span className="badge">Endpoint: {incomingAgent.last_path}</span>
              ) : null}
            </div>
            <pre className="code-trace">{incomingAgent.user_agent}</pre>
            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-primary"
                disabled={resolvingAgent}
                onClick={() => void handleResolveIncomingAgent(true)}
              >
                <IconCheck />
                <span>{resolvingAgent ? "Updating..." : "Approve Connection"}</span>
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={resolvingAgent}
                onClick={() => void handleResolveIncomingAgent(false)}
              >
                <IconX />
                <span>Deny</span>
              </button>
            </div>
          </div>
        </DialogModal>
      ) : null}

      {toasts.length > 0 ? (
        <div className="toast-stack" aria-live="polite">
          {toasts.map((item) => (
            <div key={item.id} className={`toast toast-${item.variant}`} role="status">
              <span>{item.message}</span>
              <button
                type="button"
                className="btn btn-icon-only"
                aria-label="Dismiss"
                onClick={() =>
                  setToasts((prev) => prev.filter((t) => t.id !== item.id))
                }
              >
                <IconX />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
