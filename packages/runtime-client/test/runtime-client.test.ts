import { afterEach, describe, expect, it } from "vitest";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import {
  DesktopRuntimeError,
  FakeDesktopRuntime,
  UdsDesktopRuntime,
  type RpcRequest,
  type RpcResponse
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempSocketPath(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "danzz-rt-test-"));
  tempDirs.push(dir);
  return path.join(dir, "runtime.sock");
}

function startMockUdsServer(
  socketPath: string,
  handler: (req: RpcRequest, socket: net.Socket) => RpcResponse | Promise<RpcResponse> | null
): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let nlIndex = buffer.indexOf("\n");
        while (nlIndex !== -1) {
          const line = buffer.slice(0, nlIndex).trim();
          buffer = buffer.slice(nlIndex + 1);
          nlIndex = buffer.indexOf("\n");
          if (!line) continue;
          const req = JSON.parse(line) as RpcRequest;
          Promise.resolve(handler(req, socket)).then((resp) => {
            if (resp && !socket.destroyed) {
              socket.write(`${JSON.stringify(resp)}\n`);
            }
          });
        }
      });
    });
    server.once("error", reject);
    server.listen(socketPath, () => resolve(server));
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("UdsDesktopRuntime", () => {
  it("completes JSON-RPC round-trips and maps Linux RPC shapes to DesktopRuntime", async () => {
    const socketPath = await makeTempSocketPath();
    const seenRequests: RpcRequest[] = [];

    const server = await startMockUdsServer(socketPath, (req) => {
      seenRequests.push(req);
      switch (req.method) {
        case "system.get_info":
          return {
            id: req.id,
            success: true,
            data: {
              platform: "linux",
              session_type: "wayland",
              desktop: "GNOME",
              session: "gnome_wayland",
              version: "0.1.0",
              capabilities: {
                screen_capture: true,
                mouse_input: true,
                keyboard_input: true,
                accessibility: true,
                window_management: false,
                multi_monitor: true,
                drag_and_drop: true
              }
            }
          };
        case "system.get_capabilities":
          return {
            id: req.id,
            success: true,
            data: {
              platform: "linux",
              session_type: "wayland",
              desktop: "GNOME",
              capabilities: {
                screen_capture: true,
                mouse_input: true,
                keyboard_input: true,
                accessibility: true,
                window_management: false,
                multi_monitor: true,
                drag_and_drop: true
              }
            }
          };
        case "screen.list_displays":
          return {
            id: req.id,
            success: true,
            data: [
              {
                id: "DP-1",
                name: "Primary",
                origin_x: -1920,
                origin_y: 0,
                width: 1920,
                height: 1080,
                scale_factor: 1.5,
                rotation: 0,
                is_primary: true
              }
            ]
          };
        case "computer.screenshot":
          return {
            id: req.id,
            success: true,
            data: {
              screenshot_id: "shot_1",
              image_data: "AQID",
              mime_type: "image/png",
              width: 1920,
              height: 1080,
              display_id: "DP-1"
            }
          };
        case "window.list":
          return {
            id: req.id,
            success: true,
            data: [
              {
                id: "win_1",
                title: "Terminal",
                app_name: "gnome-terminal",
                bounds: { x: 0, y: 0, width: 800, height: 600 },
                focused: true
              }
            ]
          };
        case "accessibility.get_tree":
          return {
            id: req.id,
            success: true,
            data: [
              {
                id: "el_1",
                role: "push-button",
                name: "Save",
                actions: ["invoke"]
              }
            ]
          };
        case "computer.click":
        case "computer.move_mouse":
        case "computer.type_text":
        case "computer.press_key":
        case "computer.scroll":
        case "computer.drag":
        case "window.focus":
        case "accessibility.click_element":
        case "process.launch":
          return {
            id: req.id,
            success: true,
            data: { completed: true, details: { method: req.method } }
          };
        default:
          return {
            id: req.id,
            success: false,
            error: { code: "INVALID_ARGUMENT", message: "unknown", retryable: false }
          };
      }
    });

    const client = new UdsDesktopRuntime({
      socketPath,
      timeoutMs: 2_000,
      correlationId: "corr_test"
    });

    try {
      const info = await client.initialize();
      expect(info.platform).toBe("linux");
      expect(info.desktop).toBe("GNOME");

      const caps = await client.getCapabilities();
      expect(caps.capabilities.screen_capture).toBe(true);
      expect(caps.capabilities.window_management).toBe(false);

      const displays = await client.getDisplays();
      expect(displays).toEqual([
        {
          id: "DP-1",
          name: "Primary",
          bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
          scale_factor: 1.5,
          primary: true,
          rotation: 0
        }
      ]);

      const shot = await client.captureScreen({ format: "png" });
      expect(shot.screenshot_id).toBe("shot_1");
      expect(shot.mime_type).toBe("image/png");

      const windows = await client.getWindows();
      expect(windows).toHaveLength(1);
      expect(windows[0]?.id).toBe("win_1");

      const tree = await client.getAccessibilityTree({ max_depth: 3 });
      expect(tree[0]?.name).toBe("Save");

      expect((await client.click({ x: 10, y: 20, button: "left" })).completed).toBe(true);
      expect((await client.moveMouse({ x: 50, y: 60 })).completed).toBe(true);
      expect((await client.typeText({ text: "hello" })).completed).toBe(true);
      expect((await client.pressKey({ keys: ["Control", "c"] })).completed).toBe(true);
      expect((await client.scroll({ direction: "down", amount: 3 })).completed).toBe(true);
      expect(
        (await client.drag({ start_x: 1, start_y: 2, end_x: 100, end_y: 200 })).completed
      ).toBe(true);
      expect((await client.focusWindow({ window_id: "win_1" })).completed).toBe(true);
      expect(
        (await client.clickElement({ element_id: "el_1", action: "invoke" })).completed
      ).toBe(true);
      expect((await client.launchApp({ command: "gedit" })).completed).toBe(true);

      expect(seenRequests[0]?.timeout_ms).toBe(2_000);
      expect(seenRequests[0]?.correlation_id).toBe("corr_test");
      expect(seenRequests.map((r) => r.method)).toEqual([
        "system.get_info",
        "system.get_capabilities",
        "screen.list_displays",
        "computer.screenshot",
        "window.list",
        "accessibility.get_tree",
        "computer.click",
        "computer.move_mouse",
        "computer.type_text",
        "computer.press_key",
        "computer.scroll",
        "computer.drag",
        "window.focus",
        "accessibility.click_element",
        "process.launch"
      ]);
    } finally {
      await client.shutdown();
      await closeServer(server);
    }
  });

  it("enforces per-call timeout and throws DesktopRuntimeError(TIMEOUT)", async () => {
    const socketPath = await makeTempSocketPath();
    const server = await startMockUdsServer(socketPath, () => {
      // Never reply so client timeout triggers.
      return null;
    });

    const client = new UdsDesktopRuntime({ socketPath, timeoutMs: 80 });

    try {
      await expect(client.getCapabilities()).rejects.toMatchObject({
        name: "DesktopRuntimeError",
        code: "TIMEOUT",
        retryable: true
      });
    } finally {
      await client.shutdown();
      await closeServer(server);
    }
  });

  it("propagates structured CAPABILITY_UNAVAILABLE and OUT_OF_BOUNDS errors", async () => {
    const socketPath = await makeTempSocketPath();
    const server = await startMockUdsServer(socketPath, (req) => {
      if (req.method === "window.list") {
        return {
          id: req.id,
          success: false,
          error: {
            code: "CAPABILITY_UNAVAILABLE",
            message: "window_management disabled on GNOME Wayland",
            retryable: false
          }
        };
      }
      return {
        id: req.id,
        success: false,
        error: {
          code: "OUT_OF_BOUNDS",
          message: "point outside display",
          retryable: false
        }
      };
    });

    const client = new UdsDesktopRuntime({ socketPath, timeoutMs: 1_000 });

    try {
      await expect(client.getWindows()).rejects.toMatchObject({
        name: "DesktopRuntimeError",
        code: "CAPABILITY_UNAVAILABLE",
        retryable: false
      });

      await expect(client.click({ x: 99999, y: 99999 })).rejects.toMatchObject({
        name: "DesktopRuntimeError",
        code: "OUT_OF_BOUNDS",
        retryable: false
      });
    } finally {
      await client.shutdown();
      await closeServer(server);
    }
  });

  it("throws RUNTIME_DISCONNECTED when socket does not exist", async () => {
    const socketPath = await makeTempSocketPath();
    const client = new UdsDesktopRuntime({ socketPath, timeoutMs: 500 });

    await expect(client.initialize()).rejects.toBeInstanceOf(DesktopRuntimeError);
    await expect(client.initialize()).rejects.toMatchObject({
      code: "RUNTIME_DISCONNECTED"
    });
    await client.shutdown();
  });

  it("invokes autoSpawn hook when socket is missing and connects once available", async () => {
    const socketPath = await makeTempSocketPath();
    let server: net.Server | undefined;
    let spawned = 0;

    const client = new UdsDesktopRuntime({
      socketPath,
      timeoutMs: 2_000,
      autoSpawn: async () => {
        spawned += 1;
        server = await startMockUdsServer(socketPath, (req) => ({
          id: req.id,
          success: true,
          data: {
            platform: "linux",
            session_type: "wayland",
            desktop: "GNOME",
            version: "0.1.0",
            capabilities: {
              screen_capture: true,
              mouse_input: true,
              keyboard_input: true,
              accessibility: true,
              window_management: true,
              multi_monitor: true,
              drag_and_drop: true
            }
          }
        }));
      }
    });

    try {
      const info = await client.initialize();
      expect(spawned).toBe(1);
      expect(info.desktop).toBe("GNOME");
    } finally {
      await client.shutdown();
      if (server) {
        await closeServer(server);
      }
    }
  });
});

describe("FakeDesktopRuntime", () => {
  it("implements DesktopRuntime deterministically, records calls, and enforces capabilities", async () => {
    const fake = new FakeDesktopRuntime({
      capabilities: { window_management: false },
      screenshotGenerator: (_opts, index) => ({
        screenshot_id: `custom_${index}`,
        image_data: Buffer.from(`frame-${index}`).toString("base64"),
        mime_type: "image/png",
        width: 1280,
        height: 720,
        display_id: "DP-1"
      })
    });

    const info = await fake.initialize();
    expect(info.platform).toBe("linux");

    const shot1 = await fake.captureScreen();
    expect(shot1.screenshot_id).toBe("custom_1");

    await expect(fake.getWindows()).rejects.toMatchObject({
      name: "DesktopRuntimeError",
      code: "CAPABILITY_UNAVAILABLE"
    });

    await fake.click({ x: 100, y: 200 });
    await fake.typeText({ text: "abc" });
    expect(fake.getCallHistory().map((c) => c.method)).toEqual([
      "initialize",
      "captureScreen",
      "getWindows",
      "click",
      "typeText"
    ]);

    await fake.shutdown();
  });
});
