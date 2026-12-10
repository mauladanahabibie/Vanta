import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { listToolSchemas } from "@danzz/contracts";
import { FakeDesktopRuntime } from "@danzz/runtime-client";
import { EphemeralScreenshotStore, FakeOcrEngine } from "@danzz/vision";
import {
  PolicyEngine,
  SqliteStore,
  ToolRegistry,
  type McpScope,
  type ShellExecutor
} from "@danzz/agent";
import { createDanzzMcpServer, createGatewayMcpServer } from "../src/mcp-adapter.js";
import { parseCliArgs } from "../src/index.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    if (fn) {
      await fn();
    }
  }
});

async function createMcpHarness(mcpScopes?: McpScope[]) {
  const store = new SqliteStore(":memory:");
  const policy = new PolicyEngine(store);
  const runtime = new FakeDesktopRuntime();
  const screenshotStore = new EphemeralScreenshotStore();
  const ocrEngine = new FakeOcrEngine([]);
  const shellExecutor: ShellExecutor = {
    execute: async (args) => ({
      exit_code: 0,
      stdout: `mcp:${args.command}`,
      stderr: "",
      truncated: false
    })
  };
  const registry = new ToolRegistry({
    store,
    policy,
    runtime,
    screenshotStore,
    ocrEngine,
    shellExecutor
  });

  const { server } = createDanzzMcpServer({ registry }, { mcpScopes });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "test-mcp-client", version: "1.0.0" },
    { capabilities: {} }
  );

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  cleanupCallbacks.push(async () => {
    await client.close();
    await server.close();
    store.close();
  });

  return { store, policy, registry, server, client };
}

describe("mcp-server adapter and CLI", () => {
  it("parses --transport stdio and --scopes flags with safe defaults", () => {
    expect(parseCliArgs([])).toEqual({
      transport: "stdio",
      scopes: ["observe", "interact"]
    });
    expect(
      parseCliArgs(["--transport", "stdio", "--scopes", "observe,interact,execute"])
    ).toEqual({
      transport: "stdio",
      scopes: ["observe", "interact", "execute"]
    });
    expect(
      parseCliArgs([
        "--transport",
        "stdio",
        "--gateway",
        "http://127.0.0.1:17890",
        "--token-file",
        "/tmp/vanta.token"
      ])
    ).toEqual({
      transport: "stdio",
      scopes: ["observe", "interact"],
      gatewayUrl: "http://127.0.0.1:17890",
      tokenFilePath: "/tmp/vanta.token"
    });
    expect(() => parseCliArgs(["--transport", "http"])).toThrow();
    expect(() => parseCliArgs(["--scopes", "observe,admin"])).toThrow();
    expect(() => parseCliArgs(["--gateway", "ftp://127.0.0.1:17890"])).toThrow();
  });

  it("lists all 18 tools, allows computer.screenshot, blocks shell.execute by default, and records audit logs", async () => {
    const h = await createMcpHarness();

    const listed = await h.client.listTools();
    const expectedNames = listToolSchemas().map((t) => t.name).sort();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(expectedNames);
    expect(listed.tools).toHaveLength(18);

    const shotRes = await h.client.callTool({
      name: "computer.screenshot",
      arguments: {}
    });
    expect(shotRes.isError).not.toBe(true);
    const textContent = shotRes.content.find((c) => c.type === "text");
    expect(textContent && textContent.type === "text" ? textContent.text : "").toContain(
      "screenshot_id"
    );

    const blockedShell = await h.client.callTool({
      name: "shell.execute",
      arguments: { command: "whoami" }
    });
    expect(blockedShell.isError).toBe(true);
    const blockedText = blockedShell.content.find((c) => c.type === "text");
    expect(blockedText && blockedText.type === "text" ? blockedText.text : "").toContain(
      "PERMISSION_DENIED"
    );

    const logs = h.store.listAuditLogs();
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatchObject({
      caller: "mcp",
      tool_name: "computer.screenshot",
      decision: "allow",
      success: true
    });
    expect(logs[1]).toMatchObject({
      caller: "mcp",
      tool_name: "shell.execute",
      decision: "deny",
      error_code: "PERMISSION_DENIED",
      success: false
    });
  });

  it("requires explicit approval even when execute scope is granted", async () => {
    const h = await createMcpHarness(["observe", "interact", "execute"]);

    const noApproval = await h.client.callTool({
      name: "shell.execute",
      arguments: { command: "echo hello" }
    });
    expect(noApproval.isError).toBe(true);
    const noApprovalText = noApproval.content.find((c) => c.type === "text");
    const parsedNoApproval = JSON.parse(
      noApprovalText && noApprovalText.type === "text" ? noApprovalText.text : "{}"
    ) as { error?: { code?: string }; data?: { approval_id?: string } };
    expect(parsedNoApproval.error?.code).toBe("APPROVAL_REQUIRED");
    const approvalId = parsedNoApproval.data?.approval_id;
    expect(approvalId).toBeTruthy();

    h.policy.resolveApproval(approvalId!, true, { command: "echo hello" });

    const approved = await h.client.callTool({
      name: "shell.execute",
      arguments: { command: "echo hello" },
      _meta: { approval_id: approvalId }
    });
    expect(approved.isError).not.toBe(true);
    const approvedText = approved.content.find((c) => c.type === "text");
    expect(approvedText && approvedText.type === "text" ? approvedText.text : "").toContain(
      "mcp:echo hello"
    );
  });

  it("speaks valid JSON-RPC over StdioServerTransport", async () => {
    const store = new SqliteStore(":memory:");
    const policy = new PolicyEngine(store);
    const runtime = new FakeDesktopRuntime();
    const registry = new ToolRegistry({ store, policy, runtime });
    const { server } = createDanzzMcpServer({ registry });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = new StdioServerTransport(stdin, stdout);
    await server.connect(transport);
    cleanupCallbacks.push(async () => {
      await server.close();
      store.close();
    });

    const responseLine = new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("Stdio timeout")), 3000);
      stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const idx = buf.indexOf("\n");
        if (idx !== -1) {
          clearTimeout(timer);
          resolve(buf.slice(0, idx));
        }
      });
    });

    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "stdio-test", version: "1.0.0" }
        }
      }) + "\n"
    );

    const line = await responseLine;
    const parsed = JSON.parse(line) as { id: number; result?: { serverInfo?: { name?: string } } };
    expect(parsed.id).toBe(1);
    expect(parsed.result?.serverInfo?.name).toBe("danzz-computer");
  });

  it("forwards gateway-backed MCP calls to /actions and /runtime/mode with scope checks", async () => {
    const requests: Array<{ url: string; method: string; body?: string; auth?: string | null }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      requests.push({
        url,
        method,
        body: typeof init?.body === "string" ? init.body : undefined,
        auth: headers.get("authorization")
      });

      if (url.endsWith("/api/v1/runtime/mode") && method === "GET") {
        return new Response(JSON.stringify({ mode: "host", supported: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (url.endsWith("/api/v1/runtime/mode") && method === "POST") {
        return new Response(
          JSON.stringify({ mode: "virtual", supported: true, virtual: { running: true, display: ":2" } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith("/api/v1/actions")) {
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as { tool?: string };
        if (reqBody.tool === "computer.screenshot") {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                screenshot_id: "shot_gw_1",
                image_data: "iVBORw0KGgo=",
                mime_type: "image/png",
                width: 1920,
                height: 1080
              },
              metadata: { duration_ms: 5 }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found" } }), {
        status: 404
      });
    };

    const { server } = createGatewayMcpServer({
      gatewayUrl: "http://127.0.0.1:17890",
      token: "test-token-123",
      mcpScopes: ["observe", "interact"],
      fetchImpl: fakeFetch
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "gw-test-client", version: "1.0.0" }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    cleanupCallbacks.push(async () => {
      await client.close();
      await server.close();
    });

    const listed = await client.listTools();
    expect(listed.tools).toHaveLength(20);
    expect(listed.tools.some((t) => t.name === "runtime.get_mode")).toBe(true);
    expect(listed.tools.some((t) => t.name === "runtime.set_mode")).toBe(true);

    const modeRes = await client.callTool({ name: "runtime.set_mode", arguments: { mode: "virtual" } });
    expect(modeRes.isError).not.toBe(true);
    const modeText = modeRes.content.find((c) => c.type === "text");
    expect(modeText && modeText.type === "text" ? modeText.text : "").toContain("virtual");

    const shotRes = await client.callTool({ name: "computer.screenshot", arguments: {} });
    expect(shotRes.isError).not.toBe(true);
    expect(shotRes.content.some((c) => c.type === "image")).toBe(true);

    const denied = await client.callTool({ name: "shell.execute", arguments: { command: "id" } });
    expect(denied.isError).toBe(true);
    const deniedText = denied.content.find((c) => c.type === "text");
    expect(deniedText && deniedText.type === "text" ? deniedText.text : "").toContain(
      "PERMISSION_DENIED"
    );

    expect(requests.every((r) => r.auth === "Bearer test-token-123")).toBe(true);
  });
});
