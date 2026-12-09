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
  private lastFocusedWindowId: string | null = null;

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
        // Prime Xwayland's lazy libei pointer handshake so the first real click isn't dropped.
        await execFileText("xdotool", ["mousemove", "1", "1"], this.getIsolatedEnv(), 2_000).catch(
          () => {}
        );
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
    this.lastFocusedWindowId = null;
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

    // Rootless Xwayland keeps real backing pixmaps per window while the root window is black.
    // Capture each visible window via `import -window <wid>` and composite onto the virtual canvas.
    const windows = await this.getWindows();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vanta-vcap-"));
    try {
      const layers: Array<{ file: string; x: number; y: number }> = [];
      for (let i = 0; i < windows.length; i++) {
        const win = windows[i]!;
        if (win.bounds.width <= 0 || win.bounds.height <= 0) continue;
        const rawId = win.id.replace(/^x11:/, "");
        const layerFile = path.join(tempDir, `w${i}.png`);
        try {
          await execFileBuffer("import", ["-window", rawId, layerFile], env, 4_000);
          if (fs.existsSync(layerFile)) {
            layers.push({ file: layerFile, x: win.bounds.x, y: win.bounds.y });
          }
        } catch {
          // Skip transient/unmapped windows that closed mid-capture.
        }
      }

      const convertArgs: string[] = [
        "-size",
        `${this.width}x${this.height}`,
        "xc:#181a1f"
      ];
      for (const layer of layers) {
        const gx = layer.x >= 0 ? `+${layer.x}` : `${layer.x}`;
        const gy = layer.y >= 0 ? `+${layer.y}` : `${layer.y}`;
        convertArgs.push(layer.file, "-geometry", `${gx}${gy}`, "-composite");
      }
      if (maxWidth) {
        convertArgs.push("-resize", `${maxWidth}x`);
      }
      if (format === "jpeg") {
        const q = Math.max(30, Math.min(100, Math.round(options.quality ?? 75)));
        convertArgs.push("-quality", String(q), "jpeg:-");
      } else {
        convertArgs.push("png:-");
      }

      const buf = await execFileBuffer("convert", convertArgs, env, 10_000);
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
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }

  private async getActiveWindowNumericId(): Promise<number | null> {
    try {
      const out = await execFileText("xdotool", ["getactivewindow"], this.getIsolatedEnv(), 2_000);
      const parsed = Number.parseInt(out.trim(), 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    } catch {
      return null;
    }
  }

  private async getTrueWindowBounds(
    rawId: string,
    fallback: { x: number; y: number; width: number; height: number }
  ): Promise<{ x: number; y: number; width: number; height: number }> {
    try {
      // wmctrl -l -G double-counts CSD/frame offsets under Mutter; xdotool returns true screen coords.
      const out = await execFileText(
        "xdotool",
        ["getwindowgeometry", "--shell", rawId],
        this.getIsolatedEnv(),
        2_500
      );
      const xm = /^X=(-?\d+)/m.exec(out);
      const ym = /^Y=(-?\d+)/m.exec(out);
      const wm = /^WIDTH=(\d+)/m.exec(out);
      const hm = /^HEIGHT=(\d+)/m.exec(out);
      if (xm && ym && wm && hm) {
        return {
          x: Number(xm[1]),
          y: Number(ym[1]),
          width: Number(wm[1]),
          height: Number(hm[1])
        };
      }
    } catch {
      // Fall back to wmctrl bounds if the window vanished mid-query.
    }
    return fallback;
  }

  private async movePointer(x: number, y: number): Promise<void> {
    const env = this.getIsolatedEnv();
    const tx = Math.round(x);
    const ty = Math.round(y);
    await execFileText("xdotool", ["mousemove", String(tx), String(ty)], env, 4_000);

    // Xwayland lazily initializes libei on the first XTest motion and can drop it; retry once if needed.
    try {
      const loc = await execFileText("xdotool", ["getmouselocation", "--shell"], env, 2_000);
      const cx = Number(/^X=(-?\d+)/m.exec(loc)?.[1]);
      const cy = Number(/^Y=(-?\d+)/m.exec(loc)?.[1]);
      if (!Number.isFinite(cx) || !Number.isFinite(cy) || Math.abs(cx - tx) > 2 || Math.abs(cy - ty) > 2) {
        await new Promise((r) => setTimeout(r, 80));
        await execFileText("xdotool", ["mousemove", String(tx), String(ty)], env, 4_000);
      }
    } catch {
      // Best-effort pointer confirmation.
    }
  }

  async getWindows(): Promise<WindowInfo[]> {
    if (!this.getStatus().running) {
      await this.start();
    }
    try {
      const env = this.getIsolatedEnv();
      const [out, activeNum] = await Promise.all([
        execFileText("wmctrl", ["-l", "-G", "-p", "-x"], env, 4_000),
        this.getActiveWindowNumericId()
      ]);
      const parsedRows: Array<{
        winId: string;
        pid?: number;
        fallbackBounds: { x: number; y: number; width: number; height: number };
        appName: string;
        title: string;
      }> = [];
      for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 9) continue;
        const winId = parts[0]!;
        const pid = Number(parts[2]) || undefined;
        const fallbackBounds = {
          x: Number(parts[3]) || 0,
          y: Number(parts[4]) || 0,
          width: Number(parts[5]) || 0,
          height: Number(parts[6]) || 0
        };
        const wmClass = parts[7]!;
        const title = parts.slice(9).join(" ");
        const appName = wmClass.split(".")[0] || wmClass;
        parsedRows.push({ winId, pid, fallbackBounds, appName, title });
      }
      return await Promise.all(
        parsedRows.map(async (row) => {
          const bounds = await this.getTrueWindowBounds(row.winId, row.fallbackBounds);
          const winNum = Number.parseInt(row.winId, 16);
          return {
            id: `x11:${row.winId}`,
            title: row.title,
            app_name: row.appName,
            bounds,
            focused: activeNum !== null && Number.isFinite(winNum) && winNum === activeNum,
            minimized: false,
            pid: row.pid,
            display_id: "virtual-0"
          };
        })
      );
    } catch {
      return [];
    }
  }

  private async activateWindowById(rawId: string): Promise<void> {
    const env = this.getIsolatedEnv();
    const targetNum = Number.parseInt(rawId, 16);
    const alreadyActive = await this.getActiveWindowNumericId();
    if (alreadyActive !== null && Number.isFinite(targetNum) && alreadyActive === targetNum) {
      this.lastFocusedWindowId = rawId;
      return;
    }

    await execFileText("wmctrl", ["-i", "-a", rawId], env, 4_000).catch(() => {});
    await execFileText("xdotool", ["windowfocus", rawId], env, 4_000).catch(() => {});
    this.lastFocusedWindowId = rawId;

    // Wait briefly so Mutter finishes raising/activating before pointer click arrives.
    const deadline = Date.now() + 180;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
      const cur = await this.getActiveWindowNumericId();
      if (cur !== null && Number.isFinite(targetNum) && cur === targetNum) {
        return;
      }
    }
  }

  private async ensureWindowFocusAtPoint(x: number, y: number): Promise<void> {
    const windows = await this.getWindows();
    // wmctrl lists bottom-to-top, so iterate in reverse to pick the topmost window under (x, y).
    for (let i = windows.length - 1; i >= 0; i--) {
      const win = windows[i]!;
      const { x: wx, y: wy, width, height } = win.bounds;
      if (x >= wx && x < wx + width && y >= wy && y < wy + height) {
        const rawId = win.id.replace(/^x11:/, "");
        if (!win.focused) {
          await this.activateWindowById(rawId);
        } else {
          this.lastFocusedWindowId = rawId;
        }
        return;
      }
    }
  }

  private async ensureAnyWindowFocused(): Promise<void> {
    const activeNum = await this.getActiveWindowNumericId();
    if (activeNum !== null) {
      return;
    }
    if (this.lastFocusedWindowId) {
      await this.activateWindowById(this.lastFocusedWindowId);
      return;
    }
    const windows = await this.getWindows();
    const top = windows[windows.length - 1];
    if (top) {
      await this.activateWindowById(top.id.replace(/^x11:/, ""));
    }
  }

  async focusWindow(options: FocusWindowOptions): Promise<ActionResult> {
    const rawId = options.window_id.replace(/^x11:/, "");
    await this.activateWindowById(rawId);
    return { completed: true, details: { window_id: options.window_id } };
  }

  async getAccessibilityTree(_options?: AccessibilityOptions): Promise<AccessibilityNode[]> {
    return [];
  }

  async click(options: ClickOptions): Promise<ActionResult> {
    await this.ensureWindowFocusAtPoint(options.x, options.y);
    await this.movePointer(options.x, options.y);
    // Allow Mutter/Xwayland to deliver EnterNotify before ButtonPress so widgets activate on click #1.
    await new Promise((r) => setTimeout(r, 35));
    const btn = mapButton(options.button);
    const repeat = Math.max(1, Math.min(3, options.click_count ?? 1));
    await execFileText(
      "xdotool",
      ["click", "--repeat", String(repeat), btn],
      this.getIsolatedEnv(),
      5_000
    );
    return { completed: true, details: { x: options.x, y: options.y, display_id: "virtual-0" } };
  }

  async moveMouse(options: MoveMouseOptions): Promise<ActionResult> {
    await this.movePointer(options.x, options.y);
    return { completed: true, details: { x: options.x, y: options.y, display_id: "virtual-0" } };
  }

  async typeText(options: TypeTextOptions): Promise<ActionResult> {
    await this.ensureAnyWindowFocused();
    await execFileText(
      "xdotool",
      ["type", "--delay", "12", "--clearmodifiers", "--", options.text],
      this.getIsolatedEnv(),
      10_000
    );
    return { completed: true };
  }

  async pressKey(options: PressKeyOptions): Promise<ActionResult> {
    await this.ensureAnyWindowFocused();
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
    if (typeof options.x === "number" && typeof options.y === "number") {
      await this.ensureWindowFocusAtPoint(options.x, options.y);
      await this.movePointer(options.x, options.y);
      await new Promise((r) => setTimeout(r, 25));
    }
    await execFileText(
      "xdotool",
      ["click", "--repeat", String(steps), btn],
      this.getIsolatedEnv(),
      5_000
    );
    return { completed: true };
  }

  async drag(options: DragOptions): Promise<ActionResult> {
    const btn = mapButton(options.button);
    await this.ensureWindowFocusAtPoint(options.start_x, options.start_y);
    await this.movePointer(options.start_x, options.start_y);
    await new Promise((r) => setTimeout(r, 30));
    await execFileText(
      "xdotool",
      [
        "mousedown",
        btn,
        "sleep",
        "0.04",
        "mousemove",
        String(Math.round(options.end_x)),
        String(Math.round(options.end_y)),
        "sleep",
        "0.04",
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
