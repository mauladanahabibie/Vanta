import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AccessibilityNode,
  AccessibilityOptions,
  ActionResult,
  CapabilityMatrix,
  CaptureOptions,
  ClickOptions,
  DesktopRuntime,
  DisplayInfo,
  DragOptions,
  LaunchAppOptions,
  MoveMouseOptions,
  PressKeyOptions,
  RuntimeInfo,
  ScreenCapture,
  ScrollOptions,
  ToolError,
  TypeTextOptions,
  WindowInfo
} from "@danzz/contracts";
import { DesktopRuntimeError } from "./errors.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const AUTO_SPAWN_RETRY_INTERVAL_MS = 25;

export interface RpcRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
  timeout_ms?: number;
  correlation_id?: string;
}

export interface RpcResponse<T = unknown> {
  id: string;
  success: boolean;
  data?: T;
  error?: ToolError;
}

export interface FocusWindowOptions {
  window_id: string;
}

export interface ClickElementOptions {
  element_id: string;
  action: "invoke" | "select" | "toggle";
}

export interface UdsDesktopRuntimeOptions {
  socketPath?: string;
  timeoutMs?: number;
  correlationId?: string;
  autoSpawn?: () => Promise<void> | void;
}

interface RawDisplayGeometry {
  id: string;
  name: string;
  origin_x: number;
  origin_y: number;
  width: number;
  height: number;
  scale_factor: number;
  rotation?: number;
  is_primary: boolean;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function resolveDefaultSocketPath(): string | null {
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
  if (!runtimeDir) {
    return null;
  }
  return path.join(runtimeDir, "danzz-computer", "runtime.sock");
}

function normalizeDisplay(raw: DisplayInfo | RawDisplayGeometry): DisplayInfo {
  if ("bounds" in raw && raw.bounds) {
    return raw;
  }
  const geom = raw as RawDisplayGeometry;
  return {
    id: geom.id,
    name: geom.name,
    bounds: {
      x: geom.origin_x,
      y: geom.origin_y,
      width: geom.width,
      height: geom.height
    },
    scale_factor: geom.scale_factor,
    primary: geom.is_primary,
    ...(geom.rotation !== undefined ? { rotation: geom.rotation } : {})
  };
}

function stripUndefined(params: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class UdsDesktopRuntime implements DesktopRuntime {
  private readonly configuredSocketPath?: string;
  private readonly timeoutMs: number;
  private readonly correlationId?: string;
  private readonly autoSpawn?: () => Promise<void> | void;

  private socket: net.Socket | null = null;
  private connecting: Promise<net.Socket> | null = null;
  private lineBuffer = "";
  private readonly pending = new Map<string, PendingRequest>();
  private consecutiveTimeouts = 0;

  constructor(options: UdsDesktopRuntimeOptions = {}) {
    this.configuredSocketPath = options.socketPath;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.correlationId = options.correlationId;
    this.autoSpawn = options.autoSpawn;
  }

  async initialize(): Promise<RuntimeInfo> {
    return this.call<RuntimeInfo>("system.get_info", {});
  }

  async ping(timeoutMs = 3_000): Promise<{ ok: boolean; latency_ms: number }> {
    const startedAt = Date.now();
    await this.call<RuntimeInfo>("system.get_info", {}, timeoutMs);
    return { ok: true, latency_ms: Math.max(0, Date.now() - startedAt) };
  }

  async getCapabilities(): Promise<CapabilityMatrix> {
    return this.call<CapabilityMatrix>("system.get_capabilities", {});
  }

  async getDisplays(): Promise<DisplayInfo[]> {
    const raw = await this.call<Array<DisplayInfo | RawDisplayGeometry>>(
      "screen.list_displays",
      {}
    );
    return raw.map(normalizeDisplay);
  }

  async captureScreen(options: CaptureOptions = {}): Promise<ScreenCapture> {
    return this.call<ScreenCapture>("computer.screenshot", { ...options });
  }

  async getWindows(): Promise<WindowInfo[]> {
    return this.call<WindowInfo[]>("window.list", {});
  }

  async focusWindow(options: FocusWindowOptions): Promise<ActionResult> {
    return this.call<ActionResult>("window.focus", { ...options });
  }

  async getAccessibilityTree(
    options: AccessibilityOptions = {}
  ): Promise<AccessibilityNode[]> {
    return this.call<AccessibilityNode[]>("accessibility.get_tree", { ...options });
  }

  async clickElement(options: ClickElementOptions): Promise<ActionResult> {
    return this.call<ActionResult>("accessibility.click_element", { ...options });
  }

  async click(options: ClickOptions): Promise<ActionResult> {
    return this.call<ActionResult>("computer.click", { ...options });
  }

  async moveMouse(options: MoveMouseOptions): Promise<ActionResult> {
    return this.call<ActionResult>("computer.move_mouse", { ...options });
  }

  async typeText(options: TypeTextOptions): Promise<ActionResult> {
    return this.call<ActionResult>("computer.type_text", { ...options });
  }

  async pressKey(options: PressKeyOptions): Promise<ActionResult> {
    return this.call<ActionResult>("computer.press_key", { ...options });
  }

  async scroll(options: ScrollOptions): Promise<ActionResult> {
    return this.call<ActionResult>("computer.scroll", { ...options });
  }

  async drag(options: DragOptions): Promise<ActionResult> {
    return this.call<ActionResult>("computer.drag", { ...options });
  }

  async launchApp(options: LaunchAppOptions): Promise<ActionResult> {
    return this.call<ActionResult>("process.launch", { ...options });
  }

  async shutdown(): Promise<void> {
    this.rejectAllPending(
      new DesktopRuntimeError("CANCELLED", "Runtime client shut down", false)
    );
    const active = this.socket;
    this.socket = null;
    this.connecting = null;
    this.lineBuffer = "";
    if (!active) {
      return;
    }
    await new Promise<void>((resolve) => {
      active.once("close", () => resolve());
      active.destroy();
    });
  }

  private async call<T>(
    method: string,
    rawParams: Record<string, unknown>,
    timeoutOverrideMs?: number
  ): Promise<T> {
    const callTimeoutMs = timeoutOverrideMs ?? this.timeoutMs;
    const sock = await this.ensureConnected(callTimeoutMs);
    const id = randomUUID();

    const request: RpcRequest = {
      id,
      method,
      params: stripUndefined(rawParams),
      timeout_ms: callTimeoutMs,
      ...(this.correlationId ? { correlation_id: this.correlationId } : {})
    };

    const payload = `${JSON.stringify(request)}\n`;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.consecutiveTimeouts += 1;
        // Watchdog: reset a wedged UDS socket after repeated timeouts so the next call reconnects cleanly.
        if (this.consecutiveTimeouts >= 2 && this.socket && !this.socket.destroyed) {
          const wedged = this.socket;
          this.socket = null;
          this.lineBuffer = "";
          wedged.destroy();
        }
        reject(
          new DesktopRuntimeError(
            "TIMEOUT",
            `RPC call '${method}' timed out after ${callTimeoutMs}ms (runtime RPC hung; try restarting Vanta gateway)`,
            true
          )
        );
      }, callTimeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer
      });

      sock.write(payload, "utf8", (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            reject(
              new DesktopRuntimeError(
                "RUNTIME_DISCONNECTED",
                `Failed to write RPC request '${method}': ${err.message}`,
                true
              )
            );
          }
        }
      });
    });
  }

  private async ensureConnected(budgetMs: number): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed) {
      return this.socket;
    }
    if (this.connecting) {
      return this.connecting;
    }

    this.connecting = this.connectWithAutoSpawn(budgetMs).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connectWithAutoSpawn(budgetMs: number): Promise<net.Socket> {
    const socketPath = this.configuredSocketPath ?? resolveDefaultSocketPath();
    if (!socketPath) {
      throw new DesktopRuntimeError(
        "RUNTIME_DISCONNECTED",
        "XDG_RUNTIME_DIR is not set and no socketPath was provided",
        false
      );
    }

    try {
      return await this.openSocket(socketPath);
    } catch (err) {
      if (!this.autoSpawn) {
        throw err;
      }
      await this.autoSpawn();
      const deadline = Date.now() + budgetMs;
      let lastError: unknown = err;
      while (Date.now() < deadline) {
        try {
          return await this.openSocket(socketPath);
        } catch (retryErr) {
          lastError = retryErr;
          await delay(AUTO_SPAWN_RETRY_INTERVAL_MS);
        }
      }
      if (lastError instanceof DesktopRuntimeError) {
        throw lastError;
      }
      throw new DesktopRuntimeError(
        "RUNTIME_DISCONNECTED",
        `Timed out waiting for runtime socket at ${socketPath}`,
        true
      );
    }
  }

  private openSocket(socketPath: string): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: socketPath });
      let settled = false;

      const onConnectError = (err: Error) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(
          new DesktopRuntimeError(
            "RUNTIME_DISCONNECTED",
            `Unable to connect to runtime socket ${socketPath}: ${err.message}`,
            true
          )
        );
      };

      sock.once("error", onConnectError);
      sock.once("connect", () => {
        settled = true;
        sock.off("error", onConnectError);
        this.attachSocketListeners(sock);
        this.socket = sock;
        resolve(sock);
      });
    });
  }

  private attachSocketListeners(sock: net.Socket): void {
    sock.on("data", (chunk) => {
      this.handleChunk(chunk.toString("utf8"));
    });

    sock.on("error", (err) => {
      if (this.socket === sock) {
        this.socket = null;
      }
      this.rejectAllPending(
        new DesktopRuntimeError(
          "RUNTIME_DISCONNECTED",
          `Runtime socket error: ${err.message}`,
          true
        )
      );
    });

    sock.on("close", () => {
      if (this.socket === sock) {
        this.socket = null;
      }
      this.lineBuffer = "";
      this.rejectAllPending(
        new DesktopRuntimeError(
          "RUNTIME_DISCONNECTED",
          "Runtime socket closed",
          true
        )
      );
    });
  }

  private handleChunk(chunk: string): void {
    this.lineBuffer += chunk;
    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.lineBuffer.slice(0, newlineIndex).trim();
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      newlineIndex = this.lineBuffer.indexOf("\n");
      if (!line) continue;
      this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let parsed: RpcResponse;
    try {
      parsed = JSON.parse(line) as RpcResponse;
    } catch {
      return;
    }
    const entry = this.pending.get(parsed.id);
    if (!entry) {
      return;
    }
    clearTimeout(entry.timer);
    this.pending.delete(parsed.id);
    this.consecutiveTimeouts = 0;

    if (parsed.success) {
      entry.resolve(parsed.data);
      return;
    }

    const rpcErr = parsed.error;
    entry.reject(
      new DesktopRuntimeError(
        rpcErr?.code ?? "INTERNAL_ERROR",
        rpcErr?.message ?? "Runtime RPC call failed",
        rpcErr?.retryable ?? false
      )
    );
  }

  private rejectAllPending(error: DesktopRuntimeError): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}
