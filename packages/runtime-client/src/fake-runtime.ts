import type {
  AccessibilityNode,
  AccessibilityOptions,
  ActionResult,
  CapabilityFlags,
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
import type { ClickElementOptions, FocusWindowOptions } from "./uds-runtime.js";

export interface RecordedRuntimeCall {
  method: string;
  args: unknown;
}

export interface FakeDesktopRuntimeOptions {
  platform?: CapabilityMatrix["platform"];
  sessionType?: CapabilityMatrix["session_type"];
  desktop?: string;
  version?: string;
  capabilities?: Partial<CapabilityFlags>;
  displays?: DisplayInfo[];
  windows?: WindowInfo[];
  accessibilityTree?: AccessibilityNode[];
  screenshotGenerator?: (
    options?: CaptureOptions,
    callIndex?: number
  ) => ScreenCapture | Promise<ScreenCapture>;
}

const DEFAULT_CAPABILITIES: CapabilityFlags = {
  screen_capture: true,
  mouse_input: true,
  keyboard_input: true,
  accessibility: true,
  window_management: true,
  multi_monitor: true,
  drag_and_drop: true
};

const DEFAULT_DISPLAYS: DisplayInfo[] = [
  {
    id: "DP-1",
    name: "Primary",
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scale_factor: 1,
    primary: true,
    rotation: 0
  }
];

const DEFAULT_WINDOWS: WindowInfo[] = [
  {
    id: "win_1",
    title: "Terminal",
    app_name: "gnome-terminal",
    pid: 1000,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    focused: true,
    minimized: false,
    display_id: "DP-1"
  }
];

const DEFAULT_ACCESSIBILITY_TREE: AccessibilityNode[] = [
  {
    id: "el_0",
    role: "frame",
    name: "Terminal",
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    actions: ["activate"],
    focused: true,
    enabled: true
  }
];

export class FakeDesktopRuntime implements DesktopRuntime {
  private readonly platform: CapabilityMatrix["platform"];
  private readonly sessionType: CapabilityMatrix["session_type"];
  private readonly desktop: string;
  private readonly version: string;
  private readonly capabilities: CapabilityFlags;
  private readonly displays: DisplayInfo[];
  private windows: WindowInfo[];
  private readonly accessibilityTree: AccessibilityNode[];
  private readonly screenshotGenerator?: FakeDesktopRuntimeOptions["screenshotGenerator"];
  private readonly calls: RecordedRuntimeCall[] = [];
  private captureCount = 0;

  constructor(options: FakeDesktopRuntimeOptions = {}) {
    this.platform = options.platform ?? "linux";
    this.sessionType = options.sessionType ?? "wayland";
    this.desktop = options.desktop ?? "GNOME";
    this.version = options.version ?? "0.1.0";
    this.capabilities = { ...DEFAULT_CAPABILITIES, ...options.capabilities };
    this.displays = options.displays
      ? structuredClone(options.displays)
      : structuredClone(DEFAULT_DISPLAYS);
    this.windows = options.windows
      ? structuredClone(options.windows)
      : structuredClone(DEFAULT_WINDOWS);
    this.accessibilityTree = options.accessibilityTree
      ? structuredClone(options.accessibilityTree)
      : structuredClone(DEFAULT_ACCESSIBILITY_TREE);
    this.screenshotGenerator = options.screenshotGenerator;
  }

  getCallHistory(): RecordedRuntimeCall[] {
    return [...this.calls];
  }

  async initialize(): Promise<RuntimeInfo> {
    this.calls.push({ method: "initialize", args: undefined });
    return {
      platform: this.platform,
      session_type: this.sessionType,
      desktop: this.desktop,
      version: this.version,
      capabilities: { ...this.capabilities }
    };
  }

  async getCapabilities(): Promise<CapabilityMatrix> {
    this.calls.push({ method: "getCapabilities", args: undefined });
    return {
      platform: this.platform,
      session_type: this.sessionType,
      desktop: this.desktop,
      capabilities: { ...this.capabilities }
    };
  }

  async getDisplays(): Promise<DisplayInfo[]> {
    this.calls.push({ method: "getDisplays", args: undefined });
    return structuredClone(this.displays);
  }

  async captureScreen(options: CaptureOptions = {}): Promise<ScreenCapture> {
    this.calls.push({ method: "captureScreen", args: options });
    this.requireCapability("screen_capture");
    this.captureCount += 1;
    if (this.screenshotGenerator) {
      return this.screenshotGenerator(options, this.captureCount);
    }
    const primary = this.displays[0];
    return {
      screenshot_id: `fake_shot_${this.captureCount}`,
      image_data: Buffer.from(`fake-frame-${this.captureCount}`).toString("base64"),
      mime_type: options.format === "jpeg" ? "image/jpeg" : "image/png",
      width: primary?.bounds.width ?? 1920,
      height: primary?.bounds.height ?? 1080,
      display_id: options.display_id ?? primary?.id
    };
  }

  async getWindows(): Promise<WindowInfo[]> {
    this.calls.push({ method: "getWindows", args: undefined });
    this.requireCapability("window_management");
    return structuredClone(this.windows);
  }

  async focusWindow(options: FocusWindowOptions): Promise<ActionResult> {
    this.calls.push({ method: "focusWindow", args: options });
    this.requireCapability("window_management");
    if (!options.window_id) {
      throw new DesktopRuntimeError("INVALID_ARGUMENT", "window_id must not be empty");
    }
    const found = this.windows.some((w) => w.id === options.window_id);
    if (!found) {
      throw new DesktopRuntimeError(
        "WINDOW_NOT_FOUND",
        `Window '${options.window_id}' not found`
      );
    }
    this.windows = this.windows.map((w) => ({
      ...w,
      focused: w.id === options.window_id
    }));
    return { completed: true, details: { window_id: options.window_id } };
  }

  async getAccessibilityTree(
    options: AccessibilityOptions = {}
  ): Promise<AccessibilityNode[]> {
    this.calls.push({ method: "getAccessibilityTree", args: options });
    this.requireCapability("accessibility");
    return structuredClone(this.accessibilityTree);
  }

  async clickElement(options: ClickElementOptions): Promise<ActionResult> {
    this.calls.push({ method: "clickElement", args: options });
    this.requireCapability("accessibility");
    if (!options.element_id) {
      throw new DesktopRuntimeError("INVALID_ARGUMENT", "element_id must not be empty");
    }
    return {
      completed: true,
      details: { element_id: options.element_id, action: options.action }
    };
  }

  async click(options: ClickOptions): Promise<ActionResult> {
    this.calls.push({ method: "click", args: options });
    this.requireCapability("mouse_input");
    return {
      completed: true,
      details: {
        x: options.x,
        y: options.y,
        button: options.button ?? "left",
        click_count: options.click_count ?? 1
      }
    };
  }

  async moveMouse(options: MoveMouseOptions): Promise<ActionResult> {
    this.calls.push({ method: "moveMouse", args: options });
    this.requireCapability("mouse_input");
    return { completed: true, details: { x: options.x, y: options.y } };
  }

  async typeText(options: TypeTextOptions): Promise<ActionResult> {
    this.calls.push({ method: "typeText", args: options });
    this.requireCapability("keyboard_input");
    return { completed: true, details: { length: options.text.length } };
  }

  async pressKey(options: PressKeyOptions): Promise<ActionResult> {
    this.calls.push({ method: "pressKey", args: options });
    this.requireCapability("keyboard_input");
    if (options.keys.length === 0 || options.keys.length > 4) {
      throw new DesktopRuntimeError(
        "INVALID_ARGUMENT",
        "keys must contain between 1 and 4 entries"
      );
    }
    return { completed: true, details: { keys: options.keys } };
  }

  async scroll(options: ScrollOptions): Promise<ActionResult> {
    this.calls.push({ method: "scroll", args: options });
    this.requireCapability("mouse_input");
    return {
      completed: true,
      details: { direction: options.direction, amount: options.amount }
    };
  }

  async drag(options: DragOptions): Promise<ActionResult> {
    this.calls.push({ method: "drag", args: options });
    this.requireCapability("drag_and_drop");
    return {
      completed: true,
      details: {
        start_x: options.start_x,
        start_y: options.start_y,
        end_x: options.end_x,
        end_y: options.end_y
      }
    };
  }

  async launchApp(options: LaunchAppOptions): Promise<ActionResult> {
    this.calls.push({ method: "launchApp", args: options });
    if (!options.command) {
      throw new DesktopRuntimeError("INVALID_ARGUMENT", "command must not be empty");
    }
    return { completed: true, details: { command: options.command } };
  }

  async shutdown(): Promise<void> {
    this.calls.push({ method: "shutdown", args: undefined });
  }

  private requireCapability(flag: keyof CapabilityFlags): void {
    if (!this.capabilities[flag]) {
      throw new DesktopRuntimeError(
        "CAPABILITY_UNAVAILABLE",
        `Capability '${flag}' is unavailable on ${this.desktop} (${this.sessionType})`
      );
    }
  }
}
