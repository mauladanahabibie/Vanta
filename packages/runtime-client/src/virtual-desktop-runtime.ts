import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  TypeTextOptions,
  WindowInfo
} from "@danzz/contracts";
import { DesktopRuntimeError } from "./errors.js";
import type { FocusWindowOptions } from "./uds-runtime.js";

export interface VirtualDesktopOptions {
  width?: number;
  height?: number;
}

export interface VirtualDesktopStatus {
  running: boolean;
  display: string | null;
  wayland_display: string | null;
  width: number;
  height: number;
  pid: number | null;
}

const DEFAULT_WIDTH = 1920;
const DEFAULT_HEIGHT = 1080;

const XDOTOOL_KEY_MAP: Record<string, string> = {
  ctrl: "Control_L",
  control: "Control_L",
  alt: "Alt_L",
  shift: "Shift_L",
  super: "Super_L",
  meta: "Super_L",
  win: "Super_L",
  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: "space",
  backspace: "BackSpace",
  delete: "Delete",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  pagedown: "Page_Down"
};

function mapKeyName(key: string): string {
  const trimmed = key.trim();
  const lower = trimmed.toLowerCase();
  return XDOTOOL_KEY_MAP[lower] ?? trimmed;
}

function mapButton(button?: "left" | "right" | "middle"): string {
  if (button === "right") return "3";
  if (button === "middle") return "2";
  return "1";
}

function listMutterAuthFiles(runtimeDir: string): string[] {
  try {
    return fs
      .readdirSync(runtimeDir)
      .filter((name) => name.startsWith(".mutter-Xwaylandauth."))
      .map((name) => path.join(runtimeDir, name));
  } catch {
    return [];
  }
}

function execFileBuffer(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      cmd,
      args,
      { env, timeout: timeoutMs, encoding: "buffer", maxBuffer: 25 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail =
            stderr && stderr.length > 0 ? stderr.toString("utf8").trim() : err.message;
          reject(new DesktopRuntimeError("INTERNAL_ERROR", `${cmd} failed: ${detail}`, true));
          return;
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      }
    );
  });
}

function execFileText(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      cmd,
      args,
      { env, timeout: timeoutMs, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() || err.message;
          reject(new DesktopRuntimeError("INTERNAL_ERROR", `${cmd} failed: ${detail}`, true));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

export class VirtualDesktopRuntime implements DesktopRuntime {
  private width: number;
  private height: number;
  private child: ChildProcess | null = null;
  private display: string | null = null;
  private xauthority: string | null = null;
  private waylandDisplay: string | null = null;
  private starting: Promise<void> | null = null;

  constructor(options: VirtualDesktopOptions = {}) {
    this.width = options.width ?? DEFAULT_WIDTH;
    this.height = options.height ?? DEFAULT_HEIGHT;
  }

  getStatus(): VirtualDesktopStatus {
    return {
      running: Boolean(this.child && !this.child.killed && this.display && this.xauthority),
      display: this.display,
      wayland_display: this.waylandDisplay,
      width: this.width,
      height: this.height,
      pid: this.child?.pid ?? null
    };
  }

  private getIsolatedEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
    if (!this.display || !this.xauthority) {
      throw new DesktopRuntimeError(
        "RUNTIME_DISCONNECTED",
        "Virtual Desktop is not started",
        true
      );
    }
    return {
      ...process.env,
      DISPLAY: this.display,
      XAUTHORITY: this.xauthority,
      ...(this.waylandDisplay ? { WAYLAND_DISPLAY: this.waylandDisplay } : {}),
      GDK_BACKEND: "x11",
      QT_QPA_PLATFORM: "xcb",
      ELECTRON_OZONE_PLATFORM_HINT: "x11",
      ...(extra ?? {})
    };
  }

  async start(options?: VirtualDesktopOptions): Promise<VirtualDesktopStatus> {
    if (options?.width && options.width >= 640 && options.width <= 3840) {
      this.width = Math.round(options.width);
    }
    if (options?.height && options.height >= 480 && options.height <= 2160) {
      this.height = Math.round(options.height);
    }
    if (this.getStatus().running) {
      return this.getStatus();
    }
    if (this.starting) {
      await this.starting;
      return this.getStatus();
    }
    this.starting = this.spawnHeadlessMutter().finally(() => {
      this.starting = null;
    });
    await this.starting;
    return this.getStatus();
  }

  private async spawnHeadlessMutter(): Promise<void> {
    const runtimeDir =
      process.env.XDG_RUNTIME_DIR?.trim() || `/run/user/${os.userInfo().uid}`;
    const beforeAuth = new Set(listMutterAuthFiles(runtimeDir));
    const wlName = `vanta-virt-${process.pid}-${Date.now()}`;

    const child = spawn(
      "mutter",
      [
        "--headless",
        "--virtual-monitor",
        `${this.width}x${this.height}`,
        "--wayland-display",
        wlName
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env }
      }
    );
    this.child = child;
    this.waylandDisplay = wlName;

    let logs = "";
    let detectedDisplay: string | null = null;
    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      logs += text;
      const match = /Using public X11 display (:\d+)/.exec(logs);
      if (match?.[1]) {
        detectedDisplay = match[1];
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    child.once("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.display = null;
        this.xauthority = null;
        this.waylandDisplay = null;
      }
    });

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (!this.child || this.child.exitCode !== null) {
        throw new DesktopRuntimeError(
          "INTERNAL_ERROR",
          `Headless mutter exited early: ${logs.trim().slice(0, 300)}`,
          false
        );
      }
      const afterAuth = listMutterAuthFiles(runtimeDir).filter((f) => !beforeAuth.has(f));
      if (detectedDisplay && afterAuth[0]) {
        this.display = detectedDisplay;
        this.xauthority = afterAuth[0];
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    await this.shutdown();
    throw new DesktopRuntimeError(
      "TIMEOUT",
      `Timed out waiting for headless mutter virtual display: ${logs.trim().slice(0, 300)}`,
      true
    );
  }

  async shutdown(): Promise<void> {
    const active = this.child;
    this.child = null;
    this.display = null;
    this.xauthority = null;
    this.waylandDisplay = null;
    if (!active) return;
    try {
      active.kill("SIGTERM");
    } catch {
      // Ignore already exited child.
    }
  }

  async ping(timeoutMs = 3_000): Promise<{ ok: boolean; latency_ms: number }> {
    const startedAt = Date.now();
    await execFileText("xdotool", ["getdisplaygeometry"], this.getIsolatedEnv(), timeoutMs);
    return { ok: true, latency_ms: Math.max(0, Date.now() - startedAt) };
  }

  async initialize(): Promise<RuntimeInfo> {
    return {
      platform: "linux",
      session_type: "wayland",
      desktop: "vanta-virtual-mutter",
      version: "0.1.0",
      capabilities: (await this.getCapabilities()).capabilities
    };
  }

  async getCapabilities(): Promise<CapabilityMatrix> {
    return {
      platform: "linux",
      session_type: "wayland",
      desktop: "vanta-virtual-mutter",
      capabilities: {
        screen_capture: true,
        mouse_input: true,
        keyboard_input: true,
        accessibility: false,
        window_management: true,
        drag_and_drop: true,
        multi_monitor: false
      }
    };
  }

  async getDisplays(): Promise<DisplayInfo[]> {
    if (!this.getStatus().running) {
      await this.start();
    }
    return [
      {
        id: "virtual-0",
        name: "Virtual Desktop (Isolated)",
        bounds: { x: 0, y: 0, width: this.width, height: this.height },
        scale_factor: 1,
        primary: true
      }
    ];
  }

  async captureScreen(options: CaptureOptions = {}): Promise<ScreenCapture> {
    if (!this.getStatus().running) {
      await this.start();
    }
    const env = this.getIsolatedEnv();
    const format = options.format === "jpeg" ? "jpeg" : "png";
    const maxWidth =
      typeof options.max_width === "number" &&
      options.max_width >= 160 &&
      options.max_width < this.width
        ? Math.round(options.max_width)
        : null;

    const args = [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "x11grab",
      "-draw_mouse",
      options.include_cursor === false ? "0" : "1",
      "-video_size",
      `${this.width}x${this.height}`,
      "-i",
      `${this.display}.0`,
      "-frames:v",
      "1"
    ];
    if (maxWidth) {
      args.push("-vf", `scale=${maxWidth}:-2`);
    }
    if (format === "jpeg") {
      const q = Math.max(2, Math.min(31, Math.round(31 - ((options.quality ?? 75) / 100) * 29)));
      args.push("-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", String(q), "-");
    } else {
      args.push("-f", "image2pipe", "-vcodec", "png", "-");
    }

    const buf = await execFileBuffer("ffmpeg", args, env, 10_000);
    const outW = maxWidth ?? this.width;
    const outH = maxWidth ? Math.round((this.height * maxWidth) / this.width) : this.height;
    return {
      screenshot_id: `virt_${randomUUID()}`,
      image_data: buf.toString("base64"),
      mime_type: format === "jpeg" ? "image/jpeg" : "image/png",
      width: outW,
      height: outH,
      display_id: "virtual-0"
    };
  }

  async getWindows(): Promise<WindowInfo[]> {
    if (!this.getStatus().running) {
      await this.start();
    }
    try {
      const out = await execFileText("wmctrl", ["-l", "-G", "-p", "-x"], this.getIsolatedEnv(), 4_000);
      const windows: WindowInfo[] = [];
      for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 9) continue;
        const winId = parts[0]!;
        const pid = Number(parts[2]) || undefined;
        const x = Number(parts[3]) || 0;
        const y = Number(parts[4]) || 0;
        const width = Number(parts[5]) || 0;
        const height = Number(parts[6]) || 0;
        const wmClass = parts[7]!;
        const title = parts.slice(9).join(" ");
        const appName = wmClass.split(".")[0] || wmClass;
        windows.push({
          id: `x11:${winId}`,
          title,
          app_name: appName,
          bounds: { x, y, width, height },
          focused: false,
          minimized: false,
          pid,
          display_id: "virtual-0"
        });
      }
      return windows;
    } catch {
      return [];
    }
  }

  async focusWindow(options: FocusWindowOptions): Promise<ActionResult> {
    const rawId = options.window_id.replace(/^x11:/, "");
    await execFileText("wmctrl", ["-i", "-a", rawId], this.getIsolatedEnv(), 5_000);
    return { completed: true, details: { window_id: options.window_id } };
  }

  async getAccessibilityTree(_options?: AccessibilityOptions): Promise<AccessibilityNode[]> {
    return [];
  }

  async click(options: ClickOptions): Promise<ActionResult> {
    const btn = mapButton(options.button);
    const repeat = Math.max(1, Math.min(3, options.click_count ?? 1));
    await execFileText(
      "xdotool",
      [
        "mousemove",
        String(Math.round(options.x)),
        String(Math.round(options.y)),
        "click",
        "--repeat",
        String(repeat),
        btn
      ],
      this.getIsolatedEnv(),
      5_000
    );
    return { completed: true, details: { x: options.x, y: options.y, display_id: "virtual-0" } };
  }

  async moveMouse(options: MoveMouseOptions): Promise<ActionResult> {
    await execFileText(
      "xdotool",
      ["mousemove", String(Math.round(options.x)), String(Math.round(options.y))],
      this.getIsolatedEnv(),
      5_000
    );
    return { completed: true, details: { x: options.x, y: options.y, display_id: "virtual-0" } };
  }

  async typeText(options: TypeTextOptions): Promise<ActionResult> {
    await execFileText(
      "xdotool",
      ["type", "--delay", "12", "--clearmodifiers", "--", options.text],
      this.getIsolatedEnv(),
      10_000
    );
    return { completed: true };
  }

  async pressKey(options: PressKeyOptions): Promise<ActionResult> {
    const combo = options.keys.map(mapKeyName).join("+");
    await execFileText("xdotool", ["key", "--clearmodifiers", combo], this.getIsolatedEnv(), 5_000);
    return { completed: true, details: { keys: options.keys } };
  }

  async scroll(options: ScrollOptions): Promise<ActionResult> {
    const btn =
      options.direction === "up"
        ? "4"
        : options.direction === "down"
          ? "5"
          : options.direction === "left"
            ? "6"
            : "7";
    const steps = Math.max(1, Math.min(20, Math.round(Math.abs(options.amount) || 3)));
    const args: string[] = [];
    if (typeof options.x === "number" && typeof options.y === "number") {
      args.push("mousemove", String(Math.round(options.x)), String(Math.round(options.y)));
    }
    args.push("click", "--repeat", String(steps), btn);
    await execFileText("xdotool", args, this.getIsolatedEnv(), 5_000);
    return { completed: true };
  }

  async drag(options: DragOptions): Promise<ActionResult> {
    const btn = mapButton(options.button);
    await execFileText(
      "xdotool",
      [
        "mousemove",
        String(Math.round(options.start_x)),
        String(Math.round(options.start_y)),
        "mousedown",
        btn,
        "mousemove",
        String(Math.round(options.end_x)),
        String(Math.round(options.end_y)),
        "mouseup",
        btn
      ],
      this.getIsolatedEnv(),
      8_000
    );
    return { completed: true };
  }

  async launchApp(options: LaunchAppOptions): Promise<ActionResult> {
    if (!this.getStatus().running) {
      await this.start();
    }
    const child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: this.getIsolatedEnv(options.env),
      detached: true,
      stdio: "ignore"
    });
    child.unref();
    return {
      completed: true,
      details: { command: options.command, pid: child.pid, display_id: "virtual-0" }
    };
  }
}
