import { useCallback, useEffect, useState } from "react";
import type { CapabilityMatrix, DisplayInfo, RuntimeInfo } from "@danzz/contracts";
import { IconRefresh } from "../../components/Icons.js";
import { StateBox } from "../../components/StateBox.js";
import {
  AgentApiClient,
  ApiError,
  type ToolCatalogEntry
} from "../../lib/api-client.js";

interface ToolsViewProps {
  client: AgentApiClient;
  onAuthRequired: () => void;
}

const CAPABILITY_LABELS: Array<{ key: keyof CapabilityMatrix["capabilities"]; label: string }> = [
  { key: "screen_capture", label: "Screen Capture" },
  { key: "mouse_input", label: "Mouse Input" },
  { key: "keyboard_input", label: "Keyboard Input" },
  { key: "accessibility", label: "Accessibility (AT-SPI / UIA)" },
  { key: "window_management", label: "Window Management" },
  { key: "multi_monitor", label: "Multi-Monitor" },
  { key: "drag_and_drop", label: "Drag and Drop" }
];

export function ToolsView({ client, onAuthRequired }: ToolsViewProps) {
  const [info, setInfo] = useState<RuntimeInfo | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilityMatrix | null>(null);
  const [displays, setDisplays] = useState<DisplayInfo[]>([]);
  const [tools, setTools] = useState<ToolCatalogEntry[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState("");

  const loadToolsAndRuntime = useCallback(async () => {
    setLoadState("loading");
    setLoadError("");
    try {
      const [infoRes, capRes, displaysRes, toolsRes] = await Promise.all([
        client.getSystemInfo(),
        client.getCapabilities(),
        client.getDisplays(),
        client.getTools()
      ]);
      setInfo(infoRes);
      setCapabilities(capRes);
      setDisplays(Array.isArray(displaysRes.displays) ? displaysRes.displays : []);
      setTools(Array.isArray(toolsRes.tools) ? toolsRes.tools : []);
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
    void loadToolsAndRuntime();
  }, [loadToolsAndRuntime]);

  return (
    <section aria-labelledby="tools-heading" className="stack-md">
      <div className="panel-header" style={{ marginBottom: 0 }}>
        <h1 id="tools-heading" className="page-title" style={{ marginBottom: 0 }}>
          Tools and Capabilities
        </h1>
        <button
          type="button"
          className="btn btn-quiet"
          onClick={() => void loadToolsAndRuntime()}
        >
          <IconRefresh />
          <span>Refresh Runtime</span>
        </button>
      </div>

      {loadState === "loading" ? (
        <StateBox
          variant="loading"
          title="Loading runtime capabilities"
          detail="Querying desktop runtime capabilities, displays, and registered tool schemas."
        />
      ) : null}

      {loadState === "error" ? (
        <StateBox
          variant="error"
          title="Runtime probe failed"
          detail={loadError}
          action={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void loadToolsAndRuntime()}
            >
              Retry
            </button>
          }
        />
      ) : null}

      {loadState === "ready" ? (
        <>
          <div className="panel stack-sm">
            <h2 className="panel-title">Runtime Capabilities</h2>
            {capabilities && info ? (
              <>
                <div className="row-wrap mono" style={{ fontSize: "0.875rem" }}>
                  <span className="badge">Platform: {info.platform}</span>
                  <span className="badge">Session: {capabilities.session_type}</span>
                  <span className="badge">Desktop: {capabilities.desktop}</span>
                  <span className="badge">Version: {info.version}</span>
                </div>

                <div className="capability-grid">
                  {CAPABILITY_LABELS.map(({ key, label }) => {
                    const available = capabilities.capabilities[key];
                    return (
                      <div key={key} className="capability-row">
                        <span>{label}</span>
                        <span className={`badge ${available ? "badge-ok" : "badge-err"}`}>
                          {available ? "Available" : "Unavailable"}
                        </span>
                      </div>
                    );
                  })}
                </div>

                {!capabilities.capabilities.window_management &&
                capabilities.session_type === "wayland" ? (
                  <p className="muted-note">
                    Window Management is Unavailable on GNOME Wayland by design: Wayland isolates window focus and move control between apps for security. window.list (AT-SPI2), screen capture, and pointer/keyboard input still work via XDG Portals.
                  </p>
                ) : null}
              </>
            ) : (
              <StateBox
                variant="empty"
                title="No capability matrix"
                detail="Runtime returned no capability metadata. Verify the desktop runtime process is running."
              />
            )}

            <h3 style={{ margin: "var(--spacing-sm) 0 0 0", fontSize: "0.9375rem" }}>
              Connected Displays
            </h3>
            {displays.length === 0 ? (
              <StateBox
                variant="empty"
                title="No displays reported"
                detail="No active displays were returned by the desktop runtime."
              />
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>ID</th>
                      <th>Name</th>
                      <th>Bounds</th>
                      <th>Scale</th>
                      <th>Primary</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displays.map((d) => (
                      <tr key={d.id}>
                        <td className="mono">{d.id}</td>
                        <td>{d.name}</td>
                        <td className="mono">
                          {d.bounds.width}x{d.bounds.height} at ({d.bounds.x},{d.bounds.y})
                        </td>
                        <td className="mono">{d.scale_factor}x</td>
                        <td>{d.primary ? "Yes" : "No"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="panel stack-sm">
            <h2 className="panel-title">Registered Tool Catalog</h2>
            {tools.length === 0 ? (
              <StateBox
                variant="empty"
                title="No registered tools"
                detail="Agent server returned an empty tool registry."
              />
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Tool</th>
                      <th>Risk Tier</th>
                      <th>Required Fields</th>
                      <th>Parameters</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tools.map((tool) => {
                      const props = tool.schema.properties
                        ? Object.keys(tool.schema.properties)
                        : [];
                      const required = tool.schema.required ?? [];
                      return (
                        <tr key={tool.name}>
                          <td className="mono">{tool.name}</td>
                          <td>
                            <span
                              className={`badge ${
                                tool.riskTier === "observe" || tool.riskTier === "low"
                                  ? "badge-ok"
                                  : tool.riskTier === "execute" ||
                                      tool.riskTier === "critical" ||
                                      tool.riskTier === "high"
                                    ? "badge-err"
                                    : "badge-warn"
                              }`}
                            >
                              {tool.riskTier}
                            </span>
                          </td>
                          <td className="mono">
                            {required.length > 0 ? required.join(", ") : "none"}
                          </td>
                          <td className="mono">
                            {props.length > 0 ? props.join(", ") : "none"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}
