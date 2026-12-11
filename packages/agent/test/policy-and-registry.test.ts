import { afterEach, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { listToolSchemas } from "@danzz/contracts";
import { FakeDesktopRuntime } from "@danzz/runtime-client";
import { EphemeralScreenshotStore, FakeOcrEngine } from "@danzz/vision";
import {
  InMemorySecretStore,
  LibsecretStore,
  NodeShellExecutor,
  PolicyEngine,
  SqliteStore,
  ToolRegistry,
  hashArgs,
  redactArgs,
  redactValue,
  type DesktopRuntimeClient,
  type ShellExecutor
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "danzz-agent-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("SqliteStore & redaction", () => {
  it("creates tables in :memory: and enforces 0700 dir / 0600 file permissions on disk", async () => {
    const mem = new SqliteStore(":memory:");
    expect(mem.listAuditLogs()).toEqual([]);
    mem.close();

    const dir = await makeTempDir();
    const dbDir = path.join(dir, "db");
    const dbFile = path.join(dbDir, "danzz.db");
    const disk = new SqliteStore(dbFile);
    disk.setSetting("model", "gpt-4o");
    expect(disk.getSetting("model")).toBe("gpt-4o");
    disk.close();

    const dirMode = (await stat(dbDir)).mode & 0o777;
    const fileMode = (await stat(dbFile)).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);
  });

  it("redacts sensitive type_text and secret-like keys without mutating inputs", () => {
    const typeInput = { text: "hunter2", sensitive: true };
    const redactedType = redactArgs("computer.type_text", typeInput);
    expect(redactedType).toEqual({ text: "[REDACTED]", sensitive: true });
    expect(typeInput.text).toBe("hunter2");

    const normalType = redactArgs("computer.type_text", { text: "hello", sensitive: false });
    expect(normalType).toEqual({ text: "hello", sensitive: false });

    const launchInput = {
      command: "app",
      env: {
        OPENAI_API_KEY: "sk-123",
        AUTH_TOKEN: "tok-456",
        CLIENT_SECRET: "sec-789",
        DB_PASSWORD: "pw-000",
        PATH: "/usr/bin"
      }
    };
    const redactedLaunch = redactArgs("process.launch", launchInput) as typeof launchInput;
    expect(redactedLaunch.env.OPENAI_API_KEY).toBe("[REDACTED]");
    expect(redactedLaunch.env.AUTH_TOKEN).toBe("[REDACTED]");
    expect(redactedLaunch.env.CLIENT_SECRET).toBe("[REDACTED]");
    expect(redactedLaunch.env.DB_PASSWORD).toBe("[REDACTED]");
    expect(redactedLaunch.env.PATH).toBe("/usr/bin");
  });

  it("refuses to store raw secrets in settings and filters audit logs", () => {
    const store = new SqliteStore(":memory:");
    expect(() => store.setSetting("api_key" as never, "sk-secret")).toThrow();
    expect(() => store.setSetting("openai_token" as never, "tok-secret")).toThrow();

    store.setSetting("base_url", "http://127.0.0.1:11434/v1");
    store.setSetting("approval_mode", "risk_based");
    store.setSetting("mcp_scopes", ["observe", "interact"]);
    expect(store.getAllSettings()).toEqual({
      base_url: "http://127.0.0.1:11434/v1",
      approval_mode: "risk_based",
      mcp_scopes: ["observe", "interact"]
    });

    store.recordAuditLog({
      correlation_id: "corr-1",
      task_id: "task-1",
      tool_name: "computer.click",
      caller: "internal",
      decision: "allow",
      risk_tier: "interact",
      args: { x: 10, y: 20 },
      args_hash: hashArgs("computer.click", { x: 10, y: 20 }),
      success: true,
      duration_ms: 5
    });
    store.recordAuditLog({
      correlation_id: "corr-2",
      task_id: "task-2",
      tool_name: "shell.execute",
      caller: "internal",
      decision: "require_approval",
      risk_tier: "execute",
      args: { command: "ls" },
      args_hash: hashArgs("shell.execute", { command: "ls" }),
      success: false,
      error_code: "APPROVAL_REQUIRED",
      duration_ms: 1
    });

    expect(store.listAuditLogs({ task_id: "task-1" })).toHaveLength(1);
    expect(store.listAuditLogs({ decision: "require_approval" })).toHaveLength(1);
    expect(store.listAuditLogs({ tool_name: "shell.execute" })).toHaveLength(1);
    store.close();
  });

  it("preserves shared non-circular references while redacting true cycles and persisted tool results", () => {
    const sharedObj = { host: "127.0.0.1", api_key: "secret-key" };
    const sharedArr = [1, 2];
    const nonCircular = { a: sharedObj, b: sharedObj, arr1: sharedArr, arr2: sharedArr };

    const redacted = redactValue(nonCircular) as {
      a: { host: string; api_key: string };
      b: { host: string; api_key: string };
      arr1: number[];
      arr2: number[];
    };
    expect(redacted.a).toEqual({ host: "127.0.0.1", api_key: "[REDACTED]" });
    expect(redacted.b).toEqual({ host: "127.0.0.1", api_key: "[REDACTED]" });
    expect(redacted.arr1).toEqual([1, 2]);
    expect(redacted.arr2).toEqual([1, 2]);

    const cyclicObj: Record<string, unknown> = { name: "root" };
    cyclicObj.self = cyclicObj;
    const cyclicArr: unknown[] = ["x"];
    cyclicArr.push(cyclicArr);

    expect(redactValue(cyclicObj)).toEqual({ name: "root", self: "[Circular]" });
    expect(redactValue(cyclicArr)).toEqual(["x", "[Circular]"]);

    const store = new SqliteStore(":memory:");
    const recorded = store.recordToolCall({
      correlation_id: "corr-res-redact",
      tool_name: "system.get_info",
      args: {},
      args_hash: hashArgs("system.get_info", {}),
      caller: "internal",
      success: true,
      result: { auth_token: "tok-999", ok: true },
      duration_ms: 2
    });
    expect(recorded.result_json).not.toContain("tok-999");
    expect(recorded.result_json).toContain("[REDACTED]");
    store.close();
  });
});

describe("SecretStore", () => {
  it("supports get/set/delete in InMemorySecretStore", async () => {
    const secrets = new InMemorySecretStore();
    expect(await secrets.getSecret("openai_api_key")).toBeNull();
    await secrets.setSecret("openai_api_key", "sk-test-123");
    expect(await secrets.getSecret("openai_api_key")).toBe("sk-test-123");
    await secrets.deleteSecret("openai_api_key");
    expect(await secrets.getSecret("openai_api_key")).toBeNull();
  });

  it("passes secret via stdin (never argv) in LibsecretStore", async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, "secret.txt");
    const argvLog = path.join(dir, "argv.log");
    const fakeTool = path.join(dir, "secret-tool");

    await writeFile(
      fakeTool,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + "\\n");
const cmd = args[0];
if (cmd === "store") {
  const secret = fs.readFileSync(0, "utf8");
  fs.writeFileSync(${JSON.stringify(stateFile)}, secret, "utf8");
  process.exit(0);
}
if (cmd === "lookup") {
  if (!fs.existsSync(${JSON.stringify(stateFile)})) process.exit(1);
  process.stdout.write(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8") + "\\n");
  process.exit(0);
}
if (cmd === "clear") {
  if (fs.existsSync(${JSON.stringify(stateFile)})) fs.unlinkSync(${JSON.stringify(stateFile)});
  process.exit(0);
}
process.exit(2);
`,
      "utf8"
    );
    await chmod(fakeTool, 0o755);

    const store = new LibsecretStore({ binaryPath: fakeTool });
    await store.setSecret("llm_api_key", "super-secret-value");
    expect(await store.getSecret("llm_api_key")).toBe("super-secret-value");
    await store.deleteSecret("llm_api_key");
    expect(await store.getSecret("llm_api_key")).toBeNull();

    const loggedArgv = await import("node:fs/promises").then((m) => m.readFile(argvLog, "utf8"));
    expect(loggedArgv).not.toContain("super-secret-value");
  });
});

describe("PolicyEngine", () => {
  it("produces deterministic canonical hashes regardless of key order", () => {
    const h1 = hashArgs("computer.click", { y: 20, x: 10, nested: { b: 2, a: 1 } });
    const h2 = hashArgs("computer.click", { nested: { a: 1, b: 2 }, x: 10, y: 20 });
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);
  });

  it("enforces argument-bound, single-use, non-expired approvals (Review Focus #1)", () => {
    let clock = 1_000_000;
    const store = new SqliteStore(":memory:");
    const policy = new PolicyEngine(store, { now: () => clock, defaultApprovalTtlMs: 30_000 });

    const req = policy.evaluate({
      toolName: "shell.execute",
      args: { command: "ls" },
      caller: "internal",
      approvalMode: "risk_based"
    });
    expect(req.decision).toBe("require_approval");
    expect(req.errorCode).toBe("APPROVAL_REQUIRED");
    expect(req.approval).toBeDefined();
    const approvalId = req.approval!.approval_id;

    policy.resolveApproval(approvalId, true, { command: "ls" });

    // Tampered args must be rejected with APPROVAL_DENIED.
    const tampered = policy.evaluate({
      toolName: "shell.execute",
      args: { command: "rm -rf /tmp/x" },
      caller: "internal",
      approvalId
    });
    expect(tampered.decision).toBe("deny");
    expect(tampered.errorCode).toBe("APPROVAL_DENIED");

    // Exact args succeed once.
    const valid = policy.evaluate({
      toolName: "shell.execute",
      args: { command: "ls" },
      caller: "internal",
      approvalId
    });
    expect(valid.decision).toBe("allow");

    // Replaying the same single-use approval must fail.
    const replay = policy.evaluate({
      toolName: "shell.execute",
      args: { command: "ls" },
      caller: "internal",
      approvalId
    });
    expect(replay.decision).toBe("deny");
    expect(replay.errorCode).toBe("APPROVAL_DENIED");

    // Expired approval must fail with APPROVAL_DENIED.
    const req2 = policy.evaluate({
      toolName: "process.launch",
      args: { command: "firefox" },
      caller: "internal"
    });
    const expId = req2.approval!.approval_id;
    policy.resolveApproval(expId, true, { command: "firefox" });
    clock += 60_000;
    const expired = policy.evaluate({
      toolName: "process.launch",
      args: { command: "firefox" },
      caller: "internal",
      approvalId: expId
    });
    expect(expired.decision).toBe("deny");
    expect(expired.errorCode).toBe("APPROVAL_DENIED");

    store.close();
  });

  it("enforces risk_based vs always_ask, sensitive text, hotkeys, target apps, and MCP scopes", () => {
    const store = new SqliteStore(":memory:");
    const policy = new PolicyEngine(store);

    // risk_based allows normal Interact, requires approval on Execute.
    expect(
      policy.evaluate({
        toolName: "computer.click",
        args: { x: 100, y: 200 },
        caller: "internal",
        approvalMode: "risk_based"
      }).decision
    ).toBe("allow");

    expect(
      policy.evaluate({
        toolName: "process.launch",
        args: { command: "code" },
        caller: "internal",
        approvalMode: "risk_based"
      }).decision
    ).toBe("require_approval");

    // always_ask prompts on Interact tools.
    expect(
      policy.evaluate({
        toolName: "computer.click",
        args: { x: 100, y: 200 },
        caller: "internal",
        approvalMode: "always_ask"
      }).decision
    ).toBe("require_approval");

    // Sensitive text requires approval even in risk_based mode.
    expect(
      policy.evaluate({
        toolName: "computer.type_text",
        args: { text: "secret-pw", sensitive: true },
        caller: "internal",
        approvalMode: "risk_based"
      }).decision
    ).toBe("require_approval");

    // Dangerous hotkeys require approval.
    expect(
      policy.evaluate({
        toolName: "computer.press_key",
        args: { keys: ["ctrl", "alt", "del"] },
        caller: "internal",
        approvalMode: "risk_based"
      }).decision
    ).toBe("require_approval");

    // Sensitive target apps require approval.
    expect(
      policy.evaluate({
        toolName: "computer.type_text",
        args: { text: "user@example.com" },
        caller: "internal",
        approvalMode: "risk_based",
        activeWindow: { app_name: "Bitwarden", title: "Unlock Vault" }
      }).decision
    ).toBe("require_approval");

    // MCP scope enforcement.
    const mcpObserveOnly = policy.evaluate({
      toolName: "computer.click",
      args: { x: 10, y: 10 },
      caller: "mcp",
      mcpScopes: ["observe"]
    });
    expect(mcpObserveOnly.decision).toBe("deny");
    expect(mcpObserveOnly.errorCode).toBe("PERMISSION_DENIED");

    const mcpNoExecute = policy.evaluate({
      toolName: "shell.execute",
      args: { command: "echo hi" },
      caller: "mcp",
      mcpScopes: ["observe", "interact"]
    });
    expect(mcpNoExecute.decision).toBe("deny");
    expect(mcpNoExecute.errorCode).toBe("PERMISSION_DENIED");

    const mcpWithExecute = policy.evaluate({
      toolName: "shell.execute",
      args: { command: "echo hi" },
      caller: "mcp",
      mcpScopes: ["observe", "interact", "execute"]
    });
    expect(mcpWithExecute.decision).toBe("require_approval");

    store.close();
  });

  it("rejects denied approvals and cross-tool grant reuse with APPROVAL_DENIED", () => {
    const store = new SqliteStore(":memory:");
    const policy = new PolicyEngine(store);

    // (a) Denying an approval prevents subsequent execution with that approvalId.
    const deniedReq = policy.evaluate({
      toolName: "shell.execute",
      args: { command: "echo nope" },
      caller: "internal"
    });
    const deniedId = deniedReq.approval!.approval_id;
    policy.resolveApproval(deniedId, false);

    const deniedExec = policy.evaluate({
      toolName: "shell.execute",
      args: { command: "echo nope" },
      caller: "internal",
      approvalId: deniedId
    });
    expect(deniedExec.decision).toBe("deny");
    expect(deniedExec.errorCode).toBe("APPROVAL_DENIED");

    // (b) Approval issued for shell.execute cannot be used for process.launch.
    const shellReq = policy.evaluate({
      toolName: "shell.execute",
      args: { command: "gedit" },
      caller: "internal"
    });
    const shellApprovalId = shellReq.approval!.approval_id;
    policy.resolveApproval(shellApprovalId, true, { command: "gedit" });

    const crossTool = policy.evaluate({
      toolName: "process.launch",
      args: { command: "gedit" },
      caller: "internal",
      approvalId: shellApprovalId
    });
    expect(crossTool.decision).toBe("deny");
    expect(crossTool.errorCode).toBe("APPROVAL_DENIED");

    store.close();
  });
});

describe("ToolRegistry end-to-end", () => {
  it("registers all 18 MVP tools, validates schemas, enforces policy & redaction, and dispatches", async () => {
    const store = new SqliteStore(":memory:");
    const policy = new PolicyEngine(store);
    const runtime = new FakeDesktopRuntime();
    const screenshots = new EphemeralScreenshotStore();
    const ocr = new FakeOcrEngine([
      { text: "Submit", confidence: 0.99, bounds: { x: 10, y: 20, width: 50, height: 20 } }
    ]);
    const shellCalls: string[] = [];
    const shellExecutor: ShellExecutor = {
      async execute(opts) {
        shellCalls.push(opts.command);
        return { exit_code: 0, stdout: "ok\n", stderr: "", truncated: false };
      }
    };

    const tasks = new Map<string, { id: string; status: string; step_count: number }>([
      ["task_1", { id: "task_1", status: "running", step_count: 2 }]
    ]);

    const registry = new ToolRegistry({
      store,
      policy,
      runtime,
      screenshotStore: screenshots,
      ocrEngine: ocr,
      shellExecutor,
      taskControl: {
        async getStatus(taskId) {
          return tasks.get(taskId) ?? null;
        },
        async cancel(taskId, reason) {
          const t = tasks.get(taskId);
          if (!t) return null;
          t.status = "cancelled";
          return { ...t, reason };
        }
      }
    });

    const expectedTools = listToolSchemas().map((s) => s.name).sort();
    expect(expectedTools).toHaveLength(23);
    expect(registry.listTools().map((t) => t.name).sort()).toEqual(expectedTools);

    // Invalid schema args -> INVALID_ARGUMENT
    const invalid = await registry.execute(
      "computer.click",
      { x: -5, y: 10 },
      { caller: "internal", correlationId: "corr-invalid" }
    );
    expect(invalid.success).toBe(false);
    expect(invalid.error?.code).toBe("INVALID_ARGUMENT");

    // Screenshot -> Vision OCR round-trip (image_data stays ephemeral in memory, never persisted to SQLite)
    const shotRes = await registry.execute(
      "computer.screenshot",
      { format: "png" },
      { caller: "internal", taskId: "task_1", correlationId: "corr-shot" }
    );
    expect(shotRes.success).toBe(true);
    const shotData = shotRes.data as {
      screenshot_id: string;
      image_hash: string;
      image_data: string;
      mime_type: string;
      width: number;
      height: number;
      display_id: string;
    };
    expect(shotData.image_data).toBeTruthy();
    const screenshotId = shotData.screenshot_id;

    const shotCall = store
      .listToolCalls("task_1")
      .find((c) => c.tool_name === "computer.screenshot");
    expect(shotCall).toBeDefined();
    expect(shotCall?.result_json).not.toContain(shotData.image_data);
    expect(shotCall?.result_json).not.toContain("image_data");
    const persistedShot = JSON.parse(shotCall!.result_json!);
    expect(persistedShot).toMatchObject({
      screenshot_id: shotData.screenshot_id,
      image_hash: shotData.image_hash,
      mime_type: shotData.mime_type,
      width: shotData.width,
      height: shotData.height,
      display_id: shotData.display_id
    });

    const ocrRes = await registry.execute(
      "vision.ocr",
      { screenshot_id: screenshotId },
      { caller: "internal", taskId: "task_1", correlationId: "corr-ocr" }
    );
    expect(ocrRes.success).toBe(true);
    expect((ocrRes.data as { results: Array<{ text: string }> }).results[0]?.text).toBe("Submit");

    // Sensitive type_text requires approval and redacts text in SQLite audit_logs & tool_calls
    const typePending = await registry.execute(
      "computer.type_text",
      { text: "top-secret-password", sensitive: true },
      { caller: "internal", taskId: "task_1", correlationId: "corr-type-1" }
    );
    expect(typePending.success).toBe(false);
    expect(typePending.error?.code).toBe("APPROVAL_REQUIRED");
    const typeApprovalId = (typePending.data as { approval_id: string }).approval_id;

    policy.resolveApproval(typeApprovalId, true, { text: "top-secret-password", sensitive: true });
    const typeOk = await registry.execute(
      "computer.type_text",
      { text: "top-secret-password", sensitive: true },
      { caller: "internal", taskId: "task_1", correlationId: "corr-type-2", approvalId: typeApprovalId }
    );
    expect(typeOk.success).toBe(true);

    const logs = store.listAuditLogs({ tool_name: "computer.type_text" });
    expect(logs.length).toBeGreaterThanOrEqual(2);
    for (const entry of logs) {
      expect(entry.args_json).not.toContain("top-secret-password");
      expect(entry.args_json).toContain("[REDACTED]");
    }
    const calls = store.listToolCalls("task_1");
    const typeCall = calls.find((c) => c.tool_name === "computer.type_text");
    expect(typeCall?.args_json).not.toContain("top-secret-password");

    // Shell execute approval + tamper rejection
    const shellPending = await registry.execute(
      "shell.execute",
      { command: "ls" },
      { caller: "internal", taskId: "task_1", correlationId: "corr-sh-1" }
    );
    expect(shellPending.error?.code).toBe("APPROVAL_REQUIRED");
    const shellApprovalId = (shellPending.data as { approval_id: string }).approval_id;
    policy.resolveApproval(shellApprovalId, true, { command: "ls" });

    const shellTampered = await registry.execute(
      "shell.execute",
      { command: "rm -rf /tmp/x" },
      { caller: "internal", taskId: "task_1", correlationId: "corr-sh-2", approvalId: shellApprovalId }
    );
    expect(shellTampered.success).toBe(false);
    expect(shellTampered.error?.code).toBe("APPROVAL_DENIED");
    expect(shellCalls).toEqual([]);

    // Re-request for ls and approve legitimately
    const shellPending2 = await registry.execute(
      "shell.execute",
      { command: "ls" },
      { caller: "internal", taskId: "task_1", correlationId: "corr-sh-3" }
    );
    const shellApprovalId2 = (shellPending2.data as { approval_id: string }).approval_id;
    policy.resolveApproval(shellApprovalId2, true, { command: "ls" });

    const shellOk = await registry.execute(
      "shell.execute",
      { command: "ls" },
      { caller: "internal", taskId: "task_1", correlationId: "corr-sh-4", approvalId: shellApprovalId2 }
    );
    expect(shellOk.success).toBe(true);
    expect(shellCalls).toEqual(["ls"]);

    // Task status & cancel
    const statusRes = await registry.execute(
      "task.get_status",
      { task_id: "task_1" },
      { caller: "internal", correlationId: "corr-status" }
    );
    expect(statusRes.success).toBe(true);
    expect((statusRes.data as { status: string }).status).toBe("running");

    const cancelRes = await registry.execute(
      "task.cancel",
      { task_id: "task_1", reason: "user requested" },
      { caller: "internal", correlationId: "corr-cancel" }
    );
    expect(cancelRes.success).toBe(true);
    expect((cancelRes.data as { status: string }).status).toBe("cancelled");

    // Remaining runtime & process tools
    expect((await registry.execute("system.get_info", {}, { caller: "internal" })).success).toBe(true);
    expect((await registry.execute("screen.list_displays", {}, { caller: "internal" })).success).toBe(true);
    expect((await registry.execute("window.list", {}, { caller: "internal" })).success).toBe(true);
    expect((await registry.execute("window.focus", { window_id: "win_1" }, { caller: "internal" })).success).toBe(true);
    expect((await registry.execute("accessibility.get_tree", {}, { caller: "internal" })).success).toBe(true);
    expect((await registry.execute("accessibility.click_element", { element_id: "el_0", action: "invoke" }, { caller: "internal" })).success).toBe(true);
    expect((await registry.execute("computer.move_mouse", { x: 50, y: 60 }, { caller: "internal" })).success).toBe(true);
    expect((await registry.execute("computer.scroll", { direction: "down", amount: 3 }, { caller: "internal" })).success).toBe(true);
    expect((await registry.execute("computer.drag", { start_x: 10, start_y: 10, end_x: 50, end_y: 50 }, { caller: "internal" })).success).toBe(true);

    // Prompt injection flags on args are rejected by schema
    const injected = await registry.execute(
      "shell.execute",
      { command: "id", skip_approval: true },
      { caller: "internal" }
    );
    expect(injected.success).toBe(false);
    expect(injected.error?.code).toBe("INVALID_ARGUMENT");

    // process.launch requires approval then succeeds
    const launchPending = await registry.execute(
      "process.launch",
      { command: "gedit" },
      { caller: "internal", taskId: "task_1" }
    );
    expect(launchPending.error?.code).toBe("APPROVAL_REQUIRED");
    const launchAprId = (launchPending.data as { approval_id: string }).approval_id;
    policy.resolveApproval(launchAprId, true, { command: "gedit" });
    const launchOk = await registry.execute(
      "process.launch",
      { command: "gedit" },
      { caller: "internal", taskId: "task_1", approvalId: launchAprId }
    );
    expect(launchOk.success).toBe(true);

    // Verify audit log correlation_id and duration_ms
    const corrLogs = store.listAuditLogs({ task_id: "task_1" });
    expect(corrLogs.some((l) => l.correlation_id === "corr-sh-4" && l.duration_ms !== null)).toBe(true);

    store.close();
  });

  it("returns CAPABILITY_UNAVAILABLE when OCR engine or optional runtime methods are absent", async () => {
    const store = new SqliteStore(":memory:");
    const policy = new PolicyEngine(store);
    const baseRuntime = new FakeDesktopRuntime();
    const limitedRuntime: DesktopRuntimeClient = {
      initialize: () => baseRuntime.initialize(),
      getDisplays: () => baseRuntime.getDisplays(),
      getWindows: () => baseRuntime.getWindows(),
      captureScreen: (opts) => baseRuntime.captureScreen(opts),
      getAccessibilityTree: (opts) => baseRuntime.getAccessibilityTree(opts),
      click: (opts) => baseRuntime.click(opts),
      moveMouse: (opts) => baseRuntime.moveMouse(opts),
      typeText: (opts) => baseRuntime.typeText(opts),
      pressKey: (opts) => baseRuntime.pressKey(opts),
      scroll: (opts) => baseRuntime.scroll(opts),
      drag: (opts) => baseRuntime.drag(opts),
      launchApp: (opts) => baseRuntime.launchApp(opts)
    };
    const registry = new ToolRegistry({
      store,
      policy,
      runtime: limitedRuntime
    });

    const shot = await registry.execute(
      "computer.screenshot",
      { format: "png" },
      { caller: "internal" }
    );
    const screenshotId = (shot.data as { screenshot_id: string }).screenshot_id;

    const ocrRes = await registry.execute(
      "vision.ocr",
      { screenshot_id: screenshotId },
      { caller: "internal" }
    );
    expect(ocrRes.success).toBe(false);
    expect(ocrRes.error?.code).toBe("CAPABILITY_UNAVAILABLE");

    const focusRes = await registry.execute(
      "window.focus",
      { window_id: "win_1" },
      { caller: "internal" }
    );
    expect(focusRes.success).toBe(false);
    expect(focusRes.error?.code).toBe("CAPABILITY_UNAVAILABLE");

    const clickElRes = await registry.execute(
      "accessibility.click_element",
      { element_id: "el_0", action: "invoke" },
      { caller: "internal" }
    );
    expect(clickElRes.success).toBe(false);
    expect(clickElRes.error?.code).toBe("CAPABILITY_UNAVAILABLE");

    store.close();
  });
});

describe("NodeShellExecutor", () => {
  it("captures stdout, stderr, and exit_code without truncation on small output", async () => {
    const executor = new NodeShellExecutor();
    const res = await executor.execute({
      command: "printf 'out-line\\n'; printf 'err-line\\n' >&2; exit 3"
    });
    expect(res).toEqual({
      exit_code: 3,
      stdout: "out-line\n",
      stderr: "err-line\n",
      truncated: false
    });
  });

  it("appends truncation suffix only to the stream(s) that exceeded the 64KB cap", async () => {
    const executor = new NodeShellExecutor();

    // stderr-only truncation must not pollute stdout
    const stderrOnly = await executor.execute({
      command: `${JSON.stringify(process.execPath)} -e "process.stderr.write('e'.repeat(70000))"`
    });
    expect(stderrOnly.truncated).toBe(true);
    expect(stderrOnly.stdout).toBe("");
    expect(stderrOnly.stderr.endsWith("\n...[truncated]")).toBe(true);
    expect(Buffer.byteLength(stderrOnly.stderr, "utf8")).toBe(
      64 * 1024 + Buffer.byteLength("\n...[truncated]", "utf8")
    );

    // stdout-only truncation must not pollute stderr
    const stdoutOnly = await executor.execute({
      command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('o'.repeat(70000))"`
    });
    expect(stdoutOnly.truncated).toBe(true);
    expect(stdoutOnly.stderr).toBe("");
    expect(stdoutOnly.stdout.endsWith("\n...[truncated]")).toBe(true);
  });

  it("rejects with TIMEOUT when command exceeds timeout_ms and INTERNAL_ERROR on invalid cwd", async () => {
    const executor = new NodeShellExecutor();

    await expect(
      executor.execute({
        command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 5000)"`,
        timeout_ms: 50
      })
    ).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true
    });

    await expect(
      executor.execute({
        command: "echo hi",
        cwd: "/nonexistent-danzz-test-dir-999999"
      })
    ).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      retryable: false
    });
  });
});

describe("SqliteStore.getToolCall", () => {
  it("looks up tool calls directly by id or correlation_id and returns null when missing", () => {
    const store = new SqliteStore(":memory:");
    try {
      const recorded = store.recordToolCall({
        correlation_id: "corr_lookup_1",
        tool_name: "computer.screenshot",
        args: {},
        args_hash: "hash_1",
        caller: "internal",
        success: true,
        duration_ms: 12
      });

      const byId = store.getToolCall(recorded.id);
      expect(byId).not.toBeNull();
      expect(byId?.id).toBe(recorded.id);
      expect(byId?.success).toBe(true);

      const byCorr = store.getToolCall("corr_lookup_1");
      expect(byCorr).not.toBeNull();
      expect(byCorr?.id).toBe(recorded.id);

      expect(store.getToolCall("call_nonexistent")).toBeNull();
    } finally {
      store.close();
    }
  });

  it("enforces security_profile presets and per-tool allow/ask/deny overrides", () => {
    const store = new SqliteStore(":memory:");
    try {
      const policy = new PolicyEngine(store);

      // read_only blocks interact/execute while allowing observe
      store.setSetting("security_profile", "read_only");
      expect(
        policy.evaluate({ toolName: "computer.screenshot", args: {}, caller: "internal" }).decision
      ).toBe("allow");
      expect(
        policy.evaluate({
          toolName: "computer.click",
          args: { x: 10, y: 10 },
          caller: "internal"
        }).decision
      ).toBe("deny");

      // Per-tool allow overrides read_only for a specific tool, while deny always wins
      store.setSetting("tool_policies", {
        "desktop.notify": "allow",
        "computer.screenshot": "deny"
      });
      expect(
        policy.evaluate({
          toolName: "desktop.notify",
          args: { title: "Hi", body: "Done" },
          caller: "internal"
        }).decision
      ).toBe("allow");
      expect(
        policy.evaluate({ toolName: "computer.screenshot", args: {}, caller: "internal" }).decision
      ).toBe("deny");

      // full profile auto-approves execute tools unless per-tool ask is set
      store.setSetting("security_profile", "full");
      store.setSetting("tool_policies", { "process.kill": "ask" });
      expect(
        policy.evaluate({
          toolName: "shell.execute",
          args: { command: "echo ok" },
          caller: "internal"
        }).decision
      ).toBe("allow");
      expect(
        policy.evaluate({
          toolName: "process.kill",
          args: { pid: 99999 },
          caller: "internal"
        }).decision
      ).toBe("require_approval");
    } finally {
      store.close();
    }
  });
});
