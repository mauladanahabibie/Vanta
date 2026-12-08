import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { ModelInfo } from "@danzz/contracts";
import {
  IconCheck,
  IconPlay,
  IconPlug,
  IconRefresh,
  IconSave,
  IconTrash,
  IconZap
} from "../../components/Icons.js";
import { StateBox } from "../../components/StateBox.js";
import {
  AgentApiClient,
  ApiError,
  type DetectedProvider,
  type ProbeProviderResponse,
  type TestProviderResponse
} from "../../lib/api-client.js";

interface LlmViewProps {
  client: AgentApiClient;
  onAuthRequired: () => void;
  onNotify?: (message: string, variant?: "ok" | "warn" | "err") => void;
}

export function LlmView({ client, onAuthRequired, onNotify }: LlmViewProps) {
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState("");

  const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1");
  const [model, setModel] = useState("");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [hasApiKey, setHasApiKey] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState("");
  const [saveError, setSaveError] = useState("");

  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState("");
  const [probeResult, setProbeResult] = useState<ProbeProviderResponse | null>(null);
  const [testingChat, setTestingChat] = useState(false);
  const [testChatError, setTestChatError] = useState("");
  const [testChatResult, setTestChatResult] = useState<TestProviderResponse | null>(null);
  const [modelFilter, setModelFilter] = useState("");
  const [selectingModelId, setSelectingModelId] = useState<string | null>(null);

  const [detectedProviders, setDetectedProviders] = useState<DetectedProvider[]>([]);
  const [scanningProviders, setScanningProviders] = useState(false);
  const [connectingProviderId, setConnectingProviderId] = useState<string | null>(null);

  const loadProviderSettings = useCallback(async () => {
    setLoadState("loading");
    setLoadError("");
    try {
      const data = await client.getSettings();
      setBaseUrl(data.base_url ?? "https://api.openai.com/v1");
      setModel(data.model ?? "");
      setHasApiKey(Boolean(data.has_api_key));
      setApiKeyInput("");
      setLoadState("ready");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setLoadError(err instanceof Error ? err.message : String(err));
      setLoadState("error");
    }
  }, [client, onAuthRequired]);

  const scanLocalProviders = useCallback(async () => {
    setScanningProviders(true);
    try {
      const res = await client.detectLocalProviders();
      setDetectedProviders(Array.isArray(res.providers) ? res.providers : []);
    } catch {
      // Auto-detection is best-effort; manual configuration remains available.
    } finally {
      setScanningProviders(false);
    }
  }, [client]);

  useEffect(() => {
    void loadProviderSettings();
    void scanLocalProviders();
  }, [loadProviderSettings, scanLocalProviders]);

  async function handleConnectLocalProvider(provider: DetectedProvider) {
    setConnectingProviderId(provider.id);
    setSaveMessage("");
    setSaveError("");
    setProbeError("");
    try {
      const res = await client.connectLocalProvider(provider.id);
      setBaseUrl(res.settings.base_url ?? provider.base_url);
      setModel(res.settings.model ?? provider.default_model ?? "");
      setHasApiKey(Boolean(res.settings.has_api_key));
      setApiKeyInput("");
      if (res.probe.models.length > 0 || res.probe.reachable) {
        setProbeResult({
          base_url: res.probe.base_url,
          reachable: res.probe.reachable,
          models: res.probe.models
        });
      }
      if (res.probe.error) {
        setProbeError(res.probe.error);
      }
      const msg = `Connected ${provider.name} (${res.probe.models.length} model(s)).`;
      setSaveMessage(msg);
      onNotify?.(msg, res.probe.error ? "warn" : "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      const msg = err instanceof Error ? err.message : String(err);
      setSaveError(msg);
      onNotify?.(`Failed to connect ${provider.name}: ${msg}`, "err");
    } finally {
      setConnectingProviderId(null);
    }
  }

  async function handleSaveProvider(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setSaveMessage("");
    setSaveError("");
    try {
      const updated = await client.updateSettings({
        base_url: baseUrl.trim(),
        model: model.trim(),
        ...(apiKeyInput.trim().length > 0 ? { api_key: apiKeyInput.trim() } : {})
      });
      setHasApiKey(Boolean(updated.has_api_key));
      setApiKeyInput("");
      setSaveMessage("Provider saved. API key stays in OS keyring.");
      onNotify?.("LLM provider saved.", "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleClearApiKey() {
    setSaving(true);
    setSaveMessage("");
    setSaveError("");
    try {
      const updated = await client.updateSettings({ api_key: null });
      setHasApiKey(Boolean(updated.has_api_key));
      setApiKeyInput("");
      setSaveMessage("API key removed from OS keyring.");
      onNotify?.("API key removed from OS keyring.", "ok");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection() {
    setProbing(true);
    setProbeError("");
    setProbeResult(null);
    try {
      const res = await client.probeProvider({
        base_url: baseUrl.trim() || undefined,
        model: model.trim() || undefined,
        ...(apiKeyInput.trim().length > 0 ? { api_key: apiKeyInput.trim() } : {})
      });
      setProbeResult(res);
      onNotify?.(`Connected: ${res.models.length} model(s) discovered.`, "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing(false);
    }
  }

  async function handleTestChat() {
    setTestingChat(true);
    setTestChatError("");
    setTestChatResult(null);
    try {
      const res = await client.testProvider({
        base_url: baseUrl.trim() || undefined,
        model: model.trim() || undefined,
        ...(apiKeyInput.trim().length > 0 ? { api_key: apiKeyInput.trim() } : {})
      });
      setTestChatResult(res);
      onNotify?.(`LLM test OK (${res.duration_ms}ms): ${res.reply.slice(0, 60)}`, "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      const msg = err instanceof Error ? err.message : String(err);
      setTestChatError(msg);
      onNotify?.(`LLM test failed: ${msg}`, "err");
    } finally {
      setTestingChat(false);
    }
  }

  async function handleSelectModel(modelId: string) {
    setModel(modelId);
    setSelectingModelId(modelId);
    setSaveError("");
    try {
      await client.updateSettings({ model: modelId });
      setSaveMessage(`Active model set to ${modelId}.`);
      onNotify?.(`Model selected and saved: ${modelId}`, "ok");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setSaveError(err instanceof Error ? err.message : String(err));
      onNotify?.("Failed to save selected model.", "err");
    } finally {
      setSelectingModelId(null);
    }
  }

  return (
    <section aria-labelledby="llm-heading" className="stack-md">
      <h1 id="llm-heading" className="page-title">
        LLM Provider
      </h1>

      <div className="settings-grid">
        <div className="panel stack-sm">
          <div className="panel-header" style={{ marginBottom: 0 }}>
            <h2 className="panel-title">Detected Local Providers</h2>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={scanningProviders}
              onClick={() => void scanLocalProviders()}
            >
              <IconRefresh />
              <span>{scanningProviders ? "Scanning..." : "Scan Providers"}</span>
            </button>
          </div>

          <p className="muted-note">
            Auto-detects OpenCode, OpenCode-Hop, Hermes, OMP, VansRouter, Ollama, and LM Studio. API keys are imported straight into OS keyring and never shown in the UI.
          </p>

          {detectedProviders.length > 0 ? (
            <ul className="stream-list">
              {detectedProviders.map((prov) => {
                const isConnecting = connectingProviderId === prov.id;
                const isActive =
                  baseUrl.trim().replace(/\/+$/, "") ===
                    prov.base_url.trim().replace(/\/+$/, "") &&
                  (!prov.default_model || model.trim() === prov.default_model) &&
                  (prov.base_url.startsWith("cli://") || !prov.has_api_key || hasApiKey);
                return (
                  <li key={prov.id} className="stream-item">
                    <div
                      className="row-wrap"
                      style={{ justifyContent: "space-between" }}
                    >
                      <div className="row-wrap">
                        <strong>{prov.name}</strong>
                        <span
                          className={`badge ${prov.reachable ? "badge-ok" : "badge-warn"}`}
                        >
                          {prov.reachable
                            ? prov.models_count > 0
                              ? `${prov.models_count} models`
                              : "Reachable"
                            : "Offline"}
                        </span>
                        {prov.has_api_key ? (
                          <span className="badge">Key ready</span>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        className={`btn ${isActive ? "btn-quiet" : "btn-primary"}`}
                        disabled={isConnecting}
                        onClick={() => void handleConnectLocalProvider(prov)}
                      >
                        {isActive ? <IconCheck /> : <IconPlug />}
                        <span>
                          {isConnecting
                            ? "Connecting..."
                            : isActive
                              ? "Reconnect"
                              : "Connect"}
                        </span>
                      </button>
                    </div>
                    <span className="muted-note mono">
                      {prov.base_url}
                      {prov.default_model ? ` | model: ${prov.default_model}` : ""}
                    </span>
                    {prov.note ? (
                      <span className="muted-note">{prov.note}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <StateBox
              variant={scanningProviders ? "loading" : "empty"}
              title={
                scanningProviders
                  ? "Scanning local providers"
                  : "No local providers detected"
              }
              detail={
                scanningProviders
                  ? "Checking OpenCode, OpenCode-Hop, Hermes, OMP, and local OpenAI-compatible ports."
                  : "Click Scan Providers after starting your local router or configure an endpoint manually on the right."
              }
            />
          )}
        </div>

        <div className="panel stack-sm">
          <h2 className="panel-title">Manual Provider Configuration</h2>

          {loadState === "loading" ? (
            <StateBox
              variant="loading"
              title="Loading LLM configuration"
              detail="Reading stored endpoint and OS keyring status."
            />
          ) : null}

          {loadState === "error" ? (
            <StateBox
              variant="error"
              title="Failed to load LLM configuration"
              detail={loadError}
              action={
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void loadProviderSettings()}
                >
                  Retry
                </button>
              }
            />
          ) : null}

          {loadState === "ready" ? (
            <form className="stack-sm" onSubmit={(e) => void handleSaveProvider(e)}>
              <div className="field">
                <label className="field-label" htmlFor="provider-base-url">
                  Base URL
                </label>
                <input
                  id="provider-base-url"
                  className="input mono"
                  type="url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.openai.com/v1"
                />
              </div>

              <div className="field">
                <label className="field-label" htmlFor="provider-model">
                  Model
                </label>
                <input
                  id="provider-model"
                  className="input mono"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="gpt-4o"
                />
              </div>

              <div className="field">
                <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                  <label className="field-label" htmlFor="provider-api-key">
                    API Key
                  </label>
                  <span
                    className={`badge ${hasApiKey || baseUrl.trim().startsWith("cli://") ? "badge-ok" : ""}`}
                  >
                    {baseUrl.trim().startsWith("cli://")
                      ? "Managed by CLI"
                      : hasApiKey
                        ? "Saved in OS keyring"
                        : "Not set"}
                  </span>
                </div>
                <input
                  id="provider-api-key"
                  className="input mono"
                  type="password"
                  autoComplete="off"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder="Stored in OS keyring"
                />
              </div>

              <div className="row-wrap">
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  <IconSave />
                  <span>{saving ? "Saving..." : "Save Provider"}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={probing}
                  onClick={() => void handleTestConnection()}
                >
                  <IconZap />
                  <span>{probing ? "Probing..." : "List Models"}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={testingChat}
                  onClick={() => void handleTestChat()}
                >
                  <IconPlay />
                  <span>{testingChat ? "Testing..." : "Test LLM"}</span>
                </button>
                {hasApiKey ? (
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={saving}
                    onClick={() => void handleClearApiKey()}
                  >
                    <IconTrash />
                    <span>Clear Key</span>
                  </button>
                ) : null}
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

              {testChatError ? (
                <StateBox
                  variant="error"
                  title="LLM test failed"
                  detail={testChatError}
                />
              ) : null}

              {testChatResult ? (
                <div className="state-box state-box-ok" role="status">
                  <strong>
                    LLM Test OK ({testChatResult.duration_ms}ms | {testChatResult.model})
                  </strong>
                  <span className="mono">{testChatResult.reply || "(empty reply)"}</span>
                </div>
              ) : null}

              {probeError ? (
                <StateBox
                  variant="error"
                  title="Connection probe failed"
                  detail={probeError}
                />
              ) : null}

              {probeResult ? (
                <div className="stack-sm">
                  <div className="state-box state-box-ok" role="status">
                    <strong>Connected to {probeResult.base_url}</strong>
                    <span>
                      Discovered {probeResult.models.length} model(s).
                    </span>
                  </div>
                  {probeResult.models.length > 0 ? (
                    (() => {
                      const query = modelFilter.trim().toLowerCase();
                      const filtered = query
                        ? probeResult.models.filter((item) =>
                            item.id.toLowerCase().includes(query)
                          )
                        : probeResult.models;
                      const visible = filtered.slice(0, 50);
                      return (
                        <div className="stack-sm">
                          {probeResult.models.length > 8 ? (
                            <div className="field">
                              <label className="field-label" htmlFor="model-search-filter">
                                Filter models ({filtered.length} matching)
                              </label>
                              <input
                                id="model-search-filter"
                                className="input mono"
                                value={modelFilter}
                                onChange={(e) => setModelFilter(e.target.value)}
                                placeholder="Search model id..."
                              />
                            </div>
                          ) : null}
                          <ul className="stream-list">
                            {visible.map((item: ModelInfo) => {
                              const isSelected = model.trim() === item.id;
                              const isSavingThis = selectingModelId === item.id;
                              return (
                                <li key={item.id} className="stream-item">
                                  <div
                                    className="row-wrap"
                                    style={{ justifyContent: "space-between" }}
                                  >
                                    <span className="mono">{item.id}</span>
                                    <button
                                      type="button"
                                      className={`btn ${isSelected ? "btn-primary" : "btn-quiet"}`}
                                      disabled={isSelected || isSavingThis}
                                      onClick={() => void handleSelectModel(item.id)}
                                    >
                                      {isSelected ? <IconCheck /> : null}
                                      <span>
                                        {isSavingThis
                                          ? "Saving..."
                                          : isSelected
                                            ? "Selected"
                                            : "Use Model"}
                                      </span>
                                    </button>
                                  </div>
                                  <span className="muted-note mono">
                                    vision: {String(item.capabilities?.supports_vision ?? false)} | tools:{" "}
                                    {String(item.capabilities?.supports_tools ?? false)} | stream:{" "}
                                    {String(item.capabilities?.supports_streaming ?? false)}
                                  </span>
                                </li>
                              );
                            })}
                          </ul>
                          {filtered.length > visible.length ? (
                            <p className="muted-note">
                              Showing first {visible.length} of {filtered.length} models. Use the filter above to narrow results.
                            </p>
                          ) : null}
                        </div>
                      );
                    })()
                  ) : null}
                </div>
              ) : null}
            </form>
          ) : null}
        </div>
      </div>
    </section>
  );
}
