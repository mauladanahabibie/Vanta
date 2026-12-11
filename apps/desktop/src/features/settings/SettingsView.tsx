import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { ApprovalMode, DisplayInfo } from "@danzz/contracts";
import {
  IconCheck,
  IconCpu,
  IconMoon,
  IconRefresh,
  IconSave,
  IconShield,
  IconSun,
  IconX
} from "../../components/Icons.js";
import { StateBox } from "../../components/StateBox.js";
import {
  AgentApiClient,
  ApiError,
  type RuntimeModeResponse
} from "../../lib/api-client.js";

interface SettingsViewProps {
  client: AgentApiClient;
  theme: "light" | "dark";
  onThemeChange: (theme: "light" | "dark") => void;
  onDefaultApprovalModeChange: (mode: ApprovalMode | "always_ask") => void;
  onCredentialsSaved: (serverUrl: string, token: string) => void;
  onAuthRequired: () => void;
  onNotify?: (message: string, variant?: "ok" | "warn" | "err") => void;
  onRuntimeModeChange?: (mode: "host" | "virtual") => void;
}

export function SettingsView({
  client,
  theme,
  onThemeChange,
  onDefaultApprovalModeChange,
  onCredentialsSaved,
  onAuthRequired,
  onNotify,
  onRuntimeModeChange
}: SettingsViewProps) {
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState("");

  const [approvalMode, setApprovalMode] = useState<ApprovalMode | "always_ask">("risk_based");
  const [securityProfile, setSecurityProfile] = useState<"safe" | "read_only" | "full">("safe");
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState("");
  const [saveError, setSaveError] = useState("");

  const [blockedApps, setBlockedApps] = useState<string[]>([]);
  const [blockedAppInput, setBlockedAppInput] = useState("");
  const [savingBlockedApps, setSavingBlockedApps] = useState(false);
  const [runningApps, setRunningApps] = useState<string[]>([]);
  const [allDisplays, setAllDisplays] = useState<DisplayInfo[]>([]);
  const [allowedDisplays, setAllowedDisplays] = useState<string[]>([]);
  const [savingDisplays, setSavingDisplays] = useState(false);
  const [resettingPortal, setResettingPortal] = useState(false);
  const [runtimeModeInfo, setRuntimeModeInfo] = useState<RuntimeModeResponse | null>(null);
  const [switchingMode, setSwitchingMode] = useState(false);

  const [gatewayUrl, setGatewayUrl] = useState(client.getServerUrl());
  const [gatewayToken, setGatewayToken] = useState(client.getToken());

  const loadSettings = useCallback(async () => {
    setLoadState("loading");
    setLoadError("");
    try {
      const data = await client.getSettings();
      setBlockedApps(Array.isArray(data.blocked_apps) ? data.blocked_apps : []);
      setAllowedDisplays(Array.isArray(data.allowed_displays) ? data.allowed_displays : []);
      if (
        data.security_profile === "read_only" ||
        data.security_profile === "full" ||
        data.security_profile === "safe"
      ) {
        setSecurityProfile(data.security_profile);
      }
      if (data.approval_mode) {
        const mode = data.approval_mode as ApprovalMode | "always_ask";
        setApprovalMode(mode);
        onDefaultApprovalModeChange(mode);
      }
      setLoadState("ready");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setLoadError(err instanceof Error ? err.message : String(err));
      setLoadState("error");
    }
  }, [client, onAuthRequired, onDefaultApprovalModeChange]);

  useEffect(() => {
    void loadSettings();
    void client
      .getRuntimeMode()
      .then((res) => {
        setRuntimeModeInfo(res);
        onRuntimeModeChange?.(res.mode);
      })
      .catch(() => {
        // Optional endpoint.
      });
    void client
      .getDisplays(true)
      .then((res) => {
        setAllDisplays(Array.isArray(res.displays) ? res.displays : []);
      })
      .catch(() => {
        // Display picker is best-effort.
      });
    void client
      .getWindows()
      .then((res) => {
        const names = Array.from(
          new Set(
            (res.windows ?? [])
              .map((w) => w.app_name?.trim().toLowerCase())
              .filter((n): n is string => Boolean(n && n !== "unknown"))
          )
        ).sort();
        setRunningApps(names);
      })
      .catch(() => {
        // Running window picker is best-effort.
      });
  }, [loadSettings, client]);

  async function handleSavePreferences(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setSaveMessage("");
    setSaveError("");
    try {
      await client.updateSettings({
        approval_mode: approvalMode,
        security_profile: securityProfile,
        theme
      });
      onDefaultApprovalModeChange(approvalMode);
      setSaveMessage("Preferences saved.");
      onNotify?.("Settings saved.", "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function persistBlockedApps(nextList: string[], toastMsg: string) {
    setSavingBlockedApps(true);
    try {
      const updated = await client.updateSettings({ blocked_apps: nextList });
      setBlockedApps(Array.isArray(updated.blocked_apps) ? updated.blocked_apps : nextList);
      onNotify?.(toastMsg, "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      onNotify?.(
        err instanceof Error ? err.message : "Failed to update excluded apps.",
        "err"
      );
    } finally {
      setSavingBlockedApps(false);
    }
  }

  function handleAddBlockedApp(rawName: string) {
    const cleaned = rawName.trim().toLowerCase();
    if (!cleaned || blockedApps.includes(cleaned)) {
      setBlockedAppInput("");
      return;
    }
    const next = [...blockedApps, cleaned];
    setBlockedAppInput("");
    void persistBlockedApps(next, `Excluded '${cleaned}' from AI agent access.`);
  }

  function handleRemoveBlockedApp(appName: string) {
    const next = blockedApps.filter((item) => item !== appName);
    void persistBlockedApps(next, `Removed '${appName}' from excluded apps.`);
  }

  async function persistAllowedDisplays(nextList: string[], toastMsg: string) {
    setSavingDisplays(true);
    try {
      const updated = await client.updateSettings({ allowed_displays: nextList });
      setAllowedDisplays(
        Array.isArray(updated.allowed_displays) ? updated.allowed_displays : nextList
      );
      onNotify?.(toastMsg, "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      onNotify?.(
        err instanceof Error ? err.message : "Failed to update allowed displays.",
        "err"
      );
    } finally {
      setSavingDisplays(false);
    }
  }

  function handleToggleDisplay(displayId: string) {
    const allIds = allDisplays.map((d) => d.id);
    const currentEffective = allowedDisplays.length === 0 ? allIds : allowedDisplays;
    const isCurrentlyAllowed = currentEffective.includes(displayId);
    let next: string[];
    if (isCurrentlyAllowed) {
      next = currentEffective.filter((id) => id !== displayId);
      if (next.length === 0) {
        onNotify?.("Keep at least 1 monitor allowed for AI access.", "warn");
        return;
      }
    } else {
      next = [...currentEffective, displayId];
      if (allIds.length > 0 && allIds.every((id) => next.includes(id))) {
        next = [];
      }
    }
    const label =
      next.length === 0
        ? "All monitors allowed for AI agents."
        : `AI access restricted to: ${next.join(", ")}`;
    void persistAllowedDisplays(next, label);
  }

  async function handleResetPortalToken() {
    setResettingPortal(true);
    try {
      const res = await client.resetPortalToken();
      onNotify?.(res.message, res.removed ? "ok" : "warn");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      onNotify?.(
        err instanceof Error ? err.message : "Failed to reset GNOME share token.",
        "err"
      );
    } finally {
      setResettingPortal(false);
    }
  }

  async function handleSwitchRuntimeMode(nextMode: "host" | "virtual") {
    setSwitchingMode(true);
    try {
      const res = await client.setRuntimeMode(nextMode, { width: 1920, height: 1080 });
      setRuntimeModeInfo(res);
      onRuntimeModeChange?.(res.mode);
      const disp = await client.getDisplays(true).catch(() => ({ displays: [] }));
      setAllDisplays(Array.isArray(disp.displays) ? disp.displays : []);
      onNotify?.(
        nextMode === "virtual"
          ? `Virtual Desktop active (${res.virtual.display ?? "isolated"} | ${res.virtual.width}x${res.virtual.height}). Your physical mouse is now free.`
          : "Switched back to Host Desktop.",
        "ok"
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      onNotify?.(
        err instanceof Error ? err.message : "Failed to switch desktop mode.",
        "err"
      );
    } finally {
      setSwitchingMode(false);
    }
  }

  function handleSaveGateway(event: FormEvent) {
    event.preventDefault();
    onCredentialsSaved(gatewayUrl, gatewayToken);
    void loadSettings();
  }

  return (
    <section aria-labelledby="settings-heading" className="stack-md">
      <h1 id="settings-heading" className="page-title">
        Settings
      </h1>

      <div className="settings-grid">
        <div className="stack-md">
          <div className="panel stack-sm">
            <h2 className="panel-title">Operator Preferences</h2>

            {loadState === "loading" ? (
              <StateBox
                variant="loading"
                title="Loading settings"
                detail="Reading stored operator preferences."
              />
            ) : null}

            {loadState === "error" ? (
              <StateBox
                variant="error"
                title="Failed to load settings"
                detail={loadError}
                action={
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void loadSettings()}
                  >
                    Retry
                  </button>
                }
              />
            ) : null}

            {loadState === "ready" ? (
              <form className="stack-sm" onSubmit={(e) => void handleSavePreferences(e)}>
                <div className="field">
                  <label className="field-label" htmlFor="settings-security-profile">
                    Security profile preset
                  </label>
                  <select
                    id="settings-security-profile"
                    className="select"
                    value={securityProfile}
                    onChange={(e) =>
                      setSecurityProfile(e.target.value as "safe" | "read_only" | "full")
                    }
                  >
                    <option value="safe">Safe (Default: risk-based approval)</option>
                    <option value="read_only">Read-Only (Observe tools only; blocks clicks/shell)</option>
                    <option value="full">Full Access (Auto-approve non-blocked tools)</option>
                  </select>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="settings-approval-mode">
                    Default approval mode
                  </label>
                  <select
                    id="settings-approval-mode"
                    className="select"
                    value={approvalMode}
                    onChange={(e) =>
                      setApprovalMode(e.target.value as ApprovalMode | "always_ask")
                    }
                  >
                    <option value="risk_based">Risk-based</option>
                    <option value="always_ask">Always ask</option>
                    <option value="always">Always</option>
                    <option value="yolo">YOLO (Auto-approve all commands)</option>
                    <option value="never">Never (Same as YOLO)</option>
                  </select>
                </div>

                <div className="row-wrap">
                  <button type="submit" className="btn btn-primary" disabled={saving}>
                    <IconSave />
                    <span>{saving ? "Saving..." : "Save Settings"}</span>
                  </button>
                </div>

                {saveMessage ? (
                  <div className="state-box state-box-ok" role="status">
                    {saveMessage}
                  </div>
                ) : null}

                {saveError ? (
                  <StateBox
                    variant="error"
                    title="Save failed"
                    detail={saveError}
                  />
                ) : null}
              </form>
            ) : null}
          </div>

          <div className="panel stack-sm">
            <h2 className="panel-title">Appearance</h2>
            <p className="muted-note">
              Switch between Warm Paper (light) and Calibrated Slate (dark).
            </p>
            <div className="segmented" role="group" aria-label="Theme selection">
              <button
                type="button"
                className="seg-btn"
                aria-pressed={theme === "light"}
                onClick={() => onThemeChange("light")}
              >
                <IconSun />
                <span>Light Theme</span>
              </button>
              <button
                type="button"
                className="seg-btn"
                aria-pressed={theme === "dark"}
                onClick={() => onThemeChange("dark")}
              >
                <IconMoon />
                <span>Dark Theme</span>
              </button>
            </div>
          </div>

          <div className="panel stack-sm">
            <h2 className="panel-title">Gateway Connection</h2>
            <p className="muted-note">
              Browser sessions store the bearer token in sessionStorage only.
            </p>
            <form className="stack-sm" onSubmit={handleSaveGateway}>
              <div className="field">
                <label className="field-label" htmlFor="gateway-url">
                  Agent Server URL
                </label>
                <input
                  id="gateway-url"
                  className="input mono"
                  value={gatewayUrl}
                  onChange={(e) => setGatewayUrl(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="gateway-token">
                  Bearer Token
                </label>
                <input
                  id="gateway-token"
                  className="input mono"
                  type="password"
                  autoComplete="off"
                  value={gatewayToken}
                  onChange={(e) => setGatewayToken(e.target.value)}
                  placeholder="Paste auth.token value"
                />
              </div>
              <button type="submit" className="btn btn-primary">
                Save Gateway Credentials
              </button>
            </form>
          </div>
        </div>

        <div className="stack-md">
          <div className="panel stack-sm">
            <div className="panel-header" style={{ marginBottom: 0 }}>
              <h2 className="panel-title">Virtual Desktop Mode (No Cursor Conflict)</h2>
              <span
                className={`badge ${
                  runtimeModeInfo?.mode === "virtual" ? "badge-ok" : ""
                }`}
              >
                {runtimeModeInfo?.mode === "virtual"
                  ? `Virtual (${runtimeModeInfo.virtual.display ?? "active"})`
                  : "Host Desktop"}
              </span>
            </div>
            <p className="muted-note">
              Runs AI agents inside an isolated headless Mutter display with its own cursor and keyboard so you can keep using your mouse freely. Watch AI live in Workbench Live Preview.
            </p>
            <div className="segmented" role="group" aria-label="Desktop runtime mode">
              <button
                type="button"
                className="seg-btn"
                aria-pressed={(runtimeModeInfo?.mode ?? "host") === "host"}
                disabled={switchingMode}
                onClick={() => void handleSwitchRuntimeMode("host")}
              >
                <span>Host Desktop</span>
              </button>
              <button
                type="button"
                className="seg-btn"
                aria-pressed={runtimeModeInfo?.mode === "virtual"}
                disabled={switchingMode || runtimeModeInfo?.supported === false}
                onClick={() => void handleSwitchRuntimeMode("virtual")}
              >
                <IconCpu />
                <span>
                  {switchingMode && runtimeModeInfo?.mode !== "virtual"
                    ? "Starting Virtual..."
                    : "Virtual Desktop (Isolated)"}
                </span>
              </button>
            </div>
            {runtimeModeInfo?.mode === "virtual" ? (
              <p className="muted-note mono">
                Isolated display: {runtimeModeInfo.virtual.display} ({runtimeModeInfo.virtual.width}x
                {runtimeModeInfo.virtual.height}) | Apps launched via process.launch open inside this virtual desktop.
              </p>
            ) : null}
          </div>

          <div className="panel stack-sm">
            <div className="panel-header" style={{ marginBottom: 0 }}>
              <h2 className="panel-title">Display Access (Allowed Monitors)</h2>
              <span className={`badge ${allowedDisplays.length > 0 ? "badge-warn" : "badge-ok"}`}>
                {allowedDisplays.length > 0
                  ? `${allowedDisplays.length} allowed`
                  : "All monitors"}
              </span>
            </div>
            <p className="muted-note">
              Pick which monitors AI agents can see or click. Hidden monitors are blocked across screenshots, live stream, clicks, and window lists (even in YOLO mode).
            </p>
            {allDisplays.length > 0 ? (
              <div className="row-wrap">
                {allDisplays.map((d) => {
                  const isAllowed =
                    allowedDisplays.length === 0 || allowedDisplays.includes(d.id);
                  return (
                    <button
                      key={d.id}
                      type="button"
                      className={`btn ${isAllowed ? "btn-primary" : "btn-quiet"}`}
                      disabled={savingDisplays}
                      onClick={() => handleToggleDisplay(d.id)}
                    >
                      {isAllowed ? <IconCheck /> : <IconX />}
                      <span className="mono">
                        {d.id} ({d.bounds.width}x{d.bounds.height}
                        {d.primary ? ", primary" : ""})
                      </span>
                    </button>
                  );
                })}
                {allowedDisplays.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-quiet"
                    disabled={savingDisplays}
                    onClick={() =>
                      void persistAllowedDisplays([], "All monitors allowed for AI agents.")
                    }
                  >
                    <span>Allow All</span>
                  </button>
                ) : null}
              </div>
            ) : (
              <p className="muted-note">No displays reported by runtime yet.</p>
            )}
            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-quiet"
                disabled={resettingPortal}
                onClick={() => void handleResetPortalToken()}
              >
                <IconRefresh />
                <span>
                  {resettingPortal ? "Resetting..." : "Reset GNOME Share Prompt"}
                </span>
              </button>
            </div>
          </div>

          <div className="panel stack-sm">
            <div className="panel-header" style={{ marginBottom: 0 }}>
              <h2 className="panel-title">Privacy &amp; Excluded Apps</h2>
              <span className={`badge ${blockedApps.length > 0 ? "badge-ok" : ""}`}>
                {blockedApps.length} excluded
              </span>
            </div>
            <p className="muted-note">
              AI agents cannot launch, click, type into, list, or see excluded apps (masked black in screenshots and live stream; even YOLO mode respects this list).
            </p>
            <form
              className="row-wrap"
              onSubmit={(e) => {
                e.preventDefault();
                handleAddBlockedApp(blockedAppInput);
              }}
            >
              <input
                aria-label="App name to exclude"
                className="input mono"
                style={{ flex: "1 1 180px" }}
                value={blockedAppInput}
                onChange={(e) => setBlockedAppInput(e.target.value)}
                placeholder="e.g. ferdium, telegram, 1password"
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={savingBlockedApps || !blockedAppInput.trim()}
              >
                <IconShield />
                <span>Exclude App</span>
              </button>
            </form>

            {runningApps.length > 0 ? (
              <div className="stack-sm">
                <span className="field-label">Currently Open Apps (1-click exclude)</span>
                <div className="row-wrap">
                  {runningApps.map((appName) => {
                    const active = blockedApps.includes(appName);
                    return (
                      <button
                        key={appName}
                        type="button"
                        className={`btn ${active ? "btn-primary" : "btn-quiet"}`}
                        disabled={savingBlockedApps || active}
                        onClick={() => handleAddBlockedApp(appName)}
                      >
                        {active ? <IconCheck /> : <IconShield />}
                        <span className="mono">{appName}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <div className="row-wrap">
              {["1password", "bitwarden", "keepassxc", "telegram", "whatsapp", "signal"].map(
                (preset) => {
                  const active = blockedApps.includes(preset);
                  return (
                    <button
                      key={preset}
                      type="button"
                      className={`btn ${active ? "btn-primary" : "btn-quiet"}`}
                      disabled={savingBlockedApps || active}
                      onClick={() => handleAddBlockedApp(preset)}
                    >
                      {active ? <IconCheck /> : <IconShield />}
                      <span className="mono">{preset}</span>
                    </button>
                  );
                }
              )}
            </div>

            {blockedApps.length > 0 ? (
              <div className="row-wrap">
                {blockedApps.map((appName) => (
                  <span key={appName} className="badge badge-warn mono" style={{ gap: "6px" }}>
                    <span>{appName}</span>
                    <button
                      type="button"
                      className="btn btn-icon-only"
                      style={{ width: "20px", minWidth: "20px", minHeight: "20px" }}
                      aria-label={`Remove ${appName}`}
                      disabled={savingBlockedApps}
                      onClick={() => handleRemoveBlockedApp(appName)}
                    >
                      <IconX />
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <p className="muted-note">No apps excluded yet.</p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
