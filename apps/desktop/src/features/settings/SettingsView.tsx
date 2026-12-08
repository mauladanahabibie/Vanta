import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { ApprovalMode } from "@danzz/contracts";
import {
  IconCheck,
  IconMoon,
  IconSave,
  IconShield,
  IconSun,
  IconX
} from "../../components/Icons.js";
import { StateBox } from "../../components/StateBox.js";
import { AgentApiClient, ApiError } from "../../lib/api-client.js";

interface SettingsViewProps {
  client: AgentApiClient;
  theme: "light" | "dark";
  onThemeChange: (theme: "light" | "dark") => void;
  onDefaultApprovalModeChange: (mode: ApprovalMode | "always_ask") => void;
  onCredentialsSaved: (serverUrl: string, token: string) => void;
  onAuthRequired: () => void;
  onNotify?: (message: string, variant?: "ok" | "warn" | "err") => void;
}

export function SettingsView({
  client,
  theme,
  onThemeChange,
  onDefaultApprovalModeChange,
  onCredentialsSaved,
  onAuthRequired,
  onNotify
}: SettingsViewProps) {
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState("");

  const [approvalMode, setApprovalMode] = useState<ApprovalMode | "always_ask">("risk_based");
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState("");
  const [saveError, setSaveError] = useState("");

  const [blockedApps, setBlockedApps] = useState<string[]>([]);
  const [blockedAppInput, setBlockedAppInput] = useState("");
  const [savingBlockedApps, setSavingBlockedApps] = useState(false);
  const [runningApps, setRunningApps] = useState<string[]>([]);

  const [gatewayUrl, setGatewayUrl] = useState(client.getServerUrl());
  const [gatewayToken, setGatewayToken] = useState(client.getToken());

  const loadSettings = useCallback(async () => {
    setLoadState("loading");
    setLoadError("");
    try {
      const data = await client.getSettings();
      setBlockedApps(Array.isArray(data.blocked_apps) ? data.blocked_apps : []);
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
