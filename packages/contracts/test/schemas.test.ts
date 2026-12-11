import { describe, expect, it } from "vitest";
import {
  listToolSchemas,
  validateCapabilities,
  validateEventEnvelope,
  validateToolArgs
} from "../src/index.js";

const EXPECTED_TOOLS = [
  "accessibility.click_element",
  "accessibility.get_tree",
  "clipboard.read",
  "clipboard.write",
  "computer.click",
  "computer.drag",
  "computer.move_mouse",
  "computer.press_key",
  "computer.screenshot",
  "computer.scroll",
  "computer.type_text",
  "desktop.notify",
  "process.kill",
  "process.launch",
  "process.list",
  "screen.list_displays",
  "shell.execute",
  "system.get_info",
  "task.cancel",
  "task.get_status",
  "vision.ocr",
  "window.focus",
  "window.list"
];

describe("@danzz/contracts schema validation", () => {
  it("loads all 23 tool schemas as Draft 2020-12", () => {
    const schemas = listToolSchemas();
    expect(schemas.map((s) => s.name).sort()).toEqual(EXPECTED_TOOLS);
    for (const entry of schemas) {
      expect(entry.schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(entry.schema.additionalProperties).toBe(false);
    }
  });

  it("validates valid computer.click arguments", () => {
    const res = validateToolArgs("computer.click", { x: 10, y: 20 });
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("rejects negative coordinates on computer.click", () => {
    const res = validateToolArgs("computer.click", { x: -1, y: 20 });
    expect(res.valid).toBe(false);
    expect(res.errors.length).toBeGreaterThan(0);
  });

  it("rejects unknown keys via additionalProperties: false", () => {
    const res = validateToolArgs("computer.click", { x: 10, y: 20, extra: true });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("additional") || e.includes("extra"))).toBe(true);
  });

  it("rejects unknown tool names", () => {
    const res = validateToolArgs("unknown.tool", {});
    expect(res.valid).toBe(false);
    expect(res.errors[0]).toContain("Unknown tool");
  });

  it("validates remaining MVP tool schemas", () => {
    expect(validateToolArgs("computer.screenshot", {}).valid).toBe(true);
    expect(validateToolArgs("computer.move_mouse", { x: 0, y: 0 }).valid).toBe(true);
    expect(validateToolArgs("computer.type_text", { text: "hello" }).valid).toBe(true);
    expect(validateToolArgs("computer.press_key", { keys: ["Control", "c"] }).valid).toBe(true);
    expect(validateToolArgs("computer.scroll", { direction: "down", amount: 3 }).valid).toBe(true);
    expect(
      validateToolArgs("computer.drag", {
        start_x: 10,
        start_y: 20,
        end_x: 100,
        end_y: 200
      }).valid
    ).toBe(true);
    expect(validateToolArgs("screen.list_displays", {}).valid).toBe(true);
    expect(validateToolArgs("window.list", {}).valid).toBe(true);
    expect(validateToolArgs("window.focus", { window_id: "win_1" }).valid).toBe(true);
    expect(validateToolArgs("accessibility.get_tree", { max_depth: 4 }).valid).toBe(true);
    expect(
      validateToolArgs("accessibility.click_element", {
        element_id: "el_1",
        action: "invoke"
      }).valid
    ).toBe(true);
    expect(validateToolArgs("vision.ocr", { screenshot_id: "scr_1" }).valid).toBe(true);
    expect(validateToolArgs("system.get_info", {}).valid).toBe(true);
    expect(validateToolArgs("task.get_status", { task_id: "task_1" }).valid).toBe(true);
    expect(validateToolArgs("task.cancel", { task_id: "task_1" }).valid).toBe(true);
    expect(validateToolArgs("process.launch", { command: "firefox" }).valid).toBe(true);
    expect(validateToolArgs("shell.execute", { command: "ls -la" }).valid).toBe(true);

    // Reject unknown keys on empty-input tools too
    expect(validateToolArgs("window.list", { unexpected: 1 }).valid).toBe(false);
    expect(validateToolArgs("screen.list_displays", { unexpected: 1 }).valid).toBe(false);
    expect(validateToolArgs("system.get_info", { unexpected: 1 }).valid).toBe(false);
  });

  it("validates runtime capabilities against capabilities.schema.json", () => {
    const validCaps = {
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
        drag_and_drop: false
      }
    };
    expect(validateCapabilities(validCaps).valid).toBe(true);
    expect(validateCapabilities({ ...validCaps, extra: 1 }).valid).toBe(false);
    expect(validateCapabilities({ platform: "linux" }).valid).toBe(false);
  });

  it("validates WebSocket event envelopes against ws-event.schema.json", () => {
    const validEvent = {
      event: "agent.tool_call",
      timestamp: "2026-12-08T08:30:00Z",
      data: {
        task_id: "task_001",
        tool: "computer.click"
      }
    };
    expect(validateEventEnvelope(validEvent).valid).toBe(true);
    expect(
      validateEventEnvelope({
        ...validEvent,
        event: "unknown.event"
      }).valid
    ).toBe(false);
    expect(
      validateEventEnvelope({
        ...validEvent,
        timestamp: "not-a-timestamp"
      }).valid
    ).toBe(false);
  });
});
