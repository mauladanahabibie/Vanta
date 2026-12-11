import { invoke } from "@tauri-apps/api/core";
import type {
  AccessibilityNode,
  ApprovalMode,
  CapabilityMatrix,
  DisplayInfo,
  EventEnvelope,
  JsonSchemaObject,
  ModelInfo,
  OCRResult,
  PolicyRiskTier,
  RuntimeInfo,
  ScreenCapture,
  ToolResult,
  WindowInfo
} from "@danzz/contracts";

export const DEFAULT_SERVER_URL = "http://127.0.0.1:17890";
const TOKEN_STORAGE_KEY = "danzz_auth_token";
const SERVER_URL_STORAGE_KEY = "danzz_server_url";

declare global {
  interface Window {
    __DANZZ_CONFIG__?: {
      serverUrl?: string;
      authToken?: string;
    };
  }
}

export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export interface TaskRecord {
  id: string;
  task_id?: string;
  prompt: string;
  mode: string;
  status: TaskStatus;
  approval_mode: string;
  max_steps: number;
  step_count: number;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface ApprovalRecord {
  id: string;
  request_id: string;
  task_id: string | null;
  tool_name: string;
  args_json: string;
  args_hash: string;
  reason: string;
  status: "pending" | "approved" | "denied";
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
  consumed_at: string | null;
}

export interface AuditLogRecord {
  id: string;
  correlation_id: string;
  task_id: string | null;
  tool_name: string;
  caller: string;
  decision: string;
  risk_tier: string;
  args_json: string;
  args_hash: string;
  approval_id: string | null;
  success: boolean | null;
  error_code: string | null;
  duration_ms: number | null;
  reason: string | null;
  created_at: string;
}

export interface ToolCatalogEntry {
  name: string;
  riskTier: PolicyRiskTier | "observe" | "interact" | "execute";
  schema: JsonSchemaObject;
}

export interface SafeSettingsPayload {
  base_url?: string;
  model?: string;
  approval_mode?: string;
  direct_actions_approval_mode?: string;
  theme?: string;
  mcp_scopes?: string[];
  external_agent_mode?: "auto" | "approve";
  security_profile?: "safe" | "read_only" | "full";
  tool_policies?: Record<string, "allow" | "ask" | "deny">;
  blocked_apps?: string[];
  allowed_displays?: string[];
  has_api_key: boolean;
}

export interface UpdateSettingsPayload {
  base_url?: string;
  model?: string;
  approval_mode?: ApprovalMode | "always_ask";
  direct_actions_approval_mode?: ApprovalMode | "always_ask";
  security_profile?: "safe" | "read_only" | "full";
  tool_policies?: Record<string, "allow" | "ask" | "deny">;
  theme?: "light" | "dark";
  mcp_scopes?: Array<"observe" | "interact" | "execute">;
  external_agent_mode?: "auto" | "approve";
  blocked_apps?: string[];
  allowed_displays?: string[];
  api_key?: string | null;
}

export interface RpcHealthResponse {
  ok: boolean;
  status: "healthy" | "hung" | "disconnected";
  latency_ms: number;
  error?: string;
}

export interface RuntimeModeResponse {
  mode: "host" | "virtual";
  supported: boolean;
  virtual: {
    running: boolean;
    display: string | null;
    wayland_display: string | null;
    width: number;
    height: number;
    pid: number | null;
  };
}

export type ExternalAgentStatus = "pending" | "approved" | "denied";

export interface ExternalAgentRecord {
  id: string;
  label: string;
  ip: string;
  user_agent: string;
  status: ExternalAgentStatus;
  first_seen_at: string;
  last_seen_at: string;
  last_path: string;
}

export interface ProbeProviderResponse {
  base_url: string;
  reachable: boolean;
  models: ModelInfo[];
  probed?: ModelInfo;
}

export interface TestProviderResponse {
  ok: boolean;
  model: string;
  reply: string;
  duration_ms: number;
  finish_reason: string;
}

export interface DetectedProvider {
  id: string;
  name: string;
  source: string;
  base_url: string;
  default_model: string | null;
  has_api_key: boolean;
  reachable: boolean;
  models_count: number;
  note: string | null;
}

export interface ConnectLocalProviderResponse {
  provider: DetectedProvider;
  settings: SafeSettingsPayload;
  probe: {
    base_url: string;
    reachable: boolean;
    models: ModelInfo[];
    error?: string;
  };
}

export interface ScreenshotDetail extends ScreenCapture {
  image_hash: string;
  created_at: string;
  expires_at: string;
}

export type TailscaleState =
  | "not_installed"
  | "stopped"
  | "needs_login"
  | "connected"
  | "error";

export interface TailscaleStatus {
  installed: boolean;
  state: TailscaleState;
  backend_state: string | null;
  version: string | null;
  hostname: string | null;
  dns_name: string | null;
  ipv4: string | null;
  auth_url: string | null;
  serve_enabled: boolean;
  serve_url: string | null;
  download_url: string;
  install_command: string;
  error: string | null;
}

export interface RemoteAccessInfo {
  local_url: string;
  port: number;
  username: string;
  mcp_entry_path: string;
  node_path: string;
  llm_configured?: boolean;
  stale_binaries?: string[];
  tailscale: TailscaleStatus;
}

export interface RemoteAccessActionResult {
  remote_access: RemoteAccessInfo;
  action_message: string;
  auth_url?: string | null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(status: number, code: string, message: string, retryable = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function resolveInitialServerUrl(): string {
  if (typeof window !== "undefined") {
    const fromGlobal = window.__DANZZ_CONFIG__?.serverUrl?.trim();
    if (fromGlobal) return fromGlobal.replace(/\/+$/, "");
    const stored = localStorage.getItem(SERVER_URL_STORAGE_KEY)?.trim();
    if (stored) return stored.replace(/\/+$/, "");
  }
  return DEFAULT_SERVER_URL;
}

export function resolveInitialToken(): string {
  if (typeof window === "undefined") return "";
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("token")?.trim();
    if (fromQuery) {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, fromQuery);
      return fromQuery;
    }
  } catch {
    // Ignore malformed query string in restricted contexts.
  }
  const stored = sessionStorage.getItem(TOKEN_STORAGE_KEY)?.trim();
  if (stored) return stored;
  return window.__DANZZ_CONFIG__?.authToken?.trim() ?? "";
}

export function persistGatewayCredentials(serverUrl: string, token: string): void {
  if (typeof window === "undefined") return;
  const cleanUrl = serverUrl.trim().replace(/\/+$/, "") || DEFAULT_SERVER_URL;
  localStorage.setItem(SERVER_URL_STORAGE_KEY, cleanUrl);
  const cleanToken = token.trim();
  if (cleanToken) {
    sessionStorage.setItem(TOKEN_STORAGE_KEY, cleanToken);
  } else {
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

export interface TauriGatewayBootstrap {
  base_url: string;
  ws_url: string;
  token: string | null;
  token_warning: string | null;
}

export async function resolveTauriBootstrap(): Promise<TauriGatewayBootstrap | null> {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    return null;
  }
  try {
    return await invoke<TauriGatewayBootstrap>("get_gateway_bootstrap");
  } catch (err) {
    return {
      base_url: DEFAULT_SERVER_URL,
      ws_url: DEFAULT_SERVER_URL.replace(/^http/, "ws"),
      token: null,
      token_warning: `Tauri bootstrap failed: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

export type WsConnectionState = "disconnected" | "connecting" | "connected" | "error";

export class AgentApiClient {
  private serverUrl: string;
  private token: string;

  constructor(opts?: { serverUrl?: string; token?: string }) {
    this.serverUrl = (opts?.serverUrl ?? resolveInitialServerUrl()).replace(/\/+$/, "");
    this.token = opts?.token ?? resolveInitialToken();
  }

  getServerUrl(): string {
    return this.serverUrl;
  }

  getToken(): string {
    return this.token;
  }

  setCredentials(serverUrl: string, token: string): void {
    this.serverUrl = (serverUrl.trim() || DEFAULT_SERVER_URL).replace(/\/+$/, "");
    this.token = token.trim();
    persistGatewayCredentials(this.serverUrl, this.token);
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    requiresAuth = true
  ): Promise<T> {
    if (requiresAuth && !this.token) {
      throw new ApiError(
        401,
        "PERMISSION_DENIED",
        "Gateway bearer token is not set. Paste your auth.token to connect.",
        false
      );
    }

    const headers = new Headers(init.headers);
    headers.set("X-Danzz-Client", "desktop-ui");
    if (requiresAuth) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    if (init.body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    let response: Response;
    try {
      response = await fetch(`${this.serverUrl}/api/v1${path}`, {
        ...init,
        headers
      });
    } catch (err) {
      throw new ApiError(
        0,
        "RUNTIME_DISCONNECTED",
        `Cannot reach agent server at ${this.serverUrl}: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    }

    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const errObj =
        parsed !== null &&
        typeof parsed === "object" &&
        "error" in parsed &&
        parsed.error !== null &&
        typeof parsed.error === "object"
          ? (parsed.error as { code?: string; message?: string; retryable?: boolean })
          : null;
      throw new ApiError(
        response.status,
        errObj?.code ?? (response.status === 401 ? "PERMISSION_DENIED" : "INTERNAL_ERROR"),
        errObj?.message ?? `Request failed with HTTP ${response.status}`,
        Boolean(errObj?.retryable)
      );
    }

    return parsed as T;
  }

  getHealth(): Promise<{ status: string }> {
    return this.request("/health", { method: "GET" }, false);
  }

  getSystemInfo(): Promise<RuntimeInfo> {
    return this.request("/system/info", { method: "GET" });
  }

  getRpcHealth(): Promise<RpcHealthResponse> {
    return this.request("/health/rpc", { method: "GET" });
  }

  getRuntimeMode(): Promise<RuntimeModeResponse> {
    return this.request("/runtime/mode", { method: "GET" });
  }

  setRuntimeMode(
    mode: "host" | "virtual",
    options?: { width?: number; height?: number }
  ): Promise<RuntimeModeResponse> {
    return this.request("/runtime/mode", {
      method: "POST",
      body: JSON.stringify({ mode, ...(options ?? {}) })
    });
  }

  emergencyStop(): Promise<{
    stopped: boolean;
    cancelled_count: number;
    cancelled_task_ids: string[];
  }> {
    return this.request("/emergency-stop", { method: "POST", body: "{}" });
  }

  getCapabilities(): Promise<CapabilityMatrix> {
    return this.request("/system/capabilities", { method: "GET" });
  }

  getDisplays(includeAll = false): Promise<{ displays: DisplayInfo[] }> {
    return this.request(`/displays${includeAll ? "?all=1" : ""}`, { method: "GET" });
  }

  resetPortalToken(): Promise<{ reset: boolean; removed: boolean; message: string }> {
    return this.request("/system/reset-portal-token", { method: "POST", body: "{}" });
  }

  getWindows(): Promise<{ windows: WindowInfo[] }> {
    return this.request("/windows", { method: "GET" });
  }

  getTools(): Promise<{ tools: ToolCatalogEntry[] }> {
    return this.request("/tools", { method: "GET" });
  }

  captureScreenshot(options: Record<string, unknown> = {}): Promise<ScreenCapture & { image_hash?: string }> {
    return this.request("/screenshots", {
      method: "POST",
      body: JSON.stringify(options)
    });
  }

  getStreamUrl(opts?: {
    displayId?: string;
    fps?: number;
    maxWidth?: number;
    quality?: number;
  }): string {
    const params = new URLSearchParams();
    if (this.token) {
      params.set("token", this.token);
    }
    if (opts?.displayId) {
      params.set("display_id", opts.displayId);
    }
    params.set("fps", String(opts?.fps ?? 3));
    params.set("max_width", String(opts?.maxWidth ?? 1280));
    params.set("quality", String(opts?.quality ?? 70));
    return `${this.serverUrl}/api/v1/stream?${params.toString()}`;
  }

  getScreenshot(id: string): Promise<ScreenshotDetail> {
    return this.request(`/screenshots/${encodeURIComponent(id)}`, { method: "GET" });
  }

  executeAction<T = unknown>(
    tool: string,
    args: Record<string, unknown> = {}
  ): Promise<ToolResult<T>> {
    return this.request("/actions", {
      method: "POST",
      body: JSON.stringify({ tool, arguments: args })
    });
  }

  getAccessibilityTree(maxDepth = 4): Promise<ToolResult<AccessibilityNode[]>> {
    return this.executeAction<AccessibilityNode[]>("accessibility.get_tree", {
      max_depth: maxDepth
    });
  }

  runOcr(screenshotId: string): Promise<ToolResult<{ screenshot_id: string; results: OCRResult[] }>> {
    return this.executeAction("vision.ocr", { screenshot_id: screenshotId });
  }

  createTask(input: {
    prompt: string;
    max_steps?: number;
    approval_mode?: ApprovalMode | "always_ask";
  }): Promise<TaskRecord> {
    return this.request("/tasks", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  listTasks(limit = 50): Promise<{ tasks: TaskRecord[] }> {
    return this.request(`/tasks?limit=${limit}`, { method: "GET" });
  }

  getTask(taskId: string): Promise<TaskRecord> {
    return this.request(`/tasks/${encodeURIComponent(taskId)}`, { method: "GET" });
  }

  cancelTask(taskId: string, reason = "Stopped by operator"): Promise<TaskRecord> {
    return this.request(`/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason })
    });
  }

  listApprovals(taskId?: string): Promise<{ approvals: ApprovalRecord[] }> {
    const query = taskId ? `?task_id=${encodeURIComponent(taskId)}` : "";
    return this.request(`/approvals${query}`, { method: "GET" });
  }

  resolveApproval(
    approvalId: string,
    approved: boolean,
    args?: Record<string, unknown>
  ): Promise<ApprovalRecord> {
    return this.request(`/approvals/${encodeURIComponent(approvalId)}`, {
      method: "POST",
      body: JSON.stringify(args !== undefined ? { approved, args } : { approved })
    });
  }

  getSettings(): Promise<SafeSettingsPayload> {
    return this.request("/settings", { method: "GET" });
  }

  updateSettings(patch: UpdateSettingsPayload): Promise<SafeSettingsPayload> {
    return this.request("/settings", {
      method: "PUT",
      body: JSON.stringify(patch)
    });
  }

  probeProvider(input: {
    base_url?: string;
    model?: string;
    api_key?: string;
    active_probe?: boolean;
  }): Promise<ProbeProviderResponse> {
    return this.request("/settings/provider/probe", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  testProvider(input: {
    base_url?: string;
    model?: string;
    api_key?: string;
    prompt?: string;
  }): Promise<TestProviderResponse> {
    return this.request("/settings/provider/test", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  detectLocalProviders(): Promise<{ providers: DetectedProvider[] }> {
    return this.request("/settings/provider/detect", { method: "GET" });
  }

  connectLocalProvider(providerId: string): Promise<ConnectLocalProviderResponse> {
    return this.request("/settings/provider/connect", {
      method: "POST",
      body: JSON.stringify({ provider_id: providerId })
    });
  }

  getExternalAgents(): Promise<{
    mode: "auto" | "approve";
    clients: ExternalAgentRecord[];
  }> {
    return this.request("/external-agents", { method: "GET" });
  }

  resolveExternalAgent(
    clientId: string,
    approved: boolean
  ): Promise<ExternalAgentRecord> {
    return this.request(`/external-agents/${encodeURIComponent(clientId)}`, {
      method: "POST",
      body: JSON.stringify({ approved })
    });
  }

  revokeExternalAgent(clientId: string): Promise<{ deleted: boolean; id: string }> {
    return this.request(`/external-agents/${encodeURIComponent(clientId)}`, {
      method: "DELETE"
    });
  }

  listAuditLogs(filter?: {
    task_id?: string;
    tool_name?: string;
    decision?: string;
    limit?: number;
  }): Promise<{ logs: AuditLogRecord[] }> {
    const params = new URLSearchParams();
    if (filter?.task_id) params.set("task_id", filter.task_id);
    if (filter?.tool_name) params.set("tool_name", filter.tool_name);
    if (filter?.decision) params.set("decision", filter.decision);
    if (filter?.limit) params.set("limit", String(filter.limit));
    const qs = params.toString();
    return this.request(`/audit${qs ? `?${qs}` : ""}`, { method: "GET" });
  }

  getRemoteAccess(): Promise<RemoteAccessInfo> {
    return this.request("/remote-access", { method: "GET" });
  }

  connectTailscale(): Promise<RemoteAccessActionResult> {
    return this.request("/remote-access/tailscale/connect", { method: "POST" });
  }

  disconnectTailscale(): Promise<RemoteAccessActionResult> {
    return this.request("/remote-access/tailscale/disconnect", { method: "POST" });
  }

  setTailscaleServe(enabled: boolean): Promise<RemoteAccessActionResult> {
    return this.request("/remote-access/tailscale/serve", {
      method: "POST",
      body: JSON.stringify({ enabled })
    });
  }

  openRemoteAccessUrl(url: string): Promise<{ opened: boolean; url: string }> {
    return this.request("/remote-access/open-url", {
      method: "POST",
      body: JSON.stringify({ url })
    });
  }

  connectEvents(
    onEvent: (envelope: EventEnvelope) => void,
    onStateChange: (state: WsConnectionState) => void
  ): () => void {
    if (!this.token || typeof WebSocket === "undefined") {
      onStateChange("disconnected");
      return () => {};
    }

    let wsUrl: string;
    try {
      const parsed = new URL(this.serverUrl);
      parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
      parsed.pathname = "/api/v1/events";
      parsed.searchParams.set("token", this.token);
      wsUrl = parsed.toString();
    } catch {
      onStateChange("error");
      return () => {};
    }

    onStateChange("connecting");
    const ws = new WebSocket(wsUrl);
    let disposed = false;

    ws.onopen = () => {
      if (!disposed) onStateChange("connected");
    };
    ws.onclose = () => {
      if (!disposed) onStateChange("disconnected");
    };
    ws.onerror = () => {
      if (!disposed) onStateChange("error");
    };
    ws.onmessage = (event) => {
      if (disposed) return;
      try {
        const envelope = JSON.parse(String(event.data)) as EventEnvelope;
        if (envelope && typeof envelope.event === "string") {
          onEvent(envelope);
        }
      } catch {
        // Ignore malformed event frames.
      }
    };

    return () => {
      disposed = true;
      try {
        ws.close();
      } catch {
        // Ignore close errors during teardown.
      }
    };
  }
}

export function base64ToBlobUrl(base64: string, mimeType: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType });
  return URL.createObjectURL(blob);
}
