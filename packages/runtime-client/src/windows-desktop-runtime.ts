import { execFile, spawn } from "node:child_process";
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
  TypeTextOptions,
  WindowInfo
} from "@danzz/contracts";
import { DesktopRuntimeError } from "./errors.js";
import type { FocusWindowOptions } from "./uds-runtime.js";

export type PowerShellRunner = (script: string, timeoutMs?: number) => Promise<string>;

export interface WindowsDesktopRuntimeOptions {
  powershellBin?: string;
  execPowerShell?: PowerShellRunner;
}

const WIN32_VK_MAP: Record<string, number> = {
  backspace: 0x08,
  tab: 0x09,
  enter: 0x0d,
  return: 0x0d,
  shift: 0x10,
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
  pause: 0x13,
  capslock: 0x14,
  esc: 0x1b,
  escape: 0x1b,
  space: 0x20,
  pageup: 0x21,
  pagedown: 0x22,
  end: 0x23,
  home: 0x24,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
  printscreen: 0x2c,
  insert: 0x2d,
  delete: 0x2e,
  win: 0x5b,
  super: 0x5b,
  meta: 0x5b,
  f1: 0x70,
  f2: 0x71,
  f3: 0x72,
  f4: 0x73,
  f5: 0x74,
  f6: 0x75,
  f7: 0x76,
  f8: 0x77,
  f9: 0x78,
  f10: 0x79,
  f11: 0x7a,
  f12: 0x7b
};

export function mapKeyToWindowsVk(key: string): number {
  const trimmed = key.trim();
  const lower = trimmed.toLowerCase();
  if (WIN32_VK_MAP[lower] !== undefined) {
    return WIN32_VK_MAP[lower]!;
  }
  if (trimmed.length === 1) {
    const upperCode = trimmed.toUpperCase().charCodeAt(0);
    if ((upperCode >= 0x30 && upperCode <= 0x39) || (upperCode >= 0x41 && upperCode <= 0x5a)) {
      return upperCode;
    }
  }
  throw new DesktopRuntimeError("INVALID_ARGUMENT", `Unsupported Windows key '${key}'`, false);
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function defaultPowerShellRunner(powershellBin: string): PowerShellRunner {
  return (script: string, timeoutMs = 12_000): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const encoded = encodePowerShellCommand(script);
      execFile(
        powershellBin,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        { timeout: timeoutMs, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            const detail = stderr?.trim() || err.message;
            reject(new DesktopRuntimeError("INTERNAL_ERROR", `Windows runtime failed: ${detail}`, true));
            return;
          }
          resolve(stdout);
        }
      );
    });
}

const WIN32_INPUT_CSHARP = `
using System;
using System.Runtime.InteropServices;

public static class VantaWin32Input {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }
  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  public static void MouseEvent(uint flags, uint data) {
    var inp = new INPUT { type = 0, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = flags, mouseData = data } } };
    SendInput(1, new[] { inp }, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void KeyVk(ushort vk, bool keyUp) {
    var inp = new INPUT { type = 1, u = new InputUnion { ki = new KEYBDINPUT { wVk = vk, dwFlags = keyUp ? 2u : 0u } } };
    SendInput(1, new[] { inp }, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void TypeUnicode(string text) {
    foreach (char ch in text) {
      var down = new INPUT { type = 1, u = new InputUnion { ki = new KEYBDINPUT { wScan = ch, dwFlags = 4u } } };
      var up = new INPUT { type = 1, u = new InputUnion { ki = new KEYBDINPUT { wScan = ch, dwFlags = 6u } } };
      SendInput(2, new[] { down, up }, Marshal.SizeOf(typeof(INPUT)));
    }
  }
}
`;

export class WindowsDesktopRuntime implements DesktopRuntime {
  private readonly runPs: PowerShellRunner;

  constructor(options: WindowsDesktopRuntimeOptions = {}) {
    const bin = options.powershellBin ?? "powershell.exe";
    this.runPs = options.execPowerShell ?? defaultPowerShellRunner(bin);
  }

  async initialize(): Promise<RuntimeInfo> {
    return {
      platform: "windows",
      session_type: "win32",
      desktop: "Windows",
      version: "0.1.0",
      capabilities: (await this.getCapabilities()).capabilities
    };
  }

  async shutdown(): Promise<void> {
    // Stateless per-call PowerShell invocations require no persistent daemon teardown.
  }

  async ping(timeoutMs = 3_000): Promise<{ ok: boolean; latency_ms: number }> {
    const startedAt = Date.now();
    await this.runPs("Write-Output 'ok'", timeoutMs);
    return { ok: true, latency_ms: Math.max(0, Date.now() - startedAt) };
  }

  async getCapabilities(): Promise<CapabilityMatrix> {
    return {
      platform: "windows",
      session_type: "win32",
      desktop: "Windows",
      capabilities: {
        screen_capture: true,
        mouse_input: true,
        keyboard_input: true,
        accessibility: true,
        window_management: true,
        drag_and_drop: true,
        multi_monitor: true
      }
    };
  }

  async getDisplays(): Promise<DisplayInfo[]> {
    const script = `
Add-Type -AssemblyName System.Windows.Forms
$idx = 0
$screens = [System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
  $obj = [PSCustomObject]@{
    id = "display-$idx"
    name = $_.DeviceName
    bounds = [PSCustomObject]@{
      x = $_.Bounds.X
      y = $_.Bounds.Y
      width = $_.Bounds.Width
      height = $_.Bounds.Height
    }
    scale_factor = 1
    primary = [bool]$_.Primary
  }
  $idx++
  $obj
}
@($screens) | ConvertTo-Json -Depth 4 -Compress
`;
    const raw = (await this.runPs(script, 6_000)).trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw) as DisplayInfo | DisplayInfo[];
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  private async resolveDisplayOffset(
    x: number,
    y: number,
    displayId?: string
  ): Promise<{ x: number; y: number }> {
    if (!displayId) {
      return { x: Math.round(x), y: Math.round(y) };
    }
    const displays = await this.getDisplays();
    const match = displays.find((d) => d.id === displayId || d.name === displayId);
    if (!match) {
      return { x: Math.round(x), y: Math.round(y) };
    }
    return {
      x: Math.round(match.bounds.x + x),
      y: Math.round(match.bounds.y + y)
    };
  }

  async captureScreen(options: CaptureOptions = {}): Promise<ScreenCapture> {
    const displays = await this.getDisplays();
    const target =
      (options.display_id
        ? displays.find((d) => d.id === options.display_id || d.name === options.display_id)
        : displays.find((d) => d.primary)) ?? displays[0];
    if (!target) {
      throw new DesktopRuntimeError("INTERNAL_ERROR", "No active Windows displays found", true);
    }

    const format = options.format === "jpeg" ? "jpeg" : "png";
    const quality = Math.max(30, Math.min(100, Math.round(options.quality ?? 75)));
    const maxWidth =
      typeof options.max_width === "number" &&
      options.max_width >= 160 &&
      options.max_width < target.bounds.width
        ? Math.round(options.max_width)
        : 0;
    const redactJson = JSON.stringify(options.redact_rects ?? []);

    const script = `
Add-Type -AssemblyName System.Drawing
$x = ${target.bounds.x}
$y = ${target.bounds.y}
$w = ${target.bounds.width}
$h = ${target.bounds.height}
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$gfx.CopyFromScreen($x, $y, 0, 0, $bmp.Size)
$redacts = '${redactJson.replace(/'/g, "''")}' | ConvertFrom-Json
$brush = [System.Drawing.Brushes]::Black
foreach ($r in $redacts) {
  $gfx.FillRectangle($brush, [int]($r.x - $x), [int]($r.y - $y), [int]$r.width, [int]$r.height)
}
$gfx.Dispose()
$outBmp = $bmp
if (${maxWidth} -gt 0 -and ${maxWidth} -lt $w) {
  $newW = ${maxWidth}
  $newH = [int][Math]::Round($h * ($newW / [double]$w))
  $resized = New-Object System.Drawing.Bitmap($newW, $newH)
  $rg = [System.Drawing.Graphics]::FromImage($resized)
  $rg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $rg.DrawImage($bmp, 0, 0, $newW, $newH)
  $rg.Dispose()
  $bmp.Dispose()
  $outBmp = $resized
}
$ms = New-Object System.IO.MemoryStream
if ('${format}' -eq 'jpeg') {
  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
  $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${quality})
  $outBmp.Save($ms, $codec, $encParams)
} else {
  $outBmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
}
$outW = $outBmp.Width
$outH = $outBmp.Height
$outBmp.Dispose()
$b64 = [Convert]::ToBase64String($ms.ToArray())
$ms.Dispose()
[PSCustomObject]@{ width = $outW; height = $outH; image_data = $b64 } | ConvertTo-Json -Compress
`;
    const raw = (await this.runPs(script, 12_000)).trim();
    const parsed = JSON.parse(raw) as { width: number; height: number; image_data: string };
    return {
      screenshot_id: `win_${randomUUID()}`,
      image_data: parsed.image_data,
      mime_type: format === "jpeg" ? "image/jpeg" : "image/png",
      width: parsed.width,
      height: parsed.height,
      display_id: target.id
    };
  }

  async getWindows(): Promise<WindowInfo[]> {
    const script = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class VantaWinEnum {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  public static List<Dictionary<string, object>> List() {
    var list = new List<Dictionary<string, object>>();
    var fg = GetForegroundWindow();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      RECT r;
      if (!GetWindowRect(hWnd, out r)) return true;
      int w = r.Right - r.Left;
      int h = r.Bottom - r.Top;
      if (w <= 0 || h <= 0) return true;
      uint pid = 0;
      GetWindowThreadProcessId(hWnd, out pid);
      string appName = "unknown";
      try { appName = Process.GetProcessById((int)pid).ProcessName; } catch {}
      list.Add(new Dictionary<string, object> {
        ["id"] = "hwnd:0x" + hWnd.ToInt64().ToString("x"),
        ["title"] = sb.ToString(),
        ["app_name"] = appName,
        ["pid"] = (int)pid,
        ["focused"] = hWnd == fg,
        ["minimized"] = IsIconic(hWnd),
        ["x"] = r.Left,
        ["y"] = r.Top,
        ["width"] = w,
        ["height"] = h
      });
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
@([VantaWinEnum]::List()) | ConvertTo-Json -Depth 4 -Compress
`;
    const [raw, displays] = await Promise.all([this.runPs(script, 8_000), this.getDisplays()]);
    if (!raw.trim()) return [];
    const items = JSON.parse(raw.trim()) as Array<{
      id: string;
      title: string;
      app_name: string;
      pid?: number;
      focused: boolean;
      minimized: boolean;
      x: number;
      y: number;
      width: number;
      height: number;
    }>;
    const rows = Array.isArray(items) ? items : [items];
    return rows.map((row) => {
      const cx = row.x + row.width / 2;
      const cy = row.y + row.height / 2;
      const matched = displays.find(
        (d) =>
          cx >= d.bounds.x &&
          cx < d.bounds.x + d.bounds.width &&
          cy >= d.bounds.y &&
          cy < d.bounds.y + d.bounds.height
      );
      return {
        id: row.id,
        title: row.title,
        app_name: row.app_name,
        pid: row.pid,
        focused: Boolean(row.focused),
        minimized: Boolean(row.minimized),
        bounds: { x: row.x, y: row.y, width: row.width, height: row.height },
        display_id: matched?.id ?? displays[0]?.id ?? "display-0"
      };
    });
  }

  async focusWindow(options: FocusWindowOptions): Promise<ActionResult> {
    const hex = options.window_id.replace(/^hwnd:/i, "");
    const numeric = Number.parseInt(hex, 16);
    if (!Number.isFinite(numeric)) {
      throw new DesktopRuntimeError(
        "INVALID_ARGUMENT",
        `Invalid Windows window_id '${options.window_id}'`,
        false
      );
    }
    const script = `
Add-Type @"
${WIN32_INPUT_CSHARP}
"@
$h = [IntPtr]${numeric}
[VantaWin32Input]::ShowWindow($h, 9) | Out-Null
[VantaWin32Input]::SetForegroundWindow($h) | Out-Null
`;
    await this.runPs(script, 5_000);
    return { completed: true, details: { window_id: options.window_id } };
  }

  async getAccessibilityTree(options: AccessibilityOptions = {}): Promise<AccessibilityNode[]> {
    const maxDepth = Math.max(1, Math.min(8, options.max_depth ?? 4));
    const script = `
Add-Type -AssemblyName UIAutomationClient
function Walk($el, $depth, $maxDepth) {
  if ($null -eq $el -or $depth -gt $maxDepth) { return $null }
  $r = $el.Current.BoundingRectangle
  $children = @()
  if ($depth -lt $maxDepth) {
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $child = $walker.GetFirstChild($el)
    $count = 0
    while ($null -ne $child -and $count -lt 40) {
      $node = Walk $child ($depth + 1) $maxDepth
      if ($null -ne $node) { $children += $node }
      $child = $walker.GetNextSibling($child)
      $count++
    }
  }
  return [PSCustomObject]@{
    id = "uia_" + ($el.GetRuntimeId() -join "_")
    role = $el.Current.ControlType.ProgrammaticName
    name = $el.Current.Name
    bounds = [PSCustomObject]@{
      x = if ([double]::IsInfinity($r.X) -or [double]::IsNaN($r.X)) { 0 } else { [int]$r.X }
      y = if ([double]::IsInfinity($r.Y) -or [double]::IsNaN($r.Y)) { 0 } else { [int]$r.Y }
      width = if ([double]::IsInfinity($r.Width) -or [double]::IsNaN($r.Width)) { 0 } else { [int]$r.Width }
      height = if ([double]::IsInfinity($r.Height) -or [double]::IsNaN($r.Height)) { 0 } else { [int]$r.Height }
    }
    children = $children
  }
}
$root = [System.Windows.Automation.AutomationElement]::FocusedElement
if ($null -eq $root) { $root = [System.Windows.Automation.AutomationElement]::RootElement }
$tree = Walk $root 0 ${maxDepth}
@($tree) | ConvertTo-Json -Depth 12 -Compress
`;
    try {
      const raw = (await this.runPs(script, 10_000)).trim();
      if (!raw) return [];
      const parsed = JSON.parse(raw) as AccessibilityNode | AccessibilityNode[];
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [];
    }
  }

  async click(options: ClickOptions): Promise<ActionResult> {
    const pt = await this.resolveDisplayOffset(options.x, options.y, options.display_id);
    const repeat = Math.max(1, Math.min(3, options.click_count ?? 1));
    const [downFlag, upFlag] =
      options.button === "right"
        ? [0x0008, 0x0010]
        : options.button === "middle"
          ? [0x0020, 0x0040]
          : [0x0002, 0x0004];
    const script = `
Add-Type @"
${WIN32_INPUT_CSHARP}
"@
[VantaWin32Input]::SetCursorPos(${pt.x}, ${pt.y}) | Out-Null
Start-Sleep -Milliseconds 25
for ($i = 0; $i -lt ${repeat}; $i++) {
  [VantaWin32Input]::MouseEvent(${downFlag}, 0)
  Start-Sleep -Milliseconds 20
  [VantaWin32Input]::MouseEvent(${upFlag}, 0)
  if ($i -lt ${repeat - 1}) { Start-Sleep -Milliseconds 50 }
}
`;
    await this.runPs(script, 6_000);
    return { completed: true, details: { x: pt.x, y: pt.y, display_id: options.display_id } };
  }

  async moveMouse(options: MoveMouseOptions): Promise<ActionResult> {
    const pt = await this.resolveDisplayOffset(options.x, options.y, options.display_id);
    const script = `
Add-Type @"
${WIN32_INPUT_CSHARP}
"@
[VantaWin32Input]::SetCursorPos(${pt.x}, ${pt.y}) | Out-Null
`;
    await this.runPs(script, 5_000);
    return { completed: true, details: { x: pt.x, y: pt.y, display_id: options.display_id } };
  }

  async typeText(options: TypeTextOptions): Promise<ActionResult> {
    const b64Text = Buffer.from(options.text, "utf8").toString("base64");
    const script = `
Add-Type @"
${WIN32_INPUT_CSHARP}
"@
$txt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Text}'))
[VantaWin32Input]::TypeUnicode($txt)
`;
    await this.runPs(script, 10_000);
    return { completed: true };
  }

  async pressKey(options: PressKeyOptions): Promise<ActionResult> {
    const vks = options.keys.map(mapKeyToWindowsVk);
    const downLines = vks.map((vk) => `[VantaWin32Input]::KeyVk(${vk}, $false)`).join("\n");
    const upLines = [...vks]
      .reverse()
      .map((vk) => `[VantaWin32Input]::KeyVk(${vk}, $true)`)
      .join("\n");
    const script = `
Add-Type @"
${WIN32_INPUT_CSHARP}
"@
${downLines}
Start-Sleep -Milliseconds 20
${upLines}
`;
    await this.runPs(script, 5_000);
    return { completed: true, details: { keys: options.keys } };
  }

  async scroll(options: ScrollOptions): Promise<ActionResult> {
    const steps = Math.max(1, Math.min(20, Math.round(Math.abs(options.amount) || 3)));
    const isHorizontal = options.direction === "left" || options.direction === "right";
    const flag = isHorizontal ? 0x01000 : 0x0800; // MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL
    const sign = options.direction === "up" || options.direction === "right" ? 1 : -1;
    const wheelDelta = (sign * steps * 120) >>> 0;
    let moveLine = "";
    if (typeof options.x === "number" && typeof options.y === "number") {
      const pt = await this.resolveDisplayOffset(options.x, options.y, options.display_id);
      moveLine = `[VantaWin32Input]::SetCursorPos(${pt.x}, ${pt.y}) | Out-Null\nStart-Sleep -Milliseconds 20`;
    }
    const script = `
Add-Type @"
${WIN32_INPUT_CSHARP}
"@
${moveLine}
[VantaWin32Input]::MouseEvent(${flag}, ${wheelDelta})
`;
    await this.runPs(script, 5_000);
    return { completed: true };
  }

  async drag(options: DragOptions): Promise<ActionResult> {
    const start = await this.resolveDisplayOffset(options.start_x, options.start_y, options.display_id);
    const end = await this.resolveDisplayOffset(options.end_x, options.end_y, options.display_id);
    const [downFlag, upFlag] =
      options.button === "right"
        ? [0x0008, 0x0010]
        : options.button === "middle"
          ? [0x0020, 0x0040]
          : [0x0002, 0x0004];
    const script = `
Add-Type @"
${WIN32_INPUT_CSHARP}
"@
[VantaWin32Input]::SetCursorPos(${start.x}, ${start.y}) | Out-Null
Start-Sleep -Milliseconds 30
[VantaWin32Input]::MouseEvent(${downFlag}, 0)
Start-Sleep -Milliseconds 40
[VantaWin32Input]::SetCursorPos(${end.x}, ${end.y}) | Out-Null
Start-Sleep -Milliseconds 40
[VantaWin32Input]::MouseEvent(${upFlag}, 0)
`;
    await this.runPs(script, 8_000);
    return { completed: true };
  }

  async launchApp(options: LaunchAppOptions): Promise<ActionResult> {
    const child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      detached: true,
      stdio: "ignore",
      windowsHide: false
    });
    child.unref();
    return {
      completed: true,
      details: { command: options.command, pid: child.pid }
    };
  }
}
