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
import type { ClickElementOptions, FocusWindowOptions } from "./uds-runtime.js";
import {
  VirtualDesktopRuntime,
  type VirtualDesktopOptions,
  type VirtualDesktopStatus
} from "./virtual-desktop-runtime.js";

export type RuntimeMode = "host" | "virtual";

export interface RuntimeModeStatus {
  mode: RuntimeMode;
  virtual: VirtualDesktopStatus;
}

type FullRuntime = DesktopRuntime & {
  ping?(timeoutMs?: number): Promise<{ ok: boolean; latency_ms: number }>;
  focusWindow?(options: FocusWindowOptions): Promise<ActionResult>;
  clickElement?(options: ClickElementOptions): Promise<ActionResult>;
};

export class SwitchableDesktopRuntime implements DesktopRuntime {
  private readonly host: FullRuntime;
  private readonly virtual: VirtualDesktopRuntime;
  private mode: RuntimeMode = "host";

  constructor(host: FullRuntime, virtual?: VirtualDesktopRuntime) {
    this.host = host;
    this.virtual = virtual ?? new VirtualDesktopRuntime();
  }

  getModeStatus(): RuntimeModeStatus {
    return {
      mode: this.mode,
      virtual: this.virtual.getStatus()
    };
  }

  async setMode(
    nextMode: RuntimeMode,
    options?: VirtualDesktopOptions
  ): Promise<RuntimeModeStatus> {
    if (nextMode === "virtual") {
      await this.virtual.start(options);
      this.mode = "virtual";
    } else {
      this.mode = "host";
      await this.virtual.shutdown();
    }
    return this.getModeStatus();
  }

  private active(): FullRuntime {
    return this.mode === "virtual" ? this.virtual : this.host;
  }

  ping(timeoutMs?: number): Promise<{ ok: boolean; latency_ms: number }> {
    const target = this.active();
    if (target.ping) return target.ping(timeoutMs);
    const started = Date.now();
    return target.initialize().then(() => ({ ok: true, latency_ms: Date.now() - started }));
  }

  initialize(): Promise<RuntimeInfo> {
    return this.active().initialize();
  }

  getCapabilities(): Promise<CapabilityMatrix> {
    return this.active().getCapabilities();
  }

  getDisplays(): Promise<DisplayInfo[]> {
    return this.active().getDisplays();
  }

  captureScreen(options?: CaptureOptions): Promise<ScreenCapture> {
    return this.active().captureScreen(options);
  }

  getWindows(): Promise<WindowInfo[]> {
    return this.active().getWindows();
  }

  focusWindow(options: FocusWindowOptions): Promise<ActionResult> {
    const target = this.active();
    if (target.focusWindow) return target.focusWindow(options);
    return Promise.reject(new Error("focusWindow is not supported"));
  }

  getAccessibilityTree(options?: AccessibilityOptions): Promise<AccessibilityNode[]> {
    return this.active().getAccessibilityTree(options);
  }

  clickElement(options: ClickElementOptions): Promise<ActionResult> {
    const target = this.active();
    if (target.clickElement) return target.clickElement(options);
    return Promise.reject(new Error("clickElement is not supported"));
  }

  click(options: ClickOptions): Promise<ActionResult> {
    return this.active().click(options);
  }

  moveMouse(options: MoveMouseOptions): Promise<ActionResult> {
    return this.active().moveMouse(options);
  }

  typeText(options: TypeTextOptions): Promise<ActionResult> {
    return this.active().typeText(options);
  }

  pressKey(options: PressKeyOptions): Promise<ActionResult> {
    return this.active().pressKey(options);
  }

  scroll(options: ScrollOptions): Promise<ActionResult> {
    return this.active().scroll(options);
  }

  drag(options: DragOptions): Promise<ActionResult> {
    return this.active().drag(options);
  }

  launchApp(options: LaunchAppOptions): Promise<ActionResult> {
    return this.active().launchApp(options);
  }

  async shutdown(): Promise<void> {
    await this.virtual.shutdown();
    await this.host.shutdown();
  }
}
