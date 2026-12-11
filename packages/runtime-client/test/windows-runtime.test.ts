import { describe, expect, it } from "vitest";
import {
  WindowsDesktopRuntime,
  mapKeyToWindowsVk,
  type PowerShellRunner
} from "../src/windows-desktop-runtime.js";

describe("WindowsDesktopRuntime", () => {
  it("maps standard key names and alphanumeric characters to Win32 virtual key codes", () => {
    expect(mapKeyToWindowsVk("ctrl")).toBe(0x11);
    expect(mapKeyToWindowsVk("enter")).toBe(0x0d);
    expect(mapKeyToWindowsVk("win")).toBe(0x5b);
    expect(mapKeyToWindowsVk("f5")).toBe(0x74);
    expect(mapKeyToWindowsVk("s")).toBe(0x53);
    expect(mapKeyToWindowsVk("9")).toBe(0x39);
    expect(() => mapKeyToWindowsVk("NonExistentKey")).toThrow(/Unsupported Windows key/);
  });

  it("queries displays, captures screenshots with redaction/resize, and translates display-local clicks", async () => {
    const scripts: string[] = [];
    const fakeRunner: PowerShellRunner = async (script) => {
      scripts.push(script);
      if (script.includes("AllScreens")) {
        return JSON.stringify([
          {
            id: "display-0",
            name: "\\\\.\\DISPLAY1",
            bounds: { x: 0, y: 0, width: 1920, height: 1080 },
            scale_factor: 1,
            primary: true
          },
          {
            id: "display-1",
            name: "\\\\.\\DISPLAY2",
            bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
            scale_factor: 1,
            primary: false
          }
        ]);
      }
      if (script.includes("CopyFromScreen")) {
        return JSON.stringify({
          width: 1280,
          height: 720,
          image_data: "iVBORw0KGgo="
        });
      }
      if (script.includes("VantaWinEnum")) {
        return JSON.stringify([
          {
            id: "hwnd:0x10a0",
            title: "Notepad",
            app_name: "notepad",
            pid: 4242,
            focused: true,
            minimized: false,
            x: 2020,
            y: 120,
            width: 800,
            height: 600
          }
        ]);
      }
      if (script.includes("Write-Output 'ok'")) {
        return "ok\n";
      }
      return "";
    };

    const rt = new WindowsDesktopRuntime({ execPowerShell: fakeRunner });
    const caps = await rt.getCapabilities();
    expect(caps.platform).toBe("windows");
    expect(caps.session_type).toBe("win32");
    expect(caps.capabilities.screen_capture).toBe(true);
    expect(caps.capabilities.accessibility).toBe(true);
    expect(caps.capabilities.window_management).toBe(true);

    const ping = await rt.ping();
    expect(ping.ok).toBe(true);

    const displays = await rt.getDisplays();
    expect(displays).toHaveLength(2);
    expect(displays[1]?.id).toBe("display-1");

    const shot = await rt.captureScreen({
      display_id: "display-1",
      format: "jpeg",
      quality: 80,
      max_width: 1280,
      redact_rects: [{ x: 2000, y: 100, width: 300, height: 200 }]
    });
    expect(shot.mime_type).toBe("image/jpeg");
    expect(shot.display_id).toBe("display-1");
    expect(shot.width).toBe(1280);

    const windows = await rt.getWindows();
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({
      id: "hwnd:0x10a0",
      app_name: "notepad",
      focused: true,
      display_id: "display-1"
    });

    const clickRes = await rt.click({ x: 100, y: 50, display_id: "display-1" });
    expect(clickRes.completed).toBe(true);
    expect(clickRes.details).toMatchObject({ x: 2020, y: 50, display_id: "display-1" });
    expect(scripts.at(-1)).toContain("SetCursorPos(2020, 50)");

    await rt.focusWindow({ window_id: "hwnd:0x10a0" });
    expect(scripts.at(-1)).toContain("SetForegroundWindow");

    await rt.typeText({ text: "Hello Vanta!" });
    expect(scripts.at(-1)).toContain(Buffer.from("Hello Vanta!", "utf8").toString("base64"));

    await rt.pressKey({ keys: ["ctrl", "s"] });
    expect(scripts.at(-1)).toContain("KeyVk(17, $false)");
    expect(scripts.at(-1)).toContain("KeyVk(83, $false)");
  });
});
