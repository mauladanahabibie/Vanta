import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import type { ApprovalMode, ErrorCode, ModelInfo } from "@danzz/contracts";
import {
  DesktopRuntimeError,
  type RuntimeMode,
  type RuntimeModeStatus
} from "@danzz/runtime-client";
import type { EphemeralScreenshotStore } from "@danzz/vision";
import {
  ALLOWED_SETTING_KEYS,
  LLMProviderError,
  OPENCODE_HOP_BASE_URL,
  OpenAICompatProvider,
  OpenCodeHopProvider,
  filterAllowedDisplays,
  filterVisibleWindows,
  filterWindowsByAllowedDisplays,
  getBlockedWindowRects,
  hashArgs,
  isDisplayAllowed,
  normalizeAllowedDisplays,
  normalizeBlockedApps,
  type AgentRunner,
  type AllowedSettingKey,
  type DesktopRuntimeClient,
  type EventBus,
  type McpScope,
  type PolicyEngine,
  type SecretStore,
  type SqliteStore,
  type ToolRegistry
} from "@danzz/agent";
import {
  extractWsToken,
  isAllowedOrigin,
  loadOrCreateAuthToken,
  timingSafeEqualStrings,
  verifyBearerToken
} from "./auth.js";
import {
  createLocalProviderDetector,
  type LocalProviderDetector
} from "./provider-detect.js";
import {
  createSystemRemoteAccessController,
  isAllowedRemoteAccessUrl,
  type RemoteAccessController
} from "./remote-access.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 17890;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_API_KEY_SECRET = "llm_api_key";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const API_PREFIX = "/api/v1";

const ALLOWED_SETTING_SET = new Set<string>(ALLOWED_SETTING_KEYS);
const VALID_MCP_SCOPES = new Set<McpScope>(["observe", "interact", "execute"]);
const VALID_APPROVAL_MODES = new Set<string>([
  "risk_based",
  "always",
  "always_ask",
  "never",
  "yolo"
]);
const VALID_EXTERNAL_AGENT_MODES = new Set<string>(["auto", "approve"]);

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

export interface ProbeProviderInput {
  baseUrl?: string;
  model?: string;
  activeProbe?: boolean;
}

export interface ProbeProviderResult {
  models: ModelInfo[];
  probed?: ModelInfo;
}

export interface AgentServerDeps {
  store: SqliteStore;
  secretStore: SecretStore;
  policy: PolicyEngine;
  runtime: DesktopRuntimeClient;
  runtimeModeController?: {
    getModeStatus(): RuntimeModeStatus;
    setMode(
      mode: RuntimeMode,
      options?: { width?: number; height?: number }
    ): Promise<RuntimeModeStatus>;
  };
  registry: ToolRegistry;
  runner: AgentRunner;
  screenshotStore: EphemeralScreenshotStore;
  eventBus: EventBus;
  probeProvider?: (input: ProbeProviderInput) => Promise<ProbeProviderResult>;
  testProvider?: (input: {
    baseUrl: string;
    model?: string;
    prompt: string;
  }) => Promise<{ model: string; reply: string; finish_reason: string }>;
  providerDetector?: LocalProviderDetector;
  remoteAccess?: RemoteAccessController;
  notifyApproval?: (toolName: string, approvalId: string) => void;
  apiKeySecretName?: string;
}

export interface AgentServerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  tokenPath?: string;
  maxBodyBytes?: number;
}

export interface AgentServerInstance {
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
  getAddress(): { host: string; port: number } | null;
  readonly authToken: string;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(
    status: number,
    code: string,
    message: string,
    retryable = false
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  retryable = false
): void {
  sendJson(res, status, {
    error: { code, message, retryable }
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpError(
        413,
        "INVALID_ARGUMENT",
        `Request body exceeds ${maxBytes} bytes`
      );
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new HttpError(
      400,
      "INVALID_ARGUMENT",
      `Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!isPlainObject(parsed)) {
    throw new HttpError(400, "INVALID_ARGUMENT", "Request body must be a JSON object");
  }
  return parsed;
}

function mapToolErrorToStatus(code: ErrorCode | undefined): number {
  switch (code) {
    case "INVALID_ARGUMENT":
    case "OUT_OF_BOUNDS":
      return 400;
    case "PERMISSION_DENIED":
    case "APPROVAL_REQUIRED":
    case "APPROVAL_DENIED":
      return 403;
    case "WINDOW_NOT_FOUND":
    case "ELEMENT_NOT_FOUND":
      return 404;
    case "TIMEOUT":
      return 504;
    case "RATE_LIMITED":
      return 429;
    case "RUNTIME_DISCONNECTED":
      return 503;
    case "CAPABILITY_UNAVAILABLE":
      return 501;
    default:
      return 500;
  }
}

function mapUnknownError(err: unknown): HttpError {
  if (err instanceof HttpError) {
    return err;
  }
  if (err instanceof DesktopRuntimeError) {
    return new HttpError(
      mapToolErrorToStatus(err.code),
      err.code,
      err.message,
      err.retryable
    );
  }
  if (err instanceof LLMProviderError) {
    const status =
      err.code === "INVALID_ARGUMENT"
        ? 400
        : err.code === "PERMISSION_DENIED"
          ? 502
          : 502;
    return new HttpError(status, err.code, err.message, err.retryable);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new HttpError(500, "INTERNAL_ERROR", message, false);
}

function parseOptionalInt(
  raw: string | null,
  fieldName: string,
  min: number,
  max: number
): number | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new HttpError(
      400,
      "INVALID_ARGUMENT",
      `Query parameter '${fieldName}' must be an integer between ${min} and ${max}`
    );
  }
  return num;
}

async function buildSafeSettingsPayload(
  store: SqliteStore,
  secretStore: SecretStore,
  secretKeyName: string
): Promise<Record<string, unknown>> {
  const settings = store.getAllSettings();
  const apiKey = await secretStore.getSecret(secretKeyName);
  return {
    ...settings,
    has_api_key: Boolean(apiKey && apiKey.trim().length > 0)
  };
}

function validateSettingEntry(key: AllowedSettingKey, value: unknown): void {
  if (key === "mcp_scopes") {
    if (
      !Array.isArray(value) ||
      !value.every(
        (item) => typeof item === "string" && VALID_MCP_SCOPES.has(item as McpScope)
      )
    ) {
      throw new HttpError(
        400,
        "INVALID_ARGUMENT",
        "mcp_scopes must be an array of observe, interact, execute"
      );
    }
    return;
  }
  if (key === "blocked_apps" || key === "allowed_displays") {
    if (
      !Array.isArray(value) ||
      !value.every((item) => typeof item === "string")
    ) {
      throw new HttpError(
        400,
        "INVALID_ARGUMENT",
        `${key} must be an array of strings`
      );
    }
    return;
  }
  if (key === "tool_policies") {
    if (!isPlainObject(value)) {
      throw new HttpError(400, "INVALID_ARGUMENT", "tool_policies must be a JSON object");
    }
    for (const [toolKey, policyVal] of Object.entries(value)) {
      if (
        typeof toolKey !== "string" ||
        (policyVal !== "allow" && policyVal !== "ask" && policyVal !== "deny")
      ) {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          `tool_policies['${toolKey}'] must be 'allow', 'ask', or 'deny'`
        );
      }
    }
    return;
  }
  if (key === "security_profile") {
    if (value !== "safe" && value !== "read_only" && value !== "full") {
      throw new HttpError(
        400,
        "INVALID_ARGUMENT",
        "security_profile must be 'safe', 'read_only', or 'full'"
      );
    }
    return;
  }
  if (typeof value !== "string") {
    throw new HttpError(
      400,
      "INVALID_ARGUMENT",
      `Setting '${key}' must be a string`
    );
  }
  if (key === "base_url" && value.trim().length > 0) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new HttpError(400, "INVALID_ARGUMENT", "base_url must be a valid URL");
    }
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "cli:"
    ) {
      throw new HttpError(
        400,
        "INVALID_ARGUMENT",
        "base_url must use http, https, or cli"
      );
    }
  }
  if (
    (key === "approval_mode" || key === "direct_actions_approval_mode") &&
    !VALID_APPROVAL_MODES.has(value)
  ) {
    throw new HttpError(
      400,
      "INVALID_ARGUMENT",
      `${key} must be risk_based, always, always_ask, never, or yolo`
    );
  }
  if (key === "external_agent_mode" && !VALID_EXTERNAL_AGENT_MODES.has(value)) {
    throw new HttpError(
      400,
      "INVALID_ARGUMENT",
      "external_agent_mode must be auto or approve"
    );
  }
}

function rejectUpgrade(
  socket: import("node:stream").Duplex,
  statusCode: number,
  reason: string
): void {
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
  );
  socket.destroy();
}

function sendDesktopNotification(title: string, body: string): void {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return;
  }
  try {
    const child = spawn(
      "notify-send",
      ["--app-name=Vanta", title, body],
      { detached: true, stdio: "ignore" }
    );
    child.on("error", () => {});
    child.unref();
  } catch {
    // Desktop notifications are best-effort.
  }
}

function sendDesktopApprovalNotification(
  toolName: string,
  approvalId: string
): void {
  sendDesktopNotification(
    "Vanta: Approval Required",
    `Tool '${toolName}' is waiting for approval (${approvalId}). Open Workbench to approve or deny.`
  );
}

function readHeaderString(
  req: IncomingMessage,
  name: string
): string | undefined {
  const val = req.headers[name];
  if (typeof val === "string" && val.trim().length > 0) {
    return val.trim();
  }
  if (Array.isArray(val) && val[0]?.trim()) {
    return val[0].trim();
  }
  return undefined;
}

function identifyExternalClient(req: IncomingMessage): {
  id: string;
  label: string;
  ip: string;
  userAgent: string;
} {
  const agentName = readHeaderString(req, "x-danzz-agent");
  const tsLogin = readHeaderString(req, "x-tailscale-user-login");
  const tsName = readHeaderString(req, "x-tailscale-user-name");
  const forwarded = readHeaderString(req, "x-forwarded-for")
    ?.split(",")[0]
    ?.trim();
  const ip = forwarded || req.socket.remoteAddress || "unknown";
  const userAgent = readHeaderString(req, "user-agent") || "unknown";
  const label = agentName || tsName || tsLogin || userAgent.slice(0, 48);
  const rawKey = `${agentName ?? ""}|${tsLogin ?? ""}|${ip}|${userAgent}`;
  const id = `ext_${createHash("sha256").update(rawKey).digest("hex").slice(0, 12)}`;
  return { id, label, ip, userAgent };
}

function isLocalDesktopReferer(req: IncomingMessage): boolean {
  const referer = readHeaderString(req, "referer");
  if (!referer) return false;
  return (
    referer.startsWith("http://tauri.localhost") ||
    referer.startsWith("https://tauri.localhost") ||
    referer.startsWith("tauri://localhost") ||
    referer.startsWith("http://127.0.0.1:") ||
    referer.startsWith("http://localhost:")
  );
}

export function createAgentServer(
  deps: AgentServerDeps,
  opts: AgentServerOptions = {}
): AgentServerInstance {
  const host = opts.host ?? DEFAULT_HOST;
  const port = opts.port ?? DEFAULT_PORT;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const apiKeySecretName = deps.apiKeySecretName ?? DEFAULT_API_KEY_SECRET;
  const authToken = opts.authToken ?? loadOrCreateAuthToken(opts.tokenPath);
  const remoteAccess =
    deps.remoteAccess ?? createSystemRemoteAccessController();
  const providerDetector =
    deps.providerDetector ?? createLocalProviderDetector();

  const wss = new WebSocketServer({ noServer: true });
  const wsClients = new Set<WebSocket>();
  const externalClients = new Map<string, ExternalAgentRecord>();
  const activeStreamClosers = new Set<() => void>();
  let unsubscribeEvents: (() => void) | null = null;
  let boundAddress: { host: string; port: number } | null = null;

  const httpServer = http.createServer((req, res) => {
    void handleHttpRequest(req, res).catch((err) => {
      const httpErr = mapUnknownError(err);
      if (!res.headersSent) {
        sendError(
          res,
          httpErr.status,
          httpErr.code,
          httpErr.message,
          httpErr.retryable
        );
      }
    });
  });

  httpServer.on("upgrade", (req, socket, head) => {
    if (!isAllowedOrigin(req.headers.origin)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    if (pathname !== `${API_PREFIX}/events`) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    const token = extractWsToken(req);
    if (!token || !timingSafeEqualStrings(token, authToken)) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wsClients.add(ws);
      ws.once("close", () => {
        wsClients.delete(ws);
      });
      ws.once("error", () => {
        wsClients.delete(ws);
      });
    });
  });

  async function handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    if (!isAllowedOrigin(req.headers.origin)) {
      sendError(res, 403, "PERMISSION_DENIED", "Origin is not allowed");
      return;
    }

    if (typeof req.headers.origin === "string") {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin.trim());
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, X-Danzz-Client, X-Danzz-Agent"
      );
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (method === "GET" && pathname === `${API_PREFIX}/health`) {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    const isStreamRoute = method === "GET" && pathname === `${API_PREFIX}/stream`;
    const isAuthenticated = isStreamRoute
      ? (() => {
          const streamToken = extractWsToken(req);
          return Boolean(streamToken && timingSafeEqualStrings(streamToken, authToken));
        })()
      : verifyBearerToken(req.headers.authorization, authToken);

    if (!isAuthenticated) {
      sendError(res, 401, "PERMISSION_DENIED", "Missing or invalid bearer token");
      return;
    }

    if (!pathname.startsWith(`${API_PREFIX}/`)) {
      sendError(res, 404, "NOT_FOUND", `Route '${method} ${pathname}' not found`);
      return;
    }

    const subPath = pathname.slice(API_PREFIX.length);
    const segments = subPath.split("/").filter(Boolean);

    const isDesktopUi =
      readHeaderString(req, "x-danzz-client") === "desktop-ui" ||
      (isStreamRoute && isLocalDesktopReferer(req));
    if (!isDesktopUi && segments[0] !== "external-agents") {
      const modeRaw = deps.store.getSetting<string>("external_agent_mode");
      const externalMode = modeRaw === "approve" ? "approve" : "auto";
      const ident = identifyExternalClient(req);
      const nowIso = new Date().toISOString();
      let record = externalClients.get(ident.id);
      if (!record) {
        record = {
          id: ident.id,
          label: ident.label,
          ip: ident.ip,
          user_agent: ident.userAgent,
          status: externalMode === "approve" ? "pending" : "approved",
          first_seen_at: nowIso,
          last_seen_at: nowIso,
          last_path: `${method} ${subPath}`
        };
        externalClients.set(ident.id, record);
        if (externalMode === "approve") {
          deps.eventBus.emit("external_agent.approval_required", { ...record });
          sendDesktopNotification(
            "Vanta: External Agent Request",
            `'${record.label}' (${record.ip}) wants to connect. Open Vanta to approve or deny.`
          );
        } else {
          deps.eventBus.emit("external_agent.connected", { ...record });
          sendDesktopNotification(
            "Vanta: External Agent Connected",
            `'${record.label}' (${record.ip}) connected to the gateway.`
          );
        }
      } else {
        record.last_seen_at = nowIso;
        record.last_path = `${method} ${subPath}`;
      }

      if (record.status === "pending") {
        sendJson(res, 403, {
          error: {
            code: "APPROVAL_REQUIRED",
            message: `External agent '${record.label}' is waiting for operator approval in Vanta.`,
            retryable: true
          },
          data: {
            client_id: record.id,
            status: record.status
          }
        });
        return;
      }
      if (record.status === "denied") {
        sendError(
          res,
          403,
          "PERMISSION_DENIED",
          `External agent '${record.label}' was denied access by the operator.`
        );
        return;
      }
    }

    if (isStreamRoute) {
      const allowedDisplays = normalizeAllowedDisplays(
        deps.store.getSetting("allowed_displays")
      );
      const rawDisplayId = url.searchParams.get("display_id")?.trim() || undefined;
      if (rawDisplayId && !isDisplayAllowed(rawDisplayId, allowedDisplays)) {
        sendError(
          res,
          403,
          "PERMISSION_DENIED",
          `Display '${rawDisplayId}' is excluded by operator Display Access policy`
        );
        return;
      }
      const effectiveDisplayId =
        rawDisplayId ?? (allowedDisplays.length > 0 ? allowedDisplays[0] : undefined);
      const fps = parseOptionalInt(url.searchParams.get("fps"), "fps", 1, 60) ?? 3;
      const maxWidth =
        parseOptionalInt(url.searchParams.get("max_width"), "max_width", 160, 3840) ??
        1280;
      const quality =
        parseOptionalInt(url.searchParams.get("quality"), "quality", 30, 100) ?? 70;

      let captureOpts: {
        display_id?: string;
        format: "jpeg";
        quality: number;
        max_width?: number;
        redact_rects?: import("@danzz/contracts").Rectangle[];
      } = {
        ...(effectiveDisplayId ? { display_id: effectiveDisplayId } : {}),
        format: "jpeg",
        quality,
        max_width: maxWidth
      };

      const resolveStreamRedactRects = async () => {
        const blocked = normalizeBlockedApps(deps.store.getSetting("blocked_apps"));
        if (blocked.length === 0) return undefined;
        const wins = await deps.runtime.getWindows().catch(() => []);
        const rects = getBlockedWindowRects(wins, blocked);
        return rects.length > 0 ? rects : undefined;
      };

      let redactSupported = true;
      const initialRedact = await resolveStreamRedactRects();
      if (initialRedact) {
        captureOpts.redact_rects = initialRedact;
      }

      // Capture the initial frame before sending 200 headers so errors return clean JSON HTTP status.
      let firstCapture;
      try {
        firstCapture = await deps.runtime.captureScreen(captureOpts);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("max_width") || msg.includes("redact_rects")) {
          if (msg.includes("redact_rects")) redactSupported = false;
          captureOpts = {
            ...(effectiveDisplayId ? { display_id: effectiveDisplayId } : {}),
            format: "jpeg",
            quality,
            ...(!msg.includes("max_width") ? { max_width: maxWidth } : {}),
            ...(redactSupported && initialRedact ? { redact_rects: initialRedact } : {})
          };
          firstCapture = await deps.runtime.captureScreen(captureOpts);
        } else {
          throw err;
        }
      }
      const firstBuf = Buffer.from(firstCapture.image_data, "base64");

      const boundary = "danzzframe";
      res.writeHead(200, {
        "Content-Type": `multipart/x-mixed-replace; boundary=${boundary}`,
        "Cache-Control": "no-store, no-cache, must-revalidate",
        Pragma: "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });

      let closed = false;
      let timer: NodeJS.Timeout | null = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        activeStreamClosers.delete(cleanup);
        if (!res.writableEnded) {
          res.end();
        }
      };

      activeStreamClosers.add(cleanup);
      req.once("close", cleanup);
      res.once("close", cleanup);
      res.once("error", cleanup);

      const writeFrame = (
        buf: Buffer,
        meta: { display_id?: string; width: number; height: number }
      ): boolean => {
        if (closed || res.writableEnded || res.destroyed) {
          return false;
        }
        const headers = [
          `--${boundary}`,
          "Content-Type: image/jpeg",
          `Content-Length: ${buf.length}`,
          ...(meta.display_id ? [`X-Danzz-Display: ${meta.display_id}`] : []),
          `X-Danzz-Width: ${meta.width}`,
          `X-Danzz-Height: ${meta.height}`,
          "",
          ""
        ].join("\r\n");
        res.write(headers);
        res.write(buf);
        res.write("\r\n");
        return true;
      };

      let lastBuf = firstBuf;
      let lastSentAt = Date.now();
      writeFrame(firstBuf, firstCapture);

      const intervalMs = Math.max(16, Math.round(1000 / fps));
      const keepaliveMs = 3000;

      const scheduleNext = (delayMs: number) => {
        if (closed) return;
        timer = setTimeout(() => {
          timer = null;
          void pumpFrame();
        }, delayMs);
      };

      let lastRedactCheckAt = Date.now();
      const pumpFrame = async () => {
        if (closed) return;
        const startedAt = Date.now();
        try {
          if (redactSupported && startedAt - lastRedactCheckAt >= 500) {
            lastRedactCheckAt = startedAt;
            const rects = await resolveStreamRedactRects();
            if (rects) {
              captureOpts.redact_rects = rects;
            } else {
              delete captureOpts.redact_rects;
            }
          }
          const nextCapture = await deps.runtime.captureScreen(captureOpts);
          if (closed) return;
          const nextBuf = Buffer.from(nextCapture.image_data, "base64");
          const now = Date.now();
          const changed = !nextBuf.equals(lastBuf);
          if (changed || now - lastSentAt >= keepaliveMs) {
            lastBuf = nextBuf;
            lastSentAt = now;
            if (!writeFrame(nextBuf, nextCapture)) {
              cleanup();
              return;
            }
          }
        } catch {
          cleanup();
          return;
        }
        const elapsed = Date.now() - startedAt;
        scheduleNext(Math.max(0, intervalMs - elapsed));
      };

      scheduleNext(intervalMs);
      return;
    }

    if (method === "GET" && subPath === "/external-agents") {
      const modeRaw = deps.store.getSetting<string>("external_agent_mode");
      sendJson(res, 200, {
        mode: modeRaw === "approve" ? "approve" : "auto",
        clients: [...externalClients.values()].sort((a, b) =>
          b.last_seen_at.localeCompare(a.last_seen_at)
        )
      });
      return;
    }

    if (
      method === "POST" &&
      segments.length === 2 &&
      segments[0] === "external-agents"
    ) {
      const clientId = decodeURIComponent(segments[1]!);
      const record = externalClients.get(clientId);
      if (!record) {
        sendError(res, 404, "NOT_FOUND", `External agent '${clientId}' not found`);
        return;
      }
      const body = await readJsonBody(req, maxBodyBytes);
      if (typeof body.approved !== "boolean") {
        throw new HttpError(400, "INVALID_ARGUMENT", "Field 'approved' must be a boolean");
      }
      record.status = body.approved ? "approved" : "denied";
      record.last_seen_at = new Date().toISOString();
      deps.eventBus.emit("external_agent.resolved", { ...record });
      sendJson(res, 200, record);
      return;
    }

    if (
      method === "DELETE" &&
      segments.length === 2 &&
      segments[0] === "external-agents"
    ) {
      const clientId = decodeURIComponent(segments[1]!);
      const existed = externalClients.delete(clientId);
      if (!existed) {
        sendError(res, 404, "NOT_FOUND", `External agent '${clientId}' not found`);
        return;
      }
      deps.eventBus.emit("external_agent.resolved", {
        id: clientId,
        status: "revoked"
      });
      sendJson(res, 200, { deleted: true, id: clientId });
      return;
    }

    if (method === "GET" && subPath === "/system/info") {
      sendJson(res, 200, await deps.runtime.initialize());
      return;
    }

    if (method === "GET" && subPath === "/health/rpc") {
      const startedAt = Date.now();
      const rpcTimeoutMs = 3_000;
      try {
        if (deps.runtime.ping) {
          const pingRes = await deps.runtime.ping(rpcTimeoutMs);
          sendJson(res, 200, {
            ok: true,
            status: "healthy",
            latency_ms: pingRes.latency_ms
          });
          return;
        }
        await Promise.race([
          deps.runtime.initialize(),
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new DesktopRuntimeError(
                    "TIMEOUT",
                    `RPC heartbeat timed out after ${rpcTimeoutMs}ms`,
                    true
                  )
                ),
              rpcTimeoutMs
            )
          )
        ]);
        sendJson(res, 200, {
          ok: true,
          status: "healthy",
          latency_ms: Math.max(0, Date.now() - startedAt)
        });
      } catch (err) {
        const isTimeout =
          err instanceof DesktopRuntimeError && err.code === "TIMEOUT";
        sendJson(res, 503, {
          ok: false,
          status: isTimeout ? "hung" : "disconnected",
          latency_ms: Math.max(0, Date.now() - startedAt),
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }

    if (method === "POST" && subPath === "/emergency-stop") {
      const activeTasks = deps.runner
        .listTasks(100)
        .filter(
          (t) =>
            t.status === "running" ||
            t.status === "queued" ||
            t.status === "waiting_approval"
        );
      const cancelledIds: string[] = [];
      for (const task of activeTasks) {
        try {
          await deps.runner.cancelTask(task.id, "Emergency stop triggered by operator");
          cancelledIds.push(task.id);
        } catch {
          // Best-effort cancellation across all active tasks.
        }
      }
      deps.eventBus.emit("task.cancelled", {
        emergency_stop: true,
        cancelled_task_ids: cancelledIds
      });
      sendJson(res, 200, {
        stopped: true,
        cancelled_count: cancelledIds.length,
        cancelled_task_ids: cancelledIds
      });
      return;
    }

    if (method === "GET" && subPath === "/system/capabilities") {
      sendJson(res, 200, await deps.runtime.getCapabilities());
      return;
    }

    if (method === "GET" && subPath === "/runtime/mode") {
      if (!deps.runtimeModeController) {
        sendJson(res, 200, {
          mode: "host",
          supported: false,
          virtual: {
            running: false,
            display: null,
            wayland_display: null,
            width: 1920,
            height: 1080,
            pid: null
          }
        });
        return;
      }
      sendJson(res, 200, {
        ...deps.runtimeModeController.getModeStatus(),
        supported: true
      });
      return;
    }

    if (method === "POST" && subPath === "/runtime/mode") {
      if (!deps.runtimeModeController) {
        sendError(
          res,
          501,
          "CAPABILITY_UNAVAILABLE",
          "Virtual Desktop switching is not available on this server"
        );
        return;
      }
      const body = await readJsonBody(req, maxBodyBytes);
      if (body.mode !== "host" && body.mode !== "virtual") {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          "Field 'mode' must be 'host' or 'virtual'"
        );
      }
      const width = typeof body.width === "number" ? body.width : undefined;
      const height = typeof body.height === "number" ? body.height : undefined;
      const nextStatus = await deps.runtimeModeController.setMode(body.mode, {
        width,
        height
      });
      deps.eventBus.emit("desktop.window_changed", {
        runtime_mode: nextStatus.mode,
        virtual_display: nextStatus.virtual.display
      });
      sendJson(res, 200, {
        ...nextStatus,
        supported: true
      });
      return;
    }

    if (method === "GET" && subPath === "/displays") {
      const includeAll = isDesktopUi && url.searchParams.get("all") === "1";
      const displays = await deps.runtime.getDisplays();
      const allowedDisplays = includeAll
        ? []
        : normalizeAllowedDisplays(deps.store.getSetting("allowed_displays"));
      sendJson(res, 200, {
        displays: filterAllowedDisplays(displays, allowedDisplays)
      });
      return;
    }

    if (method === "POST" && subPath === "/system/reset-portal-token") {
      const dataHome =
        process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share");
      const tokenFile = path.join(dataHome, "danzz-computer", "portal_token");
      let removed = false;
      if (fs.existsSync(tokenFile)) {
        fs.unlinkSync(tokenFile);
        removed = true;
      }
      sendJson(res, 200, {
        reset: true,
        removed,
        message: removed
          ? "Saved GNOME ScreenCast/RemoteDesktop restore token cleared. Quit and reopen Vanta to re-select monitors in the GNOME share prompt."
          : "No saved GNOME portal token was found."
      });
      return;
    }

    if (method === "GET" && subPath === "/windows") {
      const blockedApps = normalizeBlockedApps(deps.store.getSetting("blocked_apps"));
      const allowedDisplays = normalizeAllowedDisplays(
        deps.store.getSetting("allowed_displays")
      );
      const windows = await deps.runtime.getWindows();
      sendJson(res, 200, {
        windows: filterWindowsByAllowedDisplays(
          filterVisibleWindows(windows, blockedApps),
          allowedDisplays
        )
      });
      return;
    }

    if (method === "POST" && subPath === "/mcp") {
      const rpc = await readJsonBody(req, maxBodyBytes);
      const id = rpc.id ?? null;
      const rpcMethod = typeof rpc.method === "string" ? rpc.method : "";
      const params = isPlainObject(rpc.params) ? rpc.params : {};

      if (rpcMethod === "notifications/initialized") {
        res.statusCode = 202;
        res.end();
        return;
      }

      if (rpcMethod === "initialize") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "vanta", version: "0.1.0" }
          }
        });
        return;
      }

      if (rpcMethod === "ping") {
        sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
        return;
      }

      if (rpcMethod === "tools/list") {
        const securityProfile = deps.store.getSetting<string>("security_profile") ?? "safe";
        const toolPolicies =
          deps.store.getSetting<Record<string, string>>("tool_policies") ?? {};
        const coreTools = deps.registry
          .listTools()
          .filter((entry) => {
            const override = toolPolicies[entry.name];
            if (override === "deny") return false;
            if (securityProfile === "read_only" && entry.riskTier !== "observe" && override !== "allow") {
              return false;
            }
            return true;
          })
          .map((entry) => {
            const { $schema: _s, title: _t, ...rest } = entry.schema;
            return {
              name: entry.name,
              description: `${entry.name} (risk tier: ${entry.riskTier})`,
              inputSchema: { ...rest, type: "object" }
            };
          });
        const extraTools = [
          {
            name: "runtime.get_mode",
            description: "Get active Vanta runtime mode ('host' or 'virtual') (risk tier: observe)",
            inputSchema: { type: "object", properties: {}, additionalProperties: false }
          },
          ...(securityProfile !== "read_only"
            ? [
                {
                  name: "runtime.set_mode",
                  description:
                    "Switch Vanta between 'host' and isolated 'virtual' desktop mode (risk tier: interact)",
                  inputSchema: {
                    type: "object",
                    required: ["mode"],
                    properties: {
                      mode: { type: "string", enum: ["host", "virtual"] },
                      width: { type: "integer", minimum: 640, maximum: 3840 },
                      height: { type: "integer", minimum: 480, maximum: 2160 }
                    },
                    additionalProperties: false
                  }
                }
              ]
            : [])
        ];
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: { tools: [...coreTools, ...extraTools] }
        });
        return;
      }

      if (rpcMethod === "tools/call") {
        const toolName = typeof params.name === "string" ? params.name : "";
        const toolArgs = isPlainObject(params.arguments) ? params.arguments : {};
        const meta = isPlainObject(params._meta) ? params._meta : {};
        const approvalId = typeof meta.approval_id === "string" ? meta.approval_id : undefined;

        if (toolName === "runtime.get_mode") {
          const data = deps.runtimeModeController
            ? { ...deps.runtimeModeController.getModeStatus(), supported: true }
            : { mode: "host", supported: false };
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ success: true, data }) }]
            }
          });
          return;
        }

        if (toolName === "runtime.set_mode") {
          if (!deps.runtimeModeController) {
            sendJson(res, 200, {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      success: false,
                      error: {
                        code: "CAPABILITY_UNAVAILABLE",
                        message: "Virtual Desktop switching is not available on this server"
                      }
                    })
                  }
                ]
              }
            });
            return;
          }
          const targetMode = toolArgs.mode;
          if (targetMode !== "host" && targetMode !== "virtual") {
            sendJson(res, 200, {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      success: false,
                      error: { code: "INVALID_ARGUMENT", message: "mode must be 'host' or 'virtual'" }
                    })
                  }
                ]
              }
            });
            return;
          }
          const next = await deps.runtimeModeController.setMode(targetMode, {
            width: typeof toolArgs.width === "number" ? toolArgs.width : undefined,
            height: typeof toolArgs.height === "number" ? toolArgs.height : undefined
          });
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: JSON.stringify({ success: true, data: { ...next, supported: true } }) }
              ]
            }
          });
          return;
        }

        const savedDirectMode =
          (deps.store.getSetting<string>("direct_actions_approval_mode") ??
            "risk_based") as ApprovalMode;
        const result = await deps.registry.execute(toolName, toolArgs, {
          caller: "internal",
          approvalId,
          approvalMode: savedDirectMode
        });

        if (
          !result.success &&
          result.error?.code === "APPROVAL_REQUIRED" &&
          isPlainObject(result.data) &&
          typeof result.data.approval_id === "string"
        ) {
          deps.eventBus.emit("approval.required", {
            approval_id: result.data.approval_id,
            tool: toolName,
            arguments: toolArgs,
            args_hash: typeof result.data.args_hash === "string" ? result.data.args_hash : "",
            expires_at: typeof result.data.expires_at === "string" ? result.data.expires_at : "",
            reason: result.error.message
          });
        }

        if (result.success) {
          deps.eventBus.emit("agent.tool_call", {
            tool: toolName,
            arguments: toolArgs,
            caller: "mcp-http"
          });
        }

        if (!result.success) {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: JSON.stringify(result) }]
            }
          });
          return;
        }

        if (
          toolName === "computer.screenshot" &&
          isPlainObject(result.data) &&
          typeof result.data.image_data === "string" &&
          typeof result.data.mime_type === "string"
        ) {
          const { image_data: imageData, mime_type: mimeType, ...metaData } = result.data;
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: JSON.stringify({ ...result, data: metaData }) },
                { type: "image", data: imageData, mimeType }
              ]
            }
          });
          return;
        }

        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }]
          }
        });
        return;
      }

      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${rpcMethod}` }
      });
      return;
    }

    if (method === "GET" && subPath === "/tools") {
      sendJson(res, 200, { tools: deps.registry.listTools() });
      return;
    }

    if (method === "POST" && subPath === "/screenshots") {
      const body = await readJsonBody(req, maxBodyBytes);
      const result = await deps.registry.execute("computer.screenshot", body, {
        caller: "internal"
      });
      if (!result.success) {
        sendJson(res, mapToolErrorToStatus(result.error?.code), result);
        return;
      }
      sendJson(res, 201, {
        ...(result.data as Record<string, unknown>),
        metadata: result.metadata
      });
      return;
    }

    if (
      method === "GET" &&
      segments.length === 2 &&
      segments[0] === "screenshots"
    ) {
      const screenshotId = decodeURIComponent(segments[1]!);
      const found = deps.screenshotStore.get(screenshotId);
      if (!found.ok) {
        sendError(res, 404, "NOT_FOUND", found.error.message);
        return;
      }
      sendJson(res, 200, {
        ...found.entry.capture,
        image_hash: found.entry.imageHash,
        created_at: found.entry.createdAt,
        expires_at: found.entry.expiresAt
      });
      return;
    }

    if (method === "POST" && subPath === "/actions") {
      const body = await readJsonBody(req, maxBodyBytes);
      const tool = body.tool;
      if (typeof tool !== "string" || tool.trim().length === 0) {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          "Field 'tool' must be a non-empty string"
        );
      }
      const rawArgs = body.arguments ?? {};
      if (!isPlainObject(rawArgs)) {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          "Field 'arguments' must be a JSON object"
        );
      }
      if (body.approval_id !== undefined && typeof body.approval_id !== "string") {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          "Field 'approval_id' must be a string"
        );
      }
      const savedDirectMode =
        deps.store.getSetting<string>("direct_actions_approval_mode") ?? "risk_based";
      const requestedMode =
        typeof body.approval_mode === "string"
          ? (body.approval_mode as ApprovalMode)
          : undefined;
      // External callers cannot self-escalate to YOLO unless the operator saved direct_actions_approval_mode=yolo.
      const isEscalation =
        !isDesktopUi &&
        (requestedMode === "yolo" || requestedMode === "never") &&
        savedDirectMode !== "yolo" &&
        savedDirectMode !== "never";
      const approvalMode = isEscalation
        ? (savedDirectMode as ApprovalMode)
        : (requestedMode ?? (savedDirectMode as ApprovalMode));
      const result = await deps.registry.execute(tool, rawArgs, {
        caller: "internal",
        approvalId: body.approval_id as string | undefined,
        approvalMode
      });
      if (
        !result.success &&
        result.error?.code === "APPROVAL_REQUIRED" &&
        isPlainObject(result.data) &&
        typeof result.data.approval_id === "string"
      ) {
        const approvalId = result.data.approval_id;
        const storedApproval = deps.store.getApproval(approvalId);
        let storedArgs: Record<string, unknown> = {};
        if (storedApproval) {
          try {
            const parsed: unknown = JSON.parse(storedApproval.args_json);
            if (isPlainObject(parsed)) {
              storedArgs = parsed;
            }
          } catch {
            // Keep empty fallback if stored args_json is malformed.
          }
        }
        // Notify connected UI clients immediately when direct /actions needs approval (eventBus handles desktop notify).
        deps.eventBus.emit("approval.required", {
          approval_id: approvalId,
          tool,
          arguments: storedArgs,
          args_hash:
            typeof result.data.args_hash === "string" ? result.data.args_hash : "",
          expires_at:
            typeof result.data.expires_at === "string" ? result.data.expires_at : "",
          reason: result.error.message
        });
      }
      if (result.success) {
        deps.eventBus.emit("agent.tool_call", {
          tool,
          arguments: rawArgs,
          caller: isDesktopUi ? "desktop-ui" : "external"
        });
      }
      sendJson(
        res,
        result.success ? 200 : mapToolErrorToStatus(result.error?.code),
        result
      );
      return;
    }

    if (method === "GET" && segments.length === 2 && segments[0] === "actions") {
      const actionId = decodeURIComponent(segments[1]!);
      const record = deps.store.getToolCall(actionId);
      if (!record) {
        sendError(res, 404, "NOT_FOUND", `Action '${actionId}' not found`);
        return;
      }
      sendJson(res, 200, record);
      return;
    }

    if (method === "POST" && subPath === "/tasks") {
      const body = await readJsonBody(req, maxBodyBytes);
      if (typeof body.prompt !== "string" || body.prompt.trim().length === 0) {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          "Field 'prompt' must be a non-empty string"
        );
      }
      if (
        body.approval_mode !== undefined &&
        (typeof body.approval_mode !== "string" ||
          !VALID_APPROVAL_MODES.has(body.approval_mode))
      ) {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          "Field 'approval_mode' must be risk_based, always, always_ask, or never"
        );
      }
      const profileHint =
        typeof body.profile === "string" && body.profile.trim().length > 0
          ? `\nPreferred profile: ${body.profile.trim()}`
          : "";
      const task = await deps.runner.createTask({
        prompt: `${body.prompt}${profileHint}`,
        mode: typeof body.mode === "string" ? body.mode : undefined,
        max_steps:
          typeof body.max_steps === "number" ? body.max_steps : undefined,
        approval_mode: body.approval_mode as ApprovalMode | "always_ask" | undefined,
        max_retries:
          typeof body.max_retries === "number" ? body.max_retries : undefined,
        model: typeof body.model === "string" ? body.model : undefined
      });
      sendJson(res, 201, { task_id: task.id, ...task });
      return;
    }

    if (method === "GET" && subPath === "/tasks") {
      const limit = parseOptionalInt(
        url.searchParams.get("limit"),
        "limit",
        1,
        500
      );
      sendJson(res, 200, { tasks: deps.runner.listTasks(limit) });
      return;
    }

    if (method === "GET" && segments.length === 2 && segments[0] === "tasks") {
      const taskId = decodeURIComponent(segments[1]!);
      const task = deps.runner.getTask(taskId);
      if (!task) {
        sendError(res, 404, "NOT_FOUND", `Task '${taskId}' not found`);
        return;
      }
      sendJson(res, 200, { task_id: task.id, ...task });
      return;
    }

    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[0] === "tasks" &&
      segments[2] === "cancel"
    ) {
      const taskId = decodeURIComponent(segments[1]!);
      const existing = deps.runner.getTask(taskId);
      if (!existing) {
        sendError(res, 404, "NOT_FOUND", `Task '${taskId}' not found`);
        return;
      }
      const body = await readJsonBody(req, maxBodyBytes);
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      const cancelled = await deps.runner.cancelTask(taskId, reason);
      sendJson(res, 200, { task_id: cancelled.id, ...cancelled });
      return;
    }

    if (method === "GET" && subPath === "/approvals") {
      const taskId = url.searchParams.get("task_id") ?? undefined;
      sendJson(res, 200, {
        approvals: deps.runner.listPendingApprovals(taskId)
      });
      return;
    }

    if (
      method === "GET" &&
      segments.length === 2 &&
      segments[0] === "approvals"
    ) {
      const approvalId = decodeURIComponent(segments[1]!);
      const existing = deps.store.getApproval(approvalId);
      if (!existing) {
        sendError(res, 404, "NOT_FOUND", `Approval '${approvalId}' not found`);
        return;
      }
      sendJson(res, 200, existing);
      return;
    }

    if (
      method === "POST" &&
      segments.length === 2 &&
      segments[0] === "approvals"
    ) {
      const approvalId = decodeURIComponent(segments[1]!);
      const existing = deps.store.getApproval(approvalId);
      if (!existing) {
        sendError(res, 404, "NOT_FOUND", `Approval '${approvalId}' not found`);
        return;
      }
      const body = await readJsonBody(req, maxBodyBytes);
      if (typeof body.approved !== "boolean") {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          "Field 'approved' must be a boolean"
        );
      }
      if (body.args !== undefined) {
        if (!isPlainObject(body.args)) {
          throw new HttpError(
            400,
            "INVALID_ARGUMENT",
            "Field 'args' must be a JSON object"
          );
        }
        // Verify argument hash before calling runner.resolveApproval so bound grants cannot drift.
        if (hashArgs(existing.tool_name, body.args) !== existing.args_hash) {
          throw new HttpError(
            400,
            "INVALID_ARGUMENT",
            `Approval '${approvalId}' arguments do not match pending request`
          );
        }
      }
      try {
        const resolved = await deps.runner.resolveApproval(
          approvalId,
          body.approved
        );
        sendJson(res, 200, resolved);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes("expired") ? "APPROVAL_DENIED" : "INVALID_ARGUMENT";
        throw new HttpError(409, code, msg);
      }
      return;
    }

    if (method === "GET" && subPath === "/settings") {
      sendJson(
        res,
        200,
        await buildSafeSettingsPayload(deps.store, deps.secretStore, apiKeySecretName)
      );
      return;
    }

    if (method === "PUT" && subPath === "/settings") {
      const body = await readJsonBody(req, maxBodyBytes);
      for (const key of Object.keys(body)) {
        if (key !== "api_key" && !ALLOWED_SETTING_SET.has(key)) {
          throw new HttpError(
            400,
            "INVALID_ARGUMENT",
            `Unknown or disallowed setting key '${key}'`
          );
        }
      }

      for (const key of ALLOWED_SETTING_KEYS) {
        if (key in body && body[key] !== undefined) {
          validateSettingEntry(key, body[key]);
        }
      }

      if ("api_key" in body && body.api_key !== undefined) {
        if (body.api_key === null || body.api_key === "") {
          await deps.secretStore.deleteSecret(apiKeySecretName).catch(() => {});
        } else if (typeof body.api_key === "string") {
          await deps.secretStore.setSecret(apiKeySecretName, body.api_key.trim());
        } else {
          throw new HttpError(
            400,
            "INVALID_ARGUMENT",
            "Field 'api_key' must be a string or null"
          );
        }
      }

      for (const key of ALLOWED_SETTING_KEYS) {
        if (key in body && body[key] !== undefined) {
          deps.store.setSetting(key, body[key]);
        }
      }

      sendJson(
        res,
        200,
        await buildSafeSettingsPayload(deps.store, deps.secretStore, apiKeySecretName)
      );
      return;
    }

    if (method === "POST" && subPath === "/settings/provider/probe") {
      const body = await readJsonBody(req, maxBodyBytes);
      const storedBaseUrl = deps.store.getSetting<string>("base_url")?.trim();
      const baseUrl =
        typeof body.base_url === "string" && body.base_url.trim().length > 0
          ? body.base_url.trim()
          : storedBaseUrl || DEFAULT_BASE_URL;
      const storedModel = deps.store.getSetting<string>("model")?.trim();
      const model =
        typeof body.model === "string" && body.model.trim().length > 0
          ? body.model.trim()
          : storedModel || undefined;
      const activeProbe = body.active_probe === true;
      const ephemeralApiKey =
        typeof body.api_key === "string" && body.api_key.trim().length > 0
          ? body.api_key.trim()
          : null;

      let result: ProbeProviderResult;
      if (deps.probeProvider) {
        result = await deps.probeProvider({ baseUrl, model, activeProbe });
      } else if (baseUrl.startsWith(OPENCODE_HOP_BASE_URL)) {
        const hop = new OpenCodeHopProvider({ model });
        const models = await hop.getModels();
        const probed = model ? await hop.probeCapabilities(model) : undefined;
        result = { models, ...(probed ? { probed } : {}) };
      } else {
        // Allow testing an unsaved API key in Settings without writing it to disk or keyring.
        const probeSecretStore: SecretStore = ephemeralApiKey
          ? {
              getSecret: async () => ephemeralApiKey,
              setSecret: async () => {},
              deleteSecret: async () => {}
            }
          : deps.secretStore;
        const provider = new OpenAICompatProvider({
          baseUrl,
          model,
          secretStore: probeSecretStore,
          secretKeyName: apiKeySecretName
        });
        const models = await provider.getModels();
        const probed = model
          ? await provider.probeCapabilities(model, { activeProbe })
          : undefined;
        result = { models, ...(probed ? { probed } : {}) };
      }

      sendJson(res, 200, {
        base_url: baseUrl,
        reachable: true,
        models: result.models,
        ...(result.probed ? { probed: result.probed } : {})
      });
      return;
    }

    if (method === "POST" && subPath === "/settings/provider/test") {
      const body = await readJsonBody(req, maxBodyBytes);
      const storedBaseUrl = deps.store.getSetting<string>("base_url")?.trim();
      const baseUrl =
        typeof body.base_url === "string" && body.base_url.trim().length > 0
          ? body.base_url.trim()
          : storedBaseUrl || DEFAULT_BASE_URL;
      const storedModel = deps.store.getSetting<string>("model")?.trim();
      const model =
        typeof body.model === "string" && body.model.trim().length > 0
          ? body.model.trim()
          : storedModel || undefined;
      const prompt =
        typeof body.prompt === "string" && body.prompt.trim().length > 0
          ? body.prompt.trim()
          : "Reply with OK only.";
      const ephemeralApiKey =
        typeof body.api_key === "string" && body.api_key.trim().length > 0
          ? body.api_key.trim()
          : null;

      const startedAt = Date.now();
      let reply = "";
      let resolvedModel = model ?? "";
      let finishReason = "stop";

      if (deps.testProvider) {
        const resTest = await deps.testProvider({ baseUrl, model, prompt });
        reply = resTest.reply;
        resolvedModel = resTest.model;
        finishReason = resTest.finish_reason;
      } else if (baseUrl.startsWith(OPENCODE_HOP_BASE_URL)) {
        const hop = new OpenCodeHopProvider({ model, timeoutMs: 30_000 });
        const chatRes = await hop.chat({
          model: model ?? "tokenharbor/deepseek-v4-flash:free",
          messages: [{ role: "user", content: prompt }],
          max_tokens: 64
        });
        reply = chatRes.content ?? "";
        resolvedModel = chatRes.model;
        finishReason = chatRes.finish_reason;
      } else {
        if (!model) {
          throw new HttpError(
            400,
            "INVALID_ARGUMENT",
            "Field 'model' is required to run a test prompt"
          );
        }
        const testSecretStore: SecretStore = ephemeralApiKey
          ? {
              getSecret: async () => ephemeralApiKey,
              setSecret: async () => {},
              deleteSecret: async () => {}
            }
          : deps.secretStore;
        const provider = new OpenAICompatProvider({
          baseUrl,
          model,
          secretStore: testSecretStore,
          secretKeyName: apiKeySecretName,
          timeoutMs: 30_000
        });
        const chatRes = await provider.chat({
          model,
          messages: [{ role: "user", content: prompt }],
          max_tokens: 64
        });
        reply = chatRes.content ?? "";
        resolvedModel = chatRes.model;
        finishReason = chatRes.finish_reason;
      }

      sendJson(res, 200, {
        ok: true,
        model: resolvedModel,
        reply,
        duration_ms: Date.now() - startedAt,
        finish_reason: finishReason
      });
      return;
    }

    if (method === "GET" && subPath === "/settings/provider/detect") {
      const providers = await providerDetector.detect();
      sendJson(res, 200, { providers });
      return;
    }

    if (method === "POST" && subPath === "/settings/provider/connect") {
      const body = await readJsonBody(req, maxBodyBytes);
      const providerId =
        typeof body.provider_id === "string" ? body.provider_id.trim() : "";
      if (!providerId) {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          "Field 'provider_id' must be a non-empty string"
        );
      }

      const resolved = await providerDetector.resolve(providerId);
      if (!resolved) {
        sendError(
          res,
          404,
          "NOT_FOUND",
          `Local provider '${providerId}' was not found`
        );
        return;
      }

      deps.store.setSetting("base_url", resolved.provider.base_url);
      if (resolved.provider.default_model) {
        deps.store.setSetting("model", resolved.provider.default_model);
      }
      if (resolved.api_key && resolved.api_key.trim().length > 0) {
        await deps.secretStore.setSecret(apiKeySecretName, resolved.api_key.trim());
      }

      let models: ModelInfo[] = [];
      let reachable = resolved.provider.reachable;
      let probeError: string | undefined;
      try {
        if (deps.probeProvider) {
          const probed = await deps.probeProvider({
            baseUrl: resolved.provider.base_url,
            model: resolved.provider.default_model ?? undefined,
            activeProbe: false
          });
          models = probed.models;
          reachable = true;
        } else if (resolved.provider.base_url.startsWith(OPENCODE_HOP_BASE_URL)) {
          const hop = new OpenCodeHopProvider({
            model: resolved.provider.default_model ?? undefined
          });
          models = await hop.getModels();
          reachable = models.length > 0;
        } else {
          const client = new OpenAICompatProvider({
            baseUrl: resolved.provider.base_url,
            model: resolved.provider.default_model ?? undefined,
            secretStore: deps.secretStore,
            secretKeyName: apiKeySecretName
          });
          models = await client.getModels();
          reachable = true;
        }
        if (!resolved.provider.default_model && models[0]?.id) {
          deps.store.setSetting("model", models[0].id);
        }
      } catch (err) {
        probeError = err instanceof Error ? err.message : String(err);
      }

      sendJson(res, 200, {
        provider: resolved.provider,
        settings: await buildSafeSettingsPayload(
          deps.store,
          deps.secretStore,
          apiKeySecretName
        ),
        probe: {
          base_url: resolved.provider.base_url,
          reachable,
          models,
          ...(probeError ? { error: probeError } : {})
        }
      });
      return;
    }

    if (method === "GET" && subPath === "/audit") {
      const taskId = url.searchParams.get("task_id") ?? undefined;
      const toolName = url.searchParams.get("tool_name") ?? undefined;
      const decision = url.searchParams.get("decision") ?? undefined;
      const limit = parseOptionalInt(
        url.searchParams.get("limit"),
        "limit",
        1,
        1000
      );
      const logs = deps.store.listAuditLogs({
        task_id: taskId || undefined,
        tool_name: toolName || undefined,
        decision: decision || undefined,
        limit
      });
      sendJson(res, 200, { logs });
      return;
    }

    const effectivePort = boundAddress?.port ?? port;

    if (method === "GET" && subPath === "/remote-access") {
      const info = await remoteAccess.getStatus(effectivePort);
      const apiKey = await deps.secretStore.getSecret(apiKeySecretName);
      const storedBaseUrl = deps.store.getSetting<string>("base_url")?.trim() ?? "";
      sendJson(res, 200, {
        ...info,
        llm_configured:
          Boolean(apiKey && apiKey.trim().length > 0) ||
          storedBaseUrl.startsWith("cli://")
      });
      return;
    }

    if (method === "POST" && subPath === "/remote-access/tailscale/connect") {
      const result = await remoteAccess.connectTailscale(effectivePort);
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && subPath === "/remote-access/tailscale/disconnect") {
      const result = await remoteAccess.disconnectTailscale(effectivePort);
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && subPath === "/remote-access/tailscale/serve") {
      const body = await readJsonBody(req, maxBodyBytes);
      if (typeof body.enabled !== "boolean") {
        throw new HttpError(400, "INVALID_ARGUMENT", "Field 'enabled' must be a boolean");
      }
      const result = await remoteAccess.setTailscaleServe(effectivePort, body.enabled);
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && subPath === "/remote-access/open-url") {
      const body = await readJsonBody(req, maxBodyBytes);
      if (typeof body.url !== "string" || !isAllowedRemoteAccessUrl(body.url)) {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          "Field 'url' must be an https://tailscale.com or https://login.tailscale.com URL"
        );
      }
      await remoteAccess.openExternalUrl(body.url);
      sendJson(res, 200, { opened: true, url: body.url.trim() });
      return;
    }

    sendError(res, 404, "NOT_FOUND", `Route '${method} ${pathname}' not found`);
  }

  return {
    authToken,
    getAddress: () => (boundAddress ? { ...boundAddress } : null),
    async start() {
      if (boundAddress) {
        return { ...boundAddress };
      }

      const notifiedApprovals = new Set<string>();
      unsubscribeEvents = deps.eventBus.onAny((envelope) => {
        if (envelope.event === "approval.required") {
          const approvalId =
            typeof envelope.data.approval_id === "string"
              ? envelope.data.approval_id
              : "";
          const toolName =
            typeof envelope.data.tool === "string"
              ? envelope.data.tool
              : typeof envelope.data.tool_name === "string"
                ? envelope.data.tool_name
                : "tool";
          if (approvalId && !notifiedApprovals.has(approvalId)) {
            notifiedApprovals.add(approvalId);
            if (notifiedApprovals.size > 200) {
              const first = notifiedApprovals.values().next().value;
              if (first) notifiedApprovals.delete(first);
            }
            const notifier = deps.notifyApproval ?? sendDesktopApprovalNotification;
            notifier(toolName, approvalId);
          }
        }
        const payload = JSON.stringify(envelope);
        for (const ws of wsClients) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(payload);
          }
        }
      });

      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          httpServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          resolve();
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);
        httpServer.listen(port, host);
      });

      const addr = httpServer.address() as AddressInfo;
      boundAddress = { host: addr.address, port: addr.port };
      return { ...boundAddress };
    },
    async stop() {
      if (unsubscribeEvents) {
        unsubscribeEvents();
        unsubscribeEvents = null;
      }
      for (const ws of [...wsClients]) {
        ws.close();
      }
      wsClients.clear();
      for (const closeStream of [...activeStreamClosers]) {
        closeStream();
      }
      activeStreamClosers.clear();

      if (!httpServer.listening) {
        boundAddress = null;
        return;
      }

      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
      boundAddress = null;
    }
  };
}
