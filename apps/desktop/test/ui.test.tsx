import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn()
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  url: string;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.();
    });
  }

  close(): void {
    this.onclose?.();
  }
}

describe("Danzz Computer Workbench UI", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    localStorage.clear();
    sessionStorage.clear();
    sessionStorage.setItem("danzz_auth_token", "test-token-123");
    document.documentElement.dataset.theme = "light";
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket);
    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        writable: true,
        value: vi.fn(() => "blob:mock-screenshot")
      });
    } else {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-screenshot");
    }
    if (typeof URL.revokeObjectURL !== "function") {
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        writable: true,
        value: vi.fn()
      });
    } else {
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    }
  });

  it("renders loading, empty, and error states with explicit cause and next action", async () => {
    let resolveTasks!: (value: Response) => void;
    const pendingTasks = new Promise<Response>((resolve) => {
      resolveTasks = resolve;
    });

    const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/tasks") {
        return pendingTasks;
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [] }));
      }
      if (path === "/api/v1/settings") {
        return Promise.resolve(jsonResponse({ has_api_key: false }));
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);
    expect(screen.getByText(/Loading active tasks/i)).toBeInTheDocument();

    resolveTasks(jsonResponse({ tasks: [] }));
    await waitFor(() => {
      expect(
        screen.getByText(/No tasks recorded yet\. Enter a task prompt above to begin\./i)
      ).toBeInTheDocument();
    });

    // Trigger an error state in Activity view and confirm cause + retry action appear
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/tasks")) {
        return Promise.resolve(
          jsonResponse(
            { error: { code: "RUNTIME_DISCONNECTED", message: "Agent server unreachable", retryable: true } },
            503
          )
        );
      }
      if (url.includes("/api/v1/audit")) {
        return Promise.resolve(jsonResponse({ logs: [] }));
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Activity" }));

    await waitFor(() => {
      expect(screen.getByText(/Agent server unreachable/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Retry/i })).toBeInTheDocument();
    });
  });

  it("creates a task via POST /api/v1/tasks and cancels it via Stop Task", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (path === "/api/v1/tasks" && method === "GET") {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [] }));
      }
      if (path === "/api/v1/settings") {
        return Promise.resolve(jsonResponse({ has_api_key: true }));
      }
      if (path === "/api/v1/tasks" && method === "POST") {
        return Promise.resolve(
          jsonResponse(
            {
              task_id: "task-1",
              id: "task-1",
              prompt: "Open terminal and check uptime",
              mode: "desktop",
              status: "running",
              approval_mode: "risk_based",
              max_steps: 12,
              step_count: 1,
              result_json: null,
              error_code: null,
              error_message: null,
              created_at: "2026-12-08T03:00:00.000Z",
              updated_at: "2026-12-08T03:00:00.000Z",
              completed_at: null
            },
            201
          )
        );
      }
      if (path === "/api/v1/tasks/task-1/cancel" && method === "POST") {
        return Promise.resolve(
          jsonResponse({
            task_id: "task-1",
            id: "task-1",
            prompt: "Open terminal and check uptime",
            mode: "desktop",
            status: "cancelled",
            approval_mode: "risk_based",
            max_steps: 12,
            step_count: 1,
            result_json: null,
            error_code: "CANCELLED",
            error_message: "Stopped by operator",
            created_at: "2026-12-08T03:00:00.000Z",
            updated_at: "2026-12-08T03:00:05.000Z",
            completed_at: "2026-12-08T03:00:05.000Z"
          })
        );
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, "writeText");
    render(<App />);

    const promptInput = await screen.findByLabelText(/Task prompt/i);
    await user.type(promptInput, "Open terminal and check uptime");
    await user.click(screen.getByRole("button", { name: "Run Task" }));

    await waitFor(() => {
      expect(screen.getByText(/running/i)).toBeInTheDocument();
    });

    const stopBtn = screen.getByRole("button", { name: "Stop Task" });
    expect(stopBtn).toBeEnabled();
    await user.click(stopBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/v1\/tasks\/task-1\/cancel$/),
        expect.objectContaining({ method: "POST" })
      );
      expect(screen.getByText("cancelled")).toBeInTheDocument();
    });
  });

  it("captures screenshot, opens AT-SPI/OCR inspector, and closes it on Escape", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (path === "/api/v1/tasks") {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [] }));
      }
      if (path === "/api/v1/settings") {
        return Promise.resolve(jsonResponse({ has_api_key: true }));
      }
      if (path === "/api/v1/screenshots" && method === "POST") {
        return Promise.resolve(
          jsonResponse(
            {
              screenshot_id: "shot-1",
              image_data: "AQID",
              mime_type: "image/png",
              width: 1280,
              height: 720,
              display_id: "DP-1"
            },
            201
          )
        );
      }
      if (path === "/api/v1/actions" && method === "POST") {
        return Promise.resolve(
          jsonResponse({
            success: true,
            data: [
              {
                id: "node-1",
                role: "button",
                name: "Submit",
                actions: ["invoke"]
              }
            ],
            metadata: {
              request_id: "req-1",
              duration_ms: 4,
              platform: "linux",
              timestamp: "2026-12-08T03:00:00.000Z"
            }
          })
        );
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, "writeText");
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Capture Screen" }));
    await waitFor(() => {
      expect(screen.getByAltText(/Desktop capture 1280 by 720/i)).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Inspect AT-SPI \/ OCR/i }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(dialog).getByText(/button "Submit"/i)).toBeInTheDocument();
    });

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("displays exact bound arguments on the Approval card, approves via POST /approvals/:id, and closes inspection dialog on Escape", async () => {
    const pendingApproval = {
      id: "appr-99",
      request_id: "req-99",
      task_id: "task-1",
      tool_name: "shell.execute",
      args_json: JSON.stringify({ command: "uname -a" }),
      args_hash: "sha256-deadbeef",
      reason: "Shell execution requires operator approval",
      status: "pending",
      created_at: "2026-12-08T03:00:00.000Z",
      expires_at: "2026-12-08T03:02:00.000Z",
      resolved_at: null,
      consumed_at: null
    };

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (path === "/api/v1/tasks") {
        return Promise.resolve(
          jsonResponse({
            tasks: [
              {
                id: "task-1",
                prompt: "Inspect kernel version",
                mode: "desktop",
                status: "waiting_approval",
                approval_mode: "risk_based",
                max_steps: 10,
                step_count: 1,
                result_json: null,
                error_code: null,
                error_message: null,
                created_at: "2026-12-08T03:00:00.000Z",
                updated_at: "2026-12-08T03:00:00.000Z",
                completed_at: null
              }
            ]
          })
        );
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [pendingApproval] }));
      }
      if (path === "/api/v1/settings") {
        return Promise.resolve(jsonResponse({ has_api_key: true }));
      }
      if (path === "/api/v1/approvals/appr-99" && method === "POST") {
        return Promise.resolve(
          jsonResponse({ ...pendingApproval, status: "approved", resolved_at: "2026-12-08T03:00:10.000Z" })
        );
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, "writeText");
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("shell.execute")).toBeInTheDocument();
      expect(screen.getByText(/uname -a/)).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Inspect Arguments/i }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/sha256-deadbeef/)).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/v1\/approvals\/appr-99$/),
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ approved: true, args: { command: "uname -a" } })
        })
      );
    });
  });

  it("navigates across all 4 tabs and toggles Light/Dark theme cleanly", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/tasks")) {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      if (url.includes("/api/v1/approvals")) {
        return Promise.resolve(jsonResponse({ approvals: [] }));
      }
      if (url.includes("/api/v1/audit")) {
        return Promise.resolve(jsonResponse({ logs: [] }));
      }
      if (url.includes("/api/v1/system/capabilities")) {
        return Promise.resolve(
          jsonResponse({
            platform: "linux",
            session_type: "wayland",
            desktop: "GNOME",
            capabilities: {
              screen_capture: true,
              mouse_input: true,
              keyboard_input: true,
              accessibility: true,
              window_management: true,
              multi_monitor: true,
              drag_and_drop: true
            }
          })
        );
      }
      if (url.includes("/api/v1/system/info")) {
        return Promise.resolve(
          jsonResponse({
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
          })
        );
      }
      if (url.includes("/api/v1/displays")) {
        return Promise.resolve(jsonResponse({ displays: [] }));
      }
      if (url.includes("/api/v1/tools")) {
        return Promise.resolve(jsonResponse({ tools: [] }));
      }
      if (url.includes("/api/v1/settings")) {
        return Promise.resolve(
          jsonResponse({
            base_url: "https://api.openai.com/v1",
            model: "gpt-4o",
            approval_mode: "risk_based",
            theme: "light",
            has_api_key: true
          })
        );
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, "writeText");
    render(<App />);

    await user.click(screen.getByRole("button", { name: "Activity" }));
    expect(await screen.findByRole("heading", { name: /Task History/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Tools" }));
    expect(await screen.findByRole("heading", { name: /Runtime Capabilities/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "LLM" }));
    expect(await screen.findByRole("heading", { name: /Detected Local Providers/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: /Operator Preferences/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Workbench" }));
    expect(await screen.findByLabelText(/Task prompt/i)).toBeInTheDocument();

    const themeToggle = screen.getByRole("button", { name: /Theme:/i });
    await user.click(themeToggle);
    expect(document.documentElement.dataset.theme).toBe("dark");
    await user.click(themeToggle);
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("saves Settings via PUT /settings, triggers provider probe, and never echoes raw api_key", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (path === "/api/v1/tasks") {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [] }));
      }
      if (path === "/api/v1/settings" && method === "GET") {
        return Promise.resolve(
          jsonResponse({
            base_url: "https://api.openai.com/v1",
            model: "gpt-4o-mini",
            approval_mode: "risk_based",
            has_api_key: true
          })
        );
      }
      if (path === "/api/v1/settings" && method === "PUT") {
        return Promise.resolve(
          jsonResponse({
            base_url: "http://127.0.0.1:11434/v1",
            model: "qwen2.5-vl",
            approval_mode: "always_ask",
            has_api_key: true
          })
        );
      }
      if (path === "/api/v1/settings/provider/probe" && method === "POST") {
        return Promise.resolve(
          jsonResponse({
            base_url: "http://127.0.0.1:11434/v1",
            reachable: true,
            models: [
              {
                id: "qwen2.5-vl",
                name: "qwen2.5-vl",
                capabilities: {
                  supports_vision: true,
                  supports_tools: true,
                  supports_streaming: true,
                  max_context_tokens: 32768,
                  supported_image_formats: ["png", "jpeg"]
                }
              }
            ]
          })
        );
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, "writeText");
    render(<App />);

    await user.click(screen.getByRole("button", { name: "LLM" }));

    const apiKeyInput = (await screen.findByLabelText(/API Key/i)) as HTMLInputElement;
    expect(apiKeyInput.value).toBe("");
    expect(screen.getByText(/Saved in OS keyring/i)).toBeInTheDocument();

    const baseUrlInput = screen.getByLabelText(/Base URL/i);
    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, "http://127.0.0.1:11434/v1");

    const modelInput = screen.getByLabelText(/Model/i);
    await user.clear(modelInput);
    await user.type(modelInput, "qwen2.5-vl");

    await user.click(screen.getByRole("button", { name: "Save Provider" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/v1\/settings$/),
        expect.objectContaining({ method: "PUT" })
      );
    });

    await user.click(screen.getByRole("button", { name: "List Models" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/v1\/settings\/provider\/probe$/),
        expect.objectContaining({ method: "POST" })
      );
      expect(screen.getByText(/qwen2\.5-vl/)).toBeInTheDocument();
    });
  });

  it("omits args when approving redacted sensitive actions and displays a redaction note", async () => {
    const redactedApproval = {
      id: "appr-secret",
      request_id: "req-secret",
      task_id: "task-secret",
      tool_name: "computer.type_text",
      args_json: JSON.stringify({ text: "[REDACTED]", sensitive: true }),
      args_hash: "sha256-sensitive-hash",
      reason: "Sensitive text entry requires operator approval",
      status: "pending",
      created_at: "2026-12-08T03:00:00.000Z",
      expires_at: "2026-12-08T03:02:00.000Z",
      resolved_at: null,
      consumed_at: null
    };

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (path === "/api/v1/tasks") {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [redactedApproval] }));
      }
      if (path === "/api/v1/settings") {
        return Promise.resolve(jsonResponse({ has_api_key: true }));
      }
      if (path === "/api/v1/approvals/appr-secret" && method === "POST") {
        return Promise.resolve(
          jsonResponse({ ...redactedApproval, status: "approved", resolved_at: "2026-12-08T03:00:10.000Z" })
        );
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, "writeText");
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("computer.type_text")).toBeInTheDocument();
      expect(screen.getByText(/Sensitive arguments are redacted/i)).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/v1\/approvals\/appr-secret$/),
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ approved: true })
        })
      );
    });
  });

  it("processes batched WebSocket events without dropping intermediate events, skips historical screenshot re-fetch on tab switch, and handles 404 expired screenshots", async () => {
    let screenshotFetchCount = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/tasks") {
        return Promise.resolve(
          jsonResponse({
            tasks: [
              {
                id: "task-batch",
                prompt: "Run batched workflow",
                mode: "desktop",
                status: "running",
                approval_mode: "risk_based",
                max_steps: 10,
                step_count: 1,
                result_json: null,
                error_code: null,
                error_message: null,
                created_at: "2026-12-08T03:00:00.000Z",
                updated_at: "2026-12-08T03:00:00.000Z",
                completed_at: null
              }
            ]
          })
        );
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [] }));
      }
      if (path === "/api/v1/settings") {
        return Promise.resolve(jsonResponse({ has_api_key: true }));
      }
      if (path === "/api/v1/screenshots/shot-batch-1") {
        screenshotFetchCount += 1;
        return Promise.resolve(
          jsonResponse({
            screenshot_id: "shot-batch-1",
            image_data: "AQID",
            mime_type: "image/png",
            width: 800,
            height: 600,
            display_id: "DP-1",
            image_hash: "hash-1",
            created_at: "2026-12-08T03:00:01.000Z",
            expires_at: "2026-12-08T03:05:01.000Z"
          })
        );
      }
      if (path === "/api/v1/screenshots/shot-expired-404") {
        return Promise.resolve(
          jsonResponse(
            { error: { code: "NOT_FOUND", message: "Screenshot expired", retryable: false } },
            404
          )
        );
      }
      if (path === "/api/v1/audit") {
        return Promise.resolve(jsonResponse({ logs: [] }));
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, "writeText");
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Run batched workflow")).toBeInTheDocument();
      expect(MockWebSocket.instances.length).toBeGreaterThan(0);
    });

    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          event: "approval.required",
          timestamp: "2026-12-08T03:00:01.000Z",
          data: {
            task_id: "task-batch",
            approval_id: "appr-batch-1",
            tool: "shell.execute",
            arguments: { command: "ls" },
            args_hash: "hash-ls",
            reason: "Check directory",
            expires_at: "2026-12-08T03:02:00.000Z"
          }
        })
      });
      ws.onmessage?.({
        data: JSON.stringify({
          event: "desktop.screenshot",
          timestamp: "2026-12-08T03:00:02.000Z",
          data: {
            task_id: "task-batch",
            screenshot_id: "shot-batch-1"
          }
        })
      });
      ws.onmessage?.({
        data: JSON.stringify({
          event: "task.completed",
          timestamp: "2026-12-08T03:00:03.000Z",
          data: {
            task_id: "task-batch",
            result: { ok: true }
          }
        })
      });
    });

    await waitFor(() => {
      expect(screen.getByText("shell.execute")).toBeInTheDocument();
      expect(screen.getByAltText(/Desktop capture 800 by 600/i)).toBeInTheDocument();
      expect(screen.getByText("completed")).toBeInTheDocument();
    });
    expect(screenshotFetchCount).toBe(1);

    // Switch away to Activity and back to Workbench; old screenshot must not be re-fetched.
    await user.click(screen.getByRole("button", { name: "Activity" }));
    expect(await screen.findByRole("heading", { name: /Task History/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Workbench" }));
    expect(await screen.findByText("Run batched workflow")).toBeInTheDocument();
    expect(screenshotFetchCount).toBe(1);

    // Incoming expired screenshot (404) shows an informative state instead of crashing.
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          event: "desktop.screenshot",
          timestamp: "2026-12-08T03:00:04.000Z",
          data: {
            task_id: "task-batch",
            screenshot_id: "shot-expired-404"
          }
        })
      });
    });

    await waitFor(() => {
      expect(
        screen.getByText(/Screenshot expired from ephemeral memory/i)
      ).toBeInTheDocument();
    });
  });

  it("applies server-stored dark theme on fresh sessions when localStorage has no theme override", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/tasks") {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [] }));
      }
      if (path === "/api/v1/settings") {
        return Promise.resolve(
          jsonResponse({
            base_url: "https://api.openai.com/v1",
            model: "gpt-4o",
            approval_mode: "risk_based",
            theme: "dark",
            has_api_key: true
          })
        );
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(screen.getByRole("button", { name: /Theme: Dark/i })).toBeInTheDocument();
    });
  });

  it("traps Tab and Shift+Tab keyboard focus inside DialogModal", async () => {
    const pendingApproval = {
      id: "appr-trap",
      request_id: "req-trap",
      task_id: "task-trap",
      tool_name: "shell.execute",
      args_json: JSON.stringify({ command: "echo hi" }),
      args_hash: "sha256-trap",
      reason: "Focus trap check",
      status: "pending",
      created_at: "2026-12-08T03:00:00.000Z",
      expires_at: "2026-12-08T03:02:00.000Z",
      resolved_at: null,
      consumed_at: null
    };

    const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/tasks") {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [pendingApproval] }));
      }
      if (path === "/api/v1/settings") {
        return Promise.resolve(jsonResponse({ has_api_key: true }));
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, "writeText");
    render(<App />);

    const inspectBtn = await screen.findByRole("button", { name: /Inspect Arguments/i });
    await user.click(inspectBtn);

    const dialog = await screen.findByRole("dialog");
    const closeBtn = within(dialog).getByRole("button", { name: "Close" });
    const approveBtn = within(dialog).getByRole("button", { name: "Approve" });
    const denyBtn = within(dialog).getByRole("button", { name: "Deny" });

    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from first element wraps to last element inside the modal.
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(denyBtn);
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Tab from last element wraps back to first element inside the modal.
    await user.tab();
    expect(document.activeElement).toBe(closeBtn);

    // Tab through middle elements stays strictly inside the modal.
    await user.tab();
    expect(document.activeElement).toBe(approveBtn);
    await user.tab();
    expect(document.activeElement).toBe(denyBtn);
    await user.tab();
    expect(document.activeElement).toBe(closeBtn);
  });

  it("invokes get_gateway_bootstrap when running inside Tauri and surfaces token warnings", async () => {
    sessionStorage.clear();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    invokeMock.mockResolvedValueOnce({
      base_url: "http://127.0.0.1:17890",
      ws_url: "ws://127.0.0.1:17890",
      token: "tauri-boot-token-xyz",
      token_warning: null
    });

    const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/tasks") {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [] }));
      }
      if (path === "/api/v1/settings") {
        return Promise.resolve(jsonResponse({ has_api_key: true }));
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const { unmount } = render(<App />);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("get_gateway_bootstrap");
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:17890/api/v1/tasks?limit=25",
        expect.objectContaining({
          headers: expect.any(Headers)
        })
      );
    });

    const tasksCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes("/api/v1/tasks")
    );
    const headers = tasksCall?.[1]?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer tauri-boot-token-xyz");

    unmount();
    sessionStorage.clear();
    invokeMock.mockResolvedValueOnce({
      base_url: "http://127.0.0.1:17890",
      ws_url: "ws://127.0.0.1:17890",
      token: null,
      token_warning: "Refusing auth.token with overly permissive mode 0644; expected 0600."
    });

    render(<App />);
    await waitFor(() => {
      expect(
        screen.getByText(/Refusing auth\.token with overly permissive mode 0644/i)
      ).toBeInTheDocument();
    });
  });

  it("explains Window Management unavailability in Tools and supports Tailscale Connect + snippet copy in Connect", async () => {
    let tsState: "not_installed" | "stopped" | "connected" = "not_installed";
    let serveEnabled = false;

    const buildRemoteAccess = () => ({
      local_url: "http://127.0.0.1:17890",
      port: 17890,
      username: "alice",
      mcp_entry_path: "/opt/vanta/apps/mcp-server/dist/index.js",
      node_path: "/home/alice/.local/bin/node",
      llm_configured: false,
      stale_binaries: ["danzz-runtime-linux"],
      tailscale: {
        installed: tsState !== "not_installed",
        state: tsState,
        backend_state:
          tsState === "connected"
            ? "Running"
            : tsState === "stopped"
              ? "Stopped"
              : null,
        version: tsState === "not_installed" ? null : "1.104.7",
        hostname: "fedora",
        dns_name: tsState === "not_installed" ? null : "workstation.tail0000.ts.net",
        ipv4: tsState === "not_installed" ? null : "100.64.0.10",
        auth_url: null,
        serve_enabled: serveEnabled,
        serve_url: serveEnabled ? "https://workstation.tail0000.ts.net" : null,
        download_url: "https://tailscale.com/download/linux",
        install_command: "curl -fsSL https://tailscale.com/install.sh | sh",
        error: null
      }
    });

    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/tasks") {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      if (path === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [] }));
      }
      if (path === "/api/v1/settings") {
        return Promise.resolve(jsonResponse({ has_api_key: true }));
      }
      if (path === "/api/v1/system/info") {
        return Promise.resolve(
          jsonResponse({ platform: "linux", desktop: "gnome", version: "0.1.0" })
        );
      }
      if (path === "/api/v1/system/capabilities") {
        return Promise.resolve(
          jsonResponse({
            session_type: "wayland",
            desktop: "gnome",
            capabilities: {
              screen_capture: true,
              mouse_input: true,
              keyboard_input: true,
              accessibility: true,
              window_management: false,
              multi_monitor: true,
              drag_and_drop: true
            }
          })
        );
      }
      if (path === "/api/v1/displays") {
        return Promise.resolve(
          jsonResponse({
            displays: [
              {
                id: "eDP-1",
                name: "Built-in",
                bounds: { x: 0, y: 0, width: 1920, height: 1080 },
                scale_factor: 1,
                primary: true
              },
              {
                id: "HDMI-5",
                name: "External",
                bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
                scale_factor: 1,
                primary: false
              }
            ]
          })
        );
      }
      if (path === "/api/v1/tools") {
        return Promise.resolve(
          jsonResponse({
            tools: [
              { name: "computer.click", riskTier: "interact", schema: { type: "object" } },
              { name: "computer.press_key", riskTier: "interact", schema: { type: "object" } },
              { name: "computer.screenshot", riskTier: "observe", schema: { type: "object" } }
            ]
          })
        );
      }
      if (path === "/api/v1/remote-access") {
        return Promise.resolve(jsonResponse(buildRemoteAccess()));
      }
      if (path === "/api/v1/remote-access/tailscale/connect") {
        tsState = "connected";
        return Promise.resolve(
          jsonResponse({
            remote_access: buildRemoteAccess(),
            action_message: "Tailscale connected (workstation.tail0000.ts.net).",
            auth_url: null
          })
        );
      }
      if (path === "/api/v1/remote-access/tailscale/serve") {
        serveEnabled = true;
        return Promise.resolve(
          jsonResponse({
            remote_access: buildRemoteAccess(),
            action_message: "Private Tailnet HTTPS proxy enabled."
          })
        );
      }
      if (path === "/api/v1/remote-access/tailscale/disconnect") {
        tsState = "stopped";
        serveEnabled = false;
        return Promise.resolve(
          jsonResponse({
            remote_access: buildRemoteAccess(),
            action_message: "Tailscale disconnected."
          })
        );
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const clipboardWrite = vi.spyOn(navigator.clipboard, "writeText");
    render(<App />);

    // 1. Check Tools tab Wayland Window Management explanation.
    await user.click(screen.getByRole("button", { name: "Tools" }));
    await waitFor(() => {
      expect(
        screen.getByText(/Window Management is Unavailable on GNOME Wayland by design/i)
      ).toBeInTheDocument();
    });

    // 2. Check Connect tab when Tailscale is not_installed.
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => {
      expect(screen.getByText(/Tailscale: Not Installed/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /Download Tailscale/i })).toBeInTheDocument();
    expect(
      screen.getByText(/curl -fsSL https:\/\/tailscale\.com\/install\.sh \| sh/i)
    ).toBeInTheDocument();

    // 3. Switch backend state to stopped, refresh, and connect Tailscale.
    tsState = "stopped";
    await user.click(screen.getByRole("button", { name: /Refresh Status/i }));
    await waitFor(() => {
      expect(screen.getByText(/Tailscale: Stopped/i)).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Connect Tailscale/i }));
    await waitFor(() => {
      expect(screen.getByText(/Tailscale: Connected/i)).toBeInTheDocument();
    });

    // 4. Verify token redaction by default, opt-in toggle, Enable Serve, and Copy feedback.
    expect(screen.queryByText(/test-token-123/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: /Include live bearer token/i }));
    expect(screen.getAllByText(/test-token-123/).length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: /Enable Remote HTTPS Proxy/i }));
    await waitFor(() => {
      expect(screen.getByText(/HTTPS Proxy: Active/i)).toBeInTheDocument();
      expect(
        screen.getAllByText(/https:\/\/workstation\.tail0000\.ts\.net\/api\/v1/i).length
      ).toBeGreaterThan(0);
    });

    await user.click(screen.getByRole("button", { name: /Copy AI Agent Prompt \/ API Info/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    });
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    const copiedPrompt = String(clipboardWrite.mock.calls[0]?.[0] ?? "");
    expect(copiedPrompt).toContain("https://workstation.tail0000.ts.net/api/v1");
    expect(copiedPrompt).toContain("test-token-123");
    expect(copiedPrompt).toContain("computer.click");
    expect(copiedPrompt).toContain("computer.press_key");
    expect(copiedPrompt).not.toContain("input.click");
    expect(copiedPrompt).toContain("HDMI-5");
    expect(copiedPrompt).toContain("GET /approvals/{approval_id}");
    expect(screen.getByText(/Updated binary detected on disk/i)).toBeInTheDocument();
  });

  it("displays detected local LLM providers in LLM tab and connects in one click", async () => {
    const detected = {
      id: "opencode:vansroute",
      name: "OpenCode (VansRoute)",
      source: "/home/test/.config/opencode/opencode.json",
      base_url: "http://127.0.0.1:20128/v1",
      default_model: "coding",
      has_api_key: true,
      reachable: true,
      models_count: 12,
      note: null
    };

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const urlPath = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (urlPath === "/api/v1/tasks") {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      if (urlPath === "/api/v1/approvals") {
        return Promise.resolve(jsonResponse({ approvals: [] }));
      }
      if (urlPath === "/api/v1/displays") {
        return Promise.resolve(jsonResponse({ displays: [] }));
      }
      if (urlPath === "/api/v1/settings" && method === "GET") {
        return Promise.resolve(
          jsonResponse({
            base_url: "https://api.openai.com/v1",
            model: "",
            approval_mode: "risk_based",
            has_api_key: false
          })
        );
      }
      if (urlPath === "/api/v1/settings/provider/detect" && method === "GET") {
        return Promise.resolve(jsonResponse({ providers: [detected] }));
      }
      if (urlPath === "/api/v1/settings/provider/connect" && method === "POST") {
        return Promise.resolve(
          jsonResponse({
            provider: detected,
            settings: {
              base_url: "http://127.0.0.1:20128/v1",
              model: "coding",
              approval_mode: "risk_based",
              has_api_key: true
            },
            probe: {
              base_url: "http://127.0.0.1:20128/v1",
              reachable: true,
              models: [
                {
                  id: "coding",
                  name: "coding",
                  capabilities: {
                    supports_vision: true,
                    supports_tools: true,
                    supports_streaming: true
                  }
                }
              ]
            }
          })
        );
      }
      if (urlPath === "/api/v1/settings/provider/test" && method === "POST") {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            model: "coding",
            reply: "OK",
            duration_ms: 120,
            finish_reason: "stop"
          })
        );
      }
      return Promise.resolve(jsonResponse({ status: "ok" }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("button", { name: "LLM" }));

    expect(await screen.findByText("OpenCode (VansRoute)")).toBeInTheDocument();
    expect(screen.getByText("12 models")).toBeInTheDocument();
    expect(screen.getByText("Key ready")).toBeInTheDocument();

    const connectButtons = screen.getAllByRole("button", { name: /^Connect$/i });
    const providerConnectBtn = connectButtons[connectButtons.length - 1]!;
    await user.click(providerConnectBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/v1\/settings\/provider\/connect$/),
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ provider_id: "opencode:vansroute" })
        })
      );
      expect((screen.getByLabelText(/Base URL/i) as HTMLInputElement).value).toBe(
        "http://127.0.0.1:20128/v1"
      );
      expect((screen.getByLabelText(/Model/i) as HTMLInputElement).value).toBe("coding");
      expect(screen.getByText(/Saved in OS keyring/i)).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Test LLM" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/v1\/settings\/provider\/test$/),
        expect.objectContaining({ method: "POST" })
      );
      expect(screen.getAllByText(/LLM Test OK/i).length).toBeGreaterThan(0);
    });
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });
});
