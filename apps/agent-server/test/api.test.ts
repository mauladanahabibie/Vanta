import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { validateEventEnvelope, type EventEnvelope } from "@danzz/contracts";
import { FakeDesktopRuntime } from "@danzz/runtime-client";
import { EphemeralScreenshotStore, FakeOcrEngine } from "@danzz/vision";
import {
  AgentRunner,
  EventBus,
  InMemorySecretStore,
  LLMProviderError,
  MockLLMProvider,
  PolicyEngine,
  SqliteStore,
  ToolRegistry,
  type ShellExecutor
} from "@danzz/agent";
import { loadOrCreateAuthToken } from "../src/auth.js";
import {
  createDynamicProvider,
  createLocalProviderDetector,
  createRunnerTaskControl,
  detectServeEnabledForPort,
  isAllowedRemoteAccessUrl,
  parseTailscaleStatusJson,
  resolveProviderSettings,
  type LocalProviderDetector,
  type RemoteAccessController,
  type RemoteAccessInfo
} from "../src/index.js";
import {
  createAgentServer,
  type AgentServerInstance,
  type ProbeProviderInput,
  type ProbeProviderResult
} from "../src/server.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    if (fn) {
      await fn();
    }
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupCallbacks.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function startTestOpenAIServer(): Promise<string> {
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/models" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "gpt-4o-mini",
              name: "gpt-4o-mini"
            }
          ]
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  cleanupCallbacks.push(
    () => new Promise<void>((resolve) => server.close(() => resolve()))
  );
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}/v1`;
}

async function createTestServerHarness(options: {
  provider?: MockLLMProvider;
  maxScreenshots?: number;
  shellExecutor?: ShellExecutor;
  approvalTimeoutMs?: number;
  probeProvider?: (input: ProbeProviderInput) => Promise<ProbeProviderResult>;
  testProvider?: (input: {
    baseUrl: string;
    model?: string;
    prompt: string;
  }) => Promise<{ model: string; reply: string; finish_reason: string }>;
  providerDetector?: LocalProviderDetector;
  remoteAccess?: RemoteAccessController;
} = {}) {
  const tmpDir = createTempDir("danzz-agent-server-");
  const tokenPath = path.join(tmpDir, "auth.token");
  const store = new SqliteStore(":memory:");
  const secretStore = new InMemorySecretStore();
  const policy = new PolicyEngine(store);
  const runtime = new FakeDesktopRuntime();
  const screenshotStore = new EphemeralScreenshotStore({
    maxItems: options.maxScreenshots ?? 20
  });
  const ocrEngine = new FakeOcrEngine([
    { text: "OK", confidence: 0.99, bounds: { x: 10, y: 10, width: 20, height: 10 } }
  ]);
  const shellExecutor: ShellExecutor = options.shellExecutor ?? {
    execute: async (args) => ({
      exit_code: 0,
      stdout: `ran:${args.command}`,
      stderr: "",
      truncated: false
    })
  };
  const runnerRef: { current: AgentRunner | null } = { current: null };
  const registry = new ToolRegistry({
    store,
    policy,
    runtime,
    screenshotStore,
    ocrEngine,
    shellExecutor,
    taskControl: createRunnerTaskControl(() => runnerRef.current, store)
  });
  const eventBus = new EventBus();
  const provider =
    options.provider ??
    new MockLLMProvider({
      responder: async () => ({
        content: "Done"
      })
    });
  const runner = new AgentRunner({
    store,
    registry,
    provider,
    policy,
    eventBus,
    approvalTimeoutMs: options.approvalTimeoutMs ?? 10_000
  });
  runnerRef.current = runner;

  const server: AgentServerInstance = createAgentServer(
    {
      store,
      secretStore,
      policy,
      runtime,
      registry,
      runner,
      screenshotStore,
      eventBus,
      probeProvider: options.probeProvider,
      testProvider: options.testProvider,
      providerDetector: options.providerDetector,
      remoteAccess: options.remoteAccess
    },
    {
      host: "127.0.0.1",
      port: 0,
      tokenPath
    }
  );

  const bound = await server.start();
  cleanupCallbacks.push(async () => {
    await server.stop();
    store.close();
  });

  return {
    baseUrl: `http://${bound.host}:${bound.port}/api/v1`,
    wsUrl: `ws://${bound.host}:${bound.port}/api/v1/events`,
    bound,
    token: server.authToken,
    tokenPath,
    store,
    secretStore,
    policy,
    runtime,
    registry,
    runner,
    screenshotStore,
    eventBus,
    server
  };
}

function connectWs(
  url: string,
  headers?: Record<string, string>
): Promise<{
  ws: WebSocket;
  events: EventEnvelope[];
  waitForEvent: (
    predicate: (evt: EventEnvelope) => boolean,
    timeoutMs?: number
  ) => Promise<EventEnvelope>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    const events: EventEnvelope[] = [];
    const waiters: Array<{
      predicate: (evt: EventEnvelope) => boolean;
      resolve: (evt: EventEnvelope) => void;
    }> = [];

    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf8")) as EventEnvelope;
      events.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i]!;
        if (waiter.predicate(parsed)) {
          waiters.splice(i, 1);
          waiter.resolve(parsed);
        }
      }
    });

    ws.once("open", () => {
      cleanupCallbacks.push(
        () =>
          new Promise<void>((res) => {
            if (ws.readyState === WebSocket.CLOSED) {
              res();
              return;
            }
            ws.once("close", () => res());
            ws.close();
          })
      );
      resolve({
        ws,
        events,
        waitForEvent: (predicate, timeoutMs = 5_000) => {
          const existing = events.find(predicate);
          if (existing) {
            return Promise.resolve(existing);
          }
          return new Promise<EventEnvelope>((res, rej) => {
            const timer = setTimeout(() => {
              rej(new Error(`Timed out waiting for WS event`));
            }, timeoutMs);
            waiters.push({
              predicate,
              resolve: (evt) => {
                clearTimeout(timer);
                res(evt);
              }
            });
          });
        }
      });
    });

    ws.once("error", (err) => reject(err));
  });
}

describe("agent-server auth and REST/WS API", () => {
  it("creates 0700 directory and 0600 32-byte hex auth token and reuses it", () => {
    const tmpDir = createTempDir("danzz-auth-");
    const tokenPath = path.join(tmpDir, "nested", "auth.token");

    const first = loadOrCreateAuthToken(tokenPath);
    const second = loadOrCreateAuthToken(tokenPath);

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);

    const dirMode = fs.statSync(path.dirname(tokenPath)).mode & 0o777;
    const fileMode = fs.statSync(tokenPath).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);
  });

  it("enforces bearer auth on protected REST and WS endpoints while leaving /health open", async () => {
    const h = await createTestServerHarness();

    const healthRes = await fetch(`${h.baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ status: "ok" });

    for (const endpoint of [
      "/system/info",
      "/system/capabilities",
      "/displays",
      "/windows",
      "/tools",
      "/tasks",
      "/approvals",
      "/settings",
      "/audit"
    ]) {
      const noAuth = await fetch(`${h.baseUrl}${endpoint}`);
      expect(noAuth.status).toBe(401);

      const badAuth = await fetch(`${h.baseUrl}${endpoint}`, {
        headers: { Authorization: "Bearer wrong-token" }
      });
      expect(badAuth.status).toBe(401);
    }

    // WS upgrade without token or with invalid token must be rejected with 401.
    const wsStatusNoAuth = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(h.wsUrl);
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        reject(new Error("WS should not open without token"));
      });
      ws.once("error", () => {});
    });
    expect(wsStatusNoAuth).toBe(401);

    const wsStatusBadAuth = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${h.wsUrl}?token=bad-token`);
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        reject(new Error("WS should not open with bad token"));
      });
      ws.once("error", () => {});
    });
    expect(wsStatusBadAuth).toBe(401);
  });

  it("rejects arbitrary external Origin headers with 403 and allows loopback/tauri origins", async () => {
    const h = await createTestServerHarness();

    const evilRes = await fetch(`${h.baseUrl}/tools`, {
      headers: {
        Authorization: `Bearer ${h.token}`,
        Origin: "https://evil.example"
      }
    });
    expect(evilRes.status).toBe(403);

    const spoofedRes = await fetch(`${h.baseUrl}/tools`, {
      headers: {
        Authorization: `Bearer ${h.token}`,
        Origin: "http://localhost.evil.com"
      }
    });
    expect(spoofedRes.status).toBe(403);

    for (const origin of [
      "http://127.0.0.1:5173",
      "http://localhost:1420",
      "tauri://localhost",
      "http://tauri.localhost"
    ]) {
      const okRes = await fetch(`${h.baseUrl}/tools`, {
        headers: {
          Authorization: `Bearer ${h.token}`,
          Origin: origin
        }
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("access-control-allow-origin")).toBe(origin);
      expect(okRes.headers.get("vary")).toBe("Origin");
    }
  });

  it("handles CORS OPTIONS preflight for allowed origins with 204 and rejects disallowed origins with 403", async () => {
    const h = await createTestServerHarness();

    const preflightOk = await fetch(`${h.baseUrl}/tasks`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173"
      }
    });
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173"
    );
    expect(preflightOk.headers.get("vary")).toBe("Origin");
    expect(preflightOk.headers.get("access-control-allow-methods")).toBe(
      "GET, POST, PUT, DELETE, OPTIONS"
    );
    expect(preflightOk.headers.get("access-control-allow-headers")).toBe(
      "Authorization, Content-Type, X-Danzz-Client, X-Danzz-Agent"
    );

    const preflightEvil = await fetch(`${h.baseUrl}/tasks`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example"
      }
    });
    expect(preflightEvil.status).toBe(403);
  });

  it("serves system info, capabilities, displays, windows, tools, screenshots, and actions", async () => {
    const h = await createTestServerHarness({ maxScreenshots: 1 });
    const headers = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json"
    };

    const infoRes = await fetch(`${h.baseUrl}/system/info`, { headers });
    expect(infoRes.status).toBe(200);
    expect((await infoRes.json()).platform).toBe("linux");

    const capsRes = await fetch(`${h.baseUrl}/system/capabilities`, { headers });
    expect(capsRes.status).toBe(200);
    expect((await capsRes.json()).capabilities.screen_capture).toBe(true);

    const displaysRes = await fetch(`${h.baseUrl}/displays`, { headers });
    expect(displaysRes.status).toBe(200);
    expect((await displaysRes.json()).displays.length).toBeGreaterThan(0);

    const windowsRes = await fetch(`${h.baseUrl}/windows`, { headers });
    expect(windowsRes.status).toBe(200);
    expect((await windowsRes.json()).windows.length).toBeGreaterThan(0);

    const toolsRes = await fetch(`${h.baseUrl}/tools`, { headers });
    expect(toolsRes.status).toBe(200);
    const toolsJson = (await toolsRes.json()) as { tools: Array<{ name: string }> };
    expect(toolsJson.tools).toHaveLength(23);

    // Screenshot capture + eviction -> 404 NOT_FOUND
    const shot1Res = await fetch(`${h.baseUrl}/screenshots`, {
      method: "POST",
      headers,
      body: JSON.stringify({})
    });
    expect(shot1Res.status).toBe(201);
    const shot1 = (await shot1Res.json()) as { screenshot_id: string };
    expect(shot1.screenshot_id).toBeTruthy();

    const getShot1 = await fetch(
      `${h.baseUrl}/screenshots/${shot1.screenshot_id}`,
      { headers }
    );
    expect(getShot1.status).toBe(200);
    expect((await getShot1.json()).screenshot_id).toBe(shot1.screenshot_id);

    // Capturing a second screenshot evicts the first (maxItems: 1).
    const shot2Res = await fetch(`${h.baseUrl}/screenshots`, {
      method: "POST",
      headers,
      body: JSON.stringify({})
    });
    expect(shot2Res.status).toBe(201);

    const evictedRes = await fetch(
      `${h.baseUrl}/screenshots/${shot1.screenshot_id}`,
      { headers }
    );
    expect(evictedRes.status).toBe(404);
    const evictedBody = (await evictedRes.json()) as { error: { code: string } };
    expect(evictedBody.error.code).toBe("NOT_FOUND");

    // Direct action dispatch + approval binding + action lookup
    const actionBlocked = await fetch(`${h.baseUrl}/actions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tool: "shell.execute",
        arguments: { command: "echo ok" }
      })
    });
    expect(actionBlocked.status).toBe(403);
    const blockedJson = (await actionBlocked.json()) as {
      success: boolean;
      error: { code: string };
      data: { approval_id: string };
      metadata: { request_id: string };
    };
    expect(blockedJson.success).toBe(false);
    expect(blockedJson.error.code).toBe("APPROVAL_REQUIRED");

    const actionLookup = await fetch(
      `${h.baseUrl}/actions/${blockedJson.metadata.request_id}`,
      { headers }
    );
    expect(actionLookup.status).toBe(200);
    expect((await actionLookup.json()).tool_name).toBe("shell.execute");

    const wrongArgsApprove = await fetch(
      `${h.baseUrl}/approvals/${blockedJson.data.approval_id}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          approved: true,
          args: { command: "rm -rf /" }
        })
      }
    );
    expect(wrongArgsApprove.status).toBe(400);

    const rightApprove = await fetch(
      `${h.baseUrl}/approvals/${blockedJson.data.approval_id}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          approved: true,
          args: { command: "echo ok" }
        })
      }
    );
    expect(rightApprove.status).toBe(200);

    const actionApproved = await fetch(`${h.baseUrl}/actions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tool: "shell.execute",
        arguments: { command: "echo ok" },
        approval_id: blockedJson.data.approval_id
      })
    });
    expect(actionApproved.status).toBe(200);
    const approvedJson = (await actionApproved.json()) as {
      success: boolean;
      data: { stdout: string };
    };
    expect(approvedJson.success).toBe(true);
    expect(approvedJson.data.stdout).toBe("ran:echo ok");
  });

  it("streams task lifecycle and resolves approval over REST + WebSocket", async () => {
    let callCount = 0;
    const provider = new MockLLMProvider({
      responder: async () => {
        callCount++;
        if (callCount === 1) {
          return {
            content: "Running shell command",
            tool_calls: [
              {
                id: "call_shell_1",
                type: "function",
                function: {
                  name: "shell.execute",
                  arguments: JSON.stringify({ command: "uname -a" })
                }
              }
            ]
          };
        }
        return { content: "Task finished successfully" };
      }
    });

    const h = await createTestServerHarness({ provider });
    const wsClient = await connectWs(`${h.wsUrl}?token=${h.token}`);
    const headers = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json"
    };

    const createRes = await fetch(`${h.baseUrl}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "Check system uname",
        mode: "autonomous",
        max_steps: 10,
        approval_mode: "risk_based"
      })
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { task_id: string; status: string };
    expect(created.task_id).toBeTruthy();

    const approvalEvt = await wsClient.waitForEvent(
      (evt) => evt.event === "approval.required" && evt.data.task_id === created.task_id
    );
    expect(validateEventEnvelope(approvalEvt).valid).toBe(true);
    const approvalId = approvalEvt.data.approval_id as string;

    const pendingRes = await fetch(`${h.baseUrl}/approvals`, { headers });
    expect(pendingRes.status).toBe(200);
    const pendingJson = (await pendingRes.json()) as {
      approvals: Array<{ id: string }>;
    };
    expect(pendingJson.approvals.some((a) => a.id === approvalId)).toBe(true);

    const resolveRes = await fetch(`${h.baseUrl}/approvals/${approvalId}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approved: true })
    });
    expect(resolveRes.status).toBe(200);

    const completedEvt = await wsClient.waitForEvent(
      (evt) => evt.event === "task.completed" && evt.data.task_id === created.task_id
    );
    expect(validateEventEnvelope(completedEvt).valid).toBe(true);

    const taskRes = await fetch(`${h.baseUrl}/tasks/${created.task_id}`, { headers });
    expect(taskRes.status).toBe(200);
    expect((await taskRes.json()).status).toBe("completed");

    const auditRes = await fetch(
      `${h.baseUrl}/audit?task_id=${created.task_id}&tool_name=shell.execute&limit=10`,
      { headers }
    );
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as {
      logs: Array<{ tool_name: string; decision: string }>;
    };
    expect(auditJson.logs.length).toBeGreaterThanOrEqual(2);
  });

  it("emits task.cancelled when POST /tasks/:id/cancel is called", async () => {
    const provider = new MockLLMProvider({
      responder: async () => ({
        content: "Need approval",
        tool_calls: [
          {
            id: "call_shell_cancel",
            type: "function",
            function: {
              name: "shell.execute",
              arguments: JSON.stringify({ command: "sleep 1" })
            }
          }
        ]
      })
    });

    const h = await createTestServerHarness({ provider });
    const wsClient = await connectWs(h.wsUrl, {
      Authorization: `Bearer ${h.token}`
    });
    const headers = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json"
    };

    const createRes = await fetch(`${h.baseUrl}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Wait for approval then cancel" })
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { task_id: string };

    await wsClient.waitForEvent(
      (evt) => evt.event === "approval.required" && evt.data.task_id === created.task_id
    );

    const cancelRes = await fetch(`${h.baseUrl}/tasks/${created.task_id}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "User cancelled" })
    });
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json()).status).toBe("cancelled");

    const cancelledEvt = await wsClient.waitForEvent(
      (evt) => evt.event === "task.cancelled" && evt.data.task_id === created.task_id
    );
    expect(validateEventEnvelope(cancelledEvt).valid).toBe(true);
  });

  it("fails task with APPROVAL_DENIED when POST /approvals/:id rejects", async () => {
    const provider = new MockLLMProvider({
      responder: async () => ({
        content: "Need approval",
        tool_calls: [
          {
            id: "call_shell_deny",
            type: "function",
            function: {
              name: "shell.execute",
              arguments: JSON.stringify({ command: "echo denied" })
            }
          }
        ]
      })
    });

    const h = await createTestServerHarness({ provider });
    const wsClient = await connectWs(`${h.wsUrl}?token=${h.token}`);
    const headers = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json"
    };

    const createRes = await fetch(`${h.baseUrl}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Deny approval test" })
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { task_id: string };

    const approvalEvt = await wsClient.waitForEvent(
      (evt) => evt.event === "approval.required" && evt.data.task_id === created.task_id
    );
    const approvalId = approvalEvt.data.approval_id as string;

    const denyRes = await fetch(`${h.baseUrl}/approvals/${approvalId}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approved: false })
    });
    expect(denyRes.status).toBe(200);
    expect((await denyRes.json()).status).toBe("denied");

    const failedEvt = await wsClient.waitForEvent(
      (evt) => evt.event === "task.failed" && evt.data.task_id === created.task_id
    );
    expect(failedEvt.data.error_code).toBe("APPROVAL_DENIED");
  });

  it("stores api_key in SecretStore without leaking it in GET /settings and probes provider", async () => {
    const openAiBaseUrl = await startTestOpenAIServer();
    const h = await createTestServerHarness();
    const headers = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json"
    };

    const putRes = await fetch(`${h.baseUrl}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        base_url: openAiBaseUrl,
        model: "gpt-4o-mini",
        approval_mode: "risk_based",
        api_key: "sk-super-secret-value-999"
      })
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as Record<string, unknown>;
    expect(putJson.has_api_key).toBe(true);
    expect(putJson.api_key).toBeUndefined();

    // Secret must reside in SecretStore, never in SQLite.
    expect(await h.secretStore.getSecret("llm_api_key")).toBe(
      "sk-super-secret-value-999"
    );
    expect(h.store.getAllSettings()).not.toHaveProperty("api_key");

    const getRes = await fetch(`${h.baseUrl}/settings`, { headers });
    expect(getRes.status).toBe(200);
    const rawText = await getRes.text();
    expect(rawText).not.toContain("sk-super-secret-value-999");
    const getJson = JSON.parse(rawText) as Record<string, unknown>;
    expect(getJson.has_api_key).toBe(true);
    expect(getJson.api_key).toBeUndefined();
    expect(getJson.base_url).toBe(openAiBaseUrl);
    expect(getJson.model).toBe("gpt-4o-mini");

    const probeRes = await fetch(`${h.baseUrl}/settings/provider/probe`, {
      method: "POST",
      headers,
      body: JSON.stringify({})
    });
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as {
      reachable: boolean;
      models: Array<{ id: string }>;
    };
    expect(probeJson.reachable).toBe(true);
    expect(probeJson.models.some((m) => m.id === "gpt-4o-mini")).toBe(true);
  });

  it("GET /actions/:id resolves recorded actions directly even after 10,000 rows and returns 404 when missing", async () => {
    const h = await createTestServerHarness();
    const headers = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json"
    };

    const missingRes = await fetch(`${h.baseUrl}/actions/call_missing_id`, {
      headers
    });
    expect(missingRes.status).toBe(404);

    // Insert 10,005 rows to ensure lookup is not capped by listToolCalls(10_000).
    for (let i = 0; i < 10_005; i++) {
      h.store.recordToolCall({
        correlation_id: `corr_bulk_${i}`,
        tool_name: "computer.screenshot",
        args: {},
        args_hash: `hash_${i}`,
        caller: "internal",
        success: true,
        duration_ms: 1
      });
    }

    const latest = h.store.recordToolCall({
      correlation_id: "corr_after_10k",
      tool_name: "computer.click",
      args: { x: 5, y: 5 },
      args_hash: "hash_latest",
      caller: "internal",
      success: true,
      duration_ms: 4
    });

    const byIdRes = await fetch(`${h.baseUrl}/actions/${latest.id}`, { headers });
    expect(byIdRes.status).toBe(200);
    const byIdJson = (await byIdRes.json()) as { id: string; tool_name: string };
    expect(byIdJson.id).toBe(latest.id);
    expect(byIdJson.tool_name).toBe("computer.click");

    const byCorrRes = await fetch(`${h.baseUrl}/actions/corr_after_10k`, {
      headers
    });
    expect(byCorrRes.status).toBe(200);
    expect((await byCorrRes.json()).id).toBe(latest.id);
  });

  it("wires ToolRegistry task.get_status and task.cancel to AgentRunner.cancelTask", async () => {
    const provider = new MockLLMProvider({
      responder: async () => ({
        content: "Need approval",
        tool_calls: [
          {
            id: "call_tool_cancel",
            type: "function",
            function: {
              name: "shell.execute",
              arguments: JSON.stringify({ command: "sleep 1" })
            }
          }
        ]
      })
    });

    const h = await createTestServerHarness({ provider });
    const wsClient = await connectWs(`${h.wsUrl}?token=${h.token}`);

    const task = await h.runner.createTask({
      prompt: "Cancel via ToolRegistry"
    });

    await wsClient.waitForEvent(
      (evt) => evt.event === "approval.required" && evt.data.task_id === task.id
    );

    const statusRes = await h.registry.execute<{ status: string }>(
      "task.get_status",
      { task_id: task.id },
      { caller: "internal" }
    );
    expect(statusRes.success).toBe(true);
    expect(statusRes.data?.status).toBe("waiting_approval");

    const cancelRes = await h.registry.execute<{ status: string }>(
      "task.cancel",
      { task_id: task.id, reason: "Aborted by tool" },
      { caller: "internal" }
    );
    expect(cancelRes.success).toBe(true);
    expect(cancelRes.data?.status).toBe("cancelled");
    expect(h.runner.listPendingApprovals(task.id)).toHaveLength(0);

    const cancelledEvt = await wsClient.waitForEvent(
      (evt) => evt.event === "task.cancelled" && evt.data.task_id === task.id
    );
    expect(cancelledEvt.data.reason).toBe("Aborted by tool");

    const missingCancel = await h.registry.execute(
      "task.cancel",
      { task_id: "task_does_not_exist" },
      { caller: "internal" }
    );
    expect(missingCancel.success).toBe(false);
    expect(missingCancel.error?.code).toBe("INVALID_ARGUMENT");
  });

  it("falls back to DEFAULT_BASE_URL and undefined model when settings contain blank strings", async () => {
    const probedInputs: ProbeProviderInput[] = [];
    const h = await createTestServerHarness({
      probeProvider: async (input) => {
        probedInputs.push(input);
        return { models: [] };
      }
    });
    const headers = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json"
    };

    const putRes = await fetch(`${h.baseUrl}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        base_url: "   ",
        model: ""
      })
    });
    expect(putRes.status).toBe(200);

    expect(resolveProviderSettings(h.store)).toEqual({
      baseUrl: "https://api.openai.com/v1",
      model: undefined
    });

    const requestedUrls: string[] = [];
    const dynamicProvider = createDynamicProvider(h.store, h.secretStore, {
      fetchFn: async (input) => {
        requestedUrls.push(String(input));
        return new Response(JSON.stringify({ data: [{ id: "gpt-4o-mini" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
    });

    const models = await dynamicProvider.getModels();
    expect(models.map((m) => m.id)).toEqual(["gpt-4o-mini"]);
    expect(requestedUrls[0]).toBe("https://api.openai.com/v1/models");

    await expect(
      dynamicProvider.chat({
        messages: [{ role: "user", content: "hi" }]
      })
    ).rejects.toThrow(LLMProviderError);

    const probeRes = await fetch(`${h.baseUrl}/settings/provider/probe`, {
      method: "POST",
      headers,
      body: JSON.stringify({})
    });
    expect(probeRes.status).toBe(200);
    expect(probedInputs[0]).toEqual({
      baseUrl: "https://api.openai.com/v1",
      model: undefined,
      activeProbe: false
    });
  });

  it("parses tailscale status JSON, validates allowlisted URLs, and serves remote-access routes", async () => {
    const runningParsed = parseTailscaleStatusJson(
      JSON.stringify({
        Version: "1.104.7",
        BackendState: "Running",
        TailscaleIPs: ["100.64.0.10", "fd7a::1"],
        Self: {
          HostName: "fedora",
          DNSName: "fedora.tail00.ts.net."
        }
      })
    );
    expect(runningParsed).toMatchObject({
      installed: true,
      state: "connected",
      backend_state: "Running",
      version: "1.104.7",
      hostname: "fedora",
      dns_name: "fedora.tail00.ts.net",
      ipv4: "100.64.0.10"
    });

    expect(
      parseTailscaleStatusJson(
        JSON.stringify({ BackendState: "Stopped", TailscaleIPs: ["100.64.0.10"] })
      ).state
    ).toBe("stopped");
    expect(
      parseTailscaleStatusJson(
        JSON.stringify({
          BackendState: "NeedsLogin",
          AuthURL: "https://login.tailscale.com/a/abc123"
        })
      )
    ).toMatchObject({
      state: "needs_login",
      auth_url: "https://login.tailscale.com/a/abc123"
    });

    expect(detectServeEnabledForPort("https://fedora.ts.net\n|-- / proxy http://127.0.0.1:17890", 17890)).toBe(true);
    expect(detectServeEnabledForPort("https://fedora.ts.net\n|-- / proxy http://127.0.0.1:17890", 17890, "fedora.ts.net")).toBe(true);
    expect(detectServeEnabledForPort("https://192.ts.net\n|-- / proxy http://127.0.0.1:17890", 17890, "fedora.ts.net")).toBe(false);
    expect(detectServeEnabledForPort("No serve config", 17890)).toBe(false);

    expect(isAllowedRemoteAccessUrl("https://tailscale.com/download/linux")).toBe(true);
    expect(isAllowedRemoteAccessUrl("https://login.tailscale.com/a/xyz")).toBe(true);
    expect(isAllowedRemoteAccessUrl("http://tailscale.com/download")).toBe(false);
    expect(isAllowedRemoteAccessUrl("https://evil.example/phish")).toBe(false);

    let state: "stopped" | "connected" = "stopped";
    let serveEnabled = false;
    const openedUrls: string[] = [];

    const buildInfo = (port: number): RemoteAccessInfo => ({
      local_url: `http://127.0.0.1:${port}`,
      port,
      username: "alice",
      mcp_entry_path: "/opt/vanta/apps/mcp-server/dist/index.js",
      node_path: "/usr/bin/node",
      tailscale: {
        installed: true,
        state,
        backend_state: state === "connected" ? "Running" : "Stopped",
        version: "1.104.7",
        hostname: "fedora",
        dns_name: "fedora.tail00.ts.net",
        ipv4: "100.64.0.10",
        auth_url: null,
        serve_enabled: serveEnabled,
        serve_url: serveEnabled ? "https://fedora.tail00.ts.net" : null,
        download_url: "https://tailscale.com/download/linux",
        install_command: "curl -fsSL https://tailscale.com/install.sh | sh",
        error: null
      }
    });

    const remoteAccess: RemoteAccessController = {
      getStatus: async (port) => buildInfo(port),
      connectTailscale: async (port) => {
        state = "connected";
        return {
          remote_access: buildInfo(port),
          action_message: "Tailscale connected.",
          auth_url: null
        };
      },
      disconnectTailscale: async (port) => {
        state = "stopped";
        serveEnabled = false;
        return {
          remote_access: buildInfo(port),
          action_message: "Tailscale disconnected."
        };
      },
      setTailscaleServe: async (port, enabled) => {
        serveEnabled = enabled;
        return {
          remote_access: buildInfo(port),
          action_message: enabled ? "Serve enabled." : "Serve disabled."
        };
      },
      openExternalUrl: async (url) => {
        openedUrls.push(url);
      }
    };

    const h = await createTestServerHarness({ remoteAccess });
    const headers = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json"
    };

    const unauth = await fetch(`${h.baseUrl}/remote-access`);
    expect(unauth.status).toBe(401);

    const statusRes = await fetch(`${h.baseUrl}/remote-access`, { headers });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as RemoteAccessInfo;
    expect(statusBody.tailscale.state).toBe("stopped");
    expect(statusBody.llm_configured).toBe(false);

    // Direct POST /actions APPROVAL_REQUIRED emits approval.required over WS and is inspectable via GET /approvals/:id.
    const wsClient = await connectWs(`${h.wsUrl}?token=${h.token}`);
    const actionRes = await fetch(`${h.baseUrl}/actions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "shell.execute", arguments: { command: "echo hi" } })
    });
    expect(actionRes.status).toBe(403);
    const actionJson = (await actionRes.json()) as { data: { approval_id: string } };
    const wsEvt = await wsClient.waitForEvent(
      (evt) => evt.event === "approval.required" && evt.data.approval_id === actionJson.data.approval_id
    );
    expect(wsEvt.data.tool).toBe("shell.execute");
    expect(wsEvt.data.arguments).toEqual({ command: "echo hi" });

    const singleApprRes = await fetch(
      `${h.baseUrl}/approvals/${actionJson.data.approval_id}`,
      { headers }
    );
    expect(singleApprRes.status).toBe(200);
    expect((await singleApprRes.json()).status).toBe("pending");

    const connectRes = await fetch(`${h.baseUrl}/remote-access/tailscale/connect`, {
      method: "POST",
      headers
    });
    expect(connectRes.status).toBe(200);
    const connectJson = (await connectRes.json()) as {
      remote_access: RemoteAccessInfo;
      action_message: string;
    };
    expect(connectJson.remote_access.tailscale.state).toBe("connected");

    const serveRes = await fetch(`${h.baseUrl}/remote-access/tailscale/serve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: true })
    });
    expect(serveRes.status).toBe(200);
    const serveJson = (await serveRes.json()) as {
      remote_access: RemoteAccessInfo;
    };
    expect(serveJson.remote_access.tailscale.serve_enabled).toBe(true);
    expect(serveJson.remote_access.tailscale.serve_url).toBe("https://fedora.tail00.ts.net");

    const badServe = await fetch(`${h.baseUrl}/remote-access/tailscale/serve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: "yes" })
    });
    expect(badServe.status).toBe(400);

    const openBad = await fetch(`${h.baseUrl}/remote-access/open-url`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "https://evil.example/payload" })
    });
    expect(openBad.status).toBe(400);

    const openOk = await fetch(`${h.baseUrl}/remote-access/open-url`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "https://tailscale.com/download/linux" })
    });
    expect(openOk.status).toBe(200);
    expect(openedUrls).toEqual(["https://tailscale.com/download/linux"]);
  });

  it("enforces external_agent_mode=approve with WS approval_required and allows once approved", async () => {
    const h = await createTestServerHarness();
    const uiHeaders = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json",
      "X-Danzz-Client": "desktop-ui"
    };

    const modeRes = await fetch(`${h.baseUrl}/settings`, {
      method: "PUT",
      headers: uiHeaders,
      body: JSON.stringify({ external_agent_mode: "approve" })
    });
    expect(modeRes.status).toBe(200);

    const wsClient = await connectWs(`${h.wsUrl}?token=${h.token}`);

    // External agent request without desktop-ui header is held for approval.
    const blockedRes = await fetch(`${h.baseUrl}/system/info`, {
      headers: {
        Authorization: `Bearer ${h.token}`,
        "X-Danzz-Agent": "Oline"
      }
    });
    expect(blockedRes.status).toBe(403);
    const blockedJson = (await blockedRes.json()) as {
      error: { code: string };
      data: { client_id: string; status: string };
    };
    expect(blockedJson.error.code).toBe("APPROVAL_REQUIRED");
    expect(blockedJson.data.status).toBe("pending");

    const wsEvt = await wsClient.waitForEvent(
      (evt) =>
        evt.event === "external_agent.approval_required" &&
        evt.data.id === blockedJson.data.client_id
    );
    expect(wsEvt.data.label).toBe("Oline");

    // Operator approves external agent.
    const approveRes = await fetch(
      `${h.baseUrl}/external-agents/${blockedJson.data.client_id}`,
      {
        method: "POST",
        headers: uiHeaders,
        body: JSON.stringify({ approved: true })
      }
    );
    expect(approveRes.status).toBe(200);

    // Subsequent requests from Oline now succeed.
    const okRes = await fetch(`${h.baseUrl}/system/info`, {
      headers: {
        Authorization: `Bearer ${h.token}`,
        "X-Danzz-Agent": "Oline"
      }
    });
    expect(okRes.status).toBe(200);
  });

  it("supports operator YOLO mode for shell.execute while blocking external self-escalation", async () => {
    const h = await createTestServerHarness();
    const uiHeaders = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json",
      "X-Danzz-Client": "desktop-ui"
    };
    const extHeaders = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json",
      "X-Danzz-Agent": "Oline"
    };

    // External caller cannot self-escalate to yolo when operator setting is risk_based.
    const blocked = await fetch(`${h.baseUrl}/actions`, {
      method: "POST",
      headers: extHeaders,
      body: JSON.stringify({
        tool: "shell.execute",
        arguments: { command: "echo nope" },
        approval_mode: "yolo"
      })
    });
    expect(blocked.status).toBe(403);

    // Task YOLO alone does NOT auto-approve direct /actions.
    const setTaskYolo = await fetch(`${h.baseUrl}/settings`, {
      method: "PUT",
      headers: uiHeaders,
      body: JSON.stringify({ approval_mode: "yolo" })
    });
    expect(setTaskYolo.status).toBe(200);
    const stillBlocked = await fetch(`${h.baseUrl}/actions`, {
      method: "POST",
      headers: extHeaders,
      body: JSON.stringify({
        tool: "shell.execute",
        arguments: { command: "echo still-blocked" }
      })
    });
    expect(stillBlocked.status).toBe(403);

    // Operator explicitly enables YOLO mode for Direct Actions.
    const setYolo = await fetch(`${h.baseUrl}/settings`, {
      method: "PUT",
      headers: uiHeaders,
      body: JSON.stringify({ direct_actions_approval_mode: "yolo" })
    });
    expect(setYolo.status).toBe(200);

    // Now shell.execute runs immediately without waiting for approval.
    const allowed = await fetch(`${h.baseUrl}/actions`, {
      method: "POST",
      headers: extHeaders,
      body: JSON.stringify({
        tool: "shell.execute",
        arguments: { command: "echo yolo-ok" }
      })
    });
    expect(allowed.status).toBe(200);
    const allowedJson = (await allowed.json()) as {
      success: boolean;
      data: { stdout: string };
    };
    expect(allowedJson.success).toBe(true);
    expect(allowedJson.data.stdout).toBe("ran:echo yolo-ok");
  });

  it("streams MJPEG frames on GET /api/v1/stream with auth, param validation, and clean disconnect", async () => {
    const h = await createTestServerHarness();

    // Rejects missing auth token.
    const unauth = await fetch(`${h.baseUrl}/stream`);
    expect(unauth.status).toBe(401);

    // Rejects invalid fps / quality params.
    const badFps = await fetch(`${h.baseUrl}/stream?fps=120`, {
      headers: { Authorization: `Bearer ${h.token}` }
    });
    expect(badFps.status).toBe(400);

    const badQuality = await fetch(`${h.baseUrl}/stream?quality=10`, {
      headers: { Authorization: `Bearer ${h.token}` }
    });
    expect(badQuality.status).toBe(400);

    // Streams valid multipart/x-mixed-replace JPEG frames via query token and stops cleanly on abort.
    const controller = new AbortController();
    const res = await fetch(
      `${h.baseUrl}/stream?token=${encodeURIComponent(h.token)}&fps=5&max_width=640&quality=70`,
      { signal: controller.signal }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("multipart/x-mixed-replace");
    expect(res.headers.get("content-type")).toContain("boundary=danzzframe");

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const firstChunk = await reader!.read();
    expect(firstChunk.done).toBe(false);
    const text = Buffer.from(firstChunk.value!).toString("latin1");
    expect(text).toContain("--danzzframe\r\n");
    expect(text).toContain("Content-Type: image/jpeg\r\n");
    expect(text).toContain("Content-Length:");

    controller.abort();
    await reader!.cancel().catch(() => {});
  });

  it("enforces blocked_apps privacy policy across launch, input, and windows even in YOLO mode", async () => {
    const h = await createTestServerHarness();
    const uiHeaders = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json",
      "X-Danzz-Client": "desktop-ui"
    };

    // Enable YOLO mode AND exclude "editor" (FakeDesktopRuntime has a focused "editor" window).
    const putRes = await fetch(`${h.baseUrl}/settings`, {
      method: "PUT",
      headers: uiHeaders,
      body: JSON.stringify({
        approval_mode: "yolo",
        blocked_apps: ["editor", "telegram"]
      })
    });
    expect(putRes.status).toBe(200);

    // 1. Excluded app is hidden from GET /windows.
    const winRes = await fetch(`${h.baseUrl}/windows`, { headers: uiHeaders });
    expect(winRes.status).toBe(200);
    const winJson = (await winRes.json()) as { windows: Array<{ app_name: string }> };
    expect(winJson.windows.some((w) => w.app_name.toLowerCase().includes("editor"))).toBe(false);

    // 2. Launching an excluded app is hard-denied even in YOLO mode.
    const launchRes = await fetch(`${h.baseUrl}/actions`, {
      method: "POST",
      headers: uiHeaders,
      body: JSON.stringify({
        tool: "process.launch",
        arguments: { command: "telegram-desktop" }
      })
    });
    expect(launchRes.status).toBe(403);
    const launchJson = (await launchRes.json()) as { error: { code: string } };
    expect(launchJson.error.code).toBe("PERMISSION_DENIED");
  });

  it("detects local OpenCode/Hermes/OMP providers without leaking keys and connects in one click", async () => {
    const openAiBaseUrl = await startTestOpenAIServer();
    const fakeHome = createTempDir("vanta-fake-home-");

    // Seed OpenCode, Hermes, and OMP configs in fakeHome.
    fs.mkdirSync(path.join(fakeHome, ".config", "opencode"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".config", "opencode", "opencode.json"),
      JSON.stringify({
        model: "VansRoute/coding",
        provider: {
          VansRoute: {
            name: "VansRoute",
            options: {
              baseURL: openAiBaseUrl,
              apiKey: "sk-opencode-secret-xyz"
            },
            models: {
              coding: { name: "Coding" }
            }
          }
        }
      })
    );

    fs.mkdirSync(path.join(fakeHome, ".hermes"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".hermes", "config.yaml"),
      [
        "model:",
        "  default: hermes-coding",
        "  provider: custom",
        `  base_url: ${openAiBaseUrl}`,
        "  api_key: sk-hermes-secret-abc"
      ].join("\n")
    );

    fs.mkdirSync(path.join(fakeHome, ".omp", "agent"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".omp", "agent", "models.yml"),
      [
        "providers:",
        "  myco:",
        `    baseUrl: ${openAiBaseUrl}`,
        "    apiKey: sk-omp-secret-999",
        "    api: openai-responses",
        "    models:",
        "      - id: omp-coding"
      ].join("\n")
    );

    const detector = createLocalProviderDetector({
      homeDir: fakeHome,
      probeTimeoutMs: 1000,
      openCodeHopBinaryPath: "/usr/local/bin/opencode-hop",
      listOpenCodeHopModelsFn: async () => [
        "tokenharbor/deepseek-v4-flash:free",
        "tokenharbor/claude-sonnet-5.5",
        "opencode/big-pickle"
      ]
    });
    const h = await createTestServerHarness({ providerDetector: detector });
    const uiHeaders = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json",
      "X-Danzz-Client": "desktop-ui"
    };

    const detectRes = await fetch(`${h.baseUrl}/settings/provider/detect`, {
      headers: uiHeaders
    });
    expect(detectRes.status).toBe(200);
    const detectRaw = await detectRes.text();
    // Raw API keys must never be leaked in detection responses.
    expect(detectRaw).not.toContain("sk-opencode-secret-xyz");
    expect(detectRaw).not.toContain("sk-hermes-secret-abc");
    expect(detectRaw).not.toContain("sk-omp-secret-999");

    const detectJson = JSON.parse(detectRaw) as {
      providers: Array<{
        id: string;
        name: string;
        base_url: string;
        default_model: string | null;
        has_api_key: boolean;
        reachable: boolean;
        models_count: number;
      }>;
    };
    const ids = detectJson.providers.map((p) => p.id);
    expect(ids).toContain("opencode-hop:cli");
    expect(ids).toContain("opencode:vansroute");
    expect(ids).toContain("hermes:default");
    expect(ids).toContain("omp:myco");

    const hopEntry = detectJson.providers.find((p) => p.id === "opencode-hop:cli");
    expect(hopEntry?.name).toBe("OpenCode-Hop (CLI)");
    expect(hopEntry?.base_url).toBe("cli://opencode-hop");
    expect(hopEntry?.default_model).toBe("tokenharbor/deepseek-v4-flash:free");
    expect(hopEntry?.models_count).toBe(3);
    expect(hopEntry?.reachable).toBe(true);

    const openCodeEntry = detectJson.providers.find((p) => p.id === "opencode:vansroute");
    expect(openCodeEntry?.reachable).toBe(true);
    expect(openCodeEntry?.has_api_key).toBe(true);
    expect(openCodeEntry?.default_model).toBe("coding");

    // 1-click connect persists base_url + model to SQLite and api_key to SecretStore.
    const connectRes = await fetch(`${h.baseUrl}/settings/provider/connect`, {
      method: "POST",
      headers: uiHeaders,
      body: JSON.stringify({ provider_id: "opencode:vansroute" })
    });
    expect(connectRes.status).toBe(200);
    const connectRaw = await connectRes.text();
    expect(connectRaw).not.toContain("sk-opencode-secret-xyz");

    const connectJson = JSON.parse(connectRaw) as {
      settings: { base_url: string; model: string; has_api_key: boolean };
      probe: { reachable: boolean; models: Array<{ id: string }> };
    };
    expect(connectJson.settings.base_url).toBe(openAiBaseUrl);
    expect(connectJson.settings.model).toBe("coding");
    expect(connectJson.settings.has_api_key).toBe(true);
    expect(connectJson.probe.reachable).toBe(true);
    expect(connectJson.probe.models[0]?.id).toBe("gpt-4o-mini");
    expect(await h.secretStore.getSecret("llm_api_key")).toBe("sk-opencode-secret-xyz");

    // Test LLM prompt endpoint runs cleanly and returns reply + latency.
    const testServer = await createTestServerHarness({
      testProvider: async ({ model }) => ({
        model: model ?? "coding",
        reply: "OK",
        finish_reason: "stop"
      })
    });
    const testRes = await fetch(`${testServer.baseUrl}/settings/provider/test`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${testServer.token}`,
        "Content-Type": "application/json",
        "X-Danzz-Client": "desktop-ui"
      },
      body: JSON.stringify({ model: "coding" })
    });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as {
      ok: boolean;
      model: string;
      reply: string;
      duration_ms: number;
    };
    expect(testJson.ok).toBe(true);
    expect(testJson.model).toBe("coding");
    expect(testJson.reply).toBe("OK");
    expect(typeof testJson.duration_ms).toBe("number");
  });

  it("enforces allowed_displays across GET /displays, GET /stream, and computer.click even in YOLO", async () => {
    const h = await createTestServerHarness();
    const uiHeaders = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json",
      "X-Danzz-Client": "desktop-ui"
    };

    // Restrict AI access to a specific display ID ("HDMI-5"); FakeDesktopRuntime has "display-1".
    const putRes = await fetch(`${h.baseUrl}/settings`, {
      method: "PUT",
      headers: uiHeaders,
      body: JSON.stringify({
        direct_actions_approval_mode: "yolo",
        allowed_displays: ["HDMI-5"]
      })
    });
    expect(putRes.status).toBe(200);

    // Filtered GET /displays hides "display-1", while ?all=1 for Desktop UI still lists it.
    const filteredDisplays = (await (
      await fetch(`${h.baseUrl}/displays`, { headers: uiHeaders })
    ).json()) as { displays: Array<{ id: string }> };
    expect(filteredDisplays.displays).toHaveLength(0);

    const allDisplays = (await (
      await fetch(`${h.baseUrl}/displays?all=1`, { headers: uiHeaders })
    ).json()) as { displays: Array<{ id: string }> };
    expect(allDisplays.displays.length).toBeGreaterThan(0);
    const hiddenId = allDisplays.displays[0]!.id;

    // Stream and click on excluded display are rejected with 403 PERMISSION_DENIED.
    const streamDenied = await fetch(
      `${h.baseUrl}/stream?display_id=${encodeURIComponent(hiddenId)}`,
      { headers: uiHeaders }
    );
    expect(streamDenied.status).toBe(403);

    const clickDenied = await fetch(`${h.baseUrl}/actions`, {
      method: "POST",
      headers: uiHeaders,
      body: JSON.stringify({
        tool: "computer.click",
        arguments: { x: 100, y: 100, display_id: hiddenId }
      })
    });
    expect(clickDenied.status).toBe(403);
    const clickJson = (await clickDenied.json()) as { error: { code: string } };
    expect(clickJson.error.code).toBe("PERMISSION_DENIED");
  });

  it("serves Streamable HTTP MCP on POST /api/v1/mcp and respects security_profile + tool_policies", async () => {
    const h = await createTestServerHarness();
    const headers = {
      Authorization: `Bearer ${h.token}`,
      "Content-Type": "application/json"
    };

    const initRes = await fetch(`${h.baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
    expect(initJson.result.serverInfo.name).toBe("vanta");

    const listAllRes = await fetch(`${h.baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
    });
    const listAllJson = (await listAllRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listAllJson.result.tools).toHaveLength(25);

    // Switch to read_only + deny process.list -> tools/list dynamically hides interact/execute + denied tools
    const putRes = await fetch(`${h.baseUrl}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        security_profile: "read_only",
        tool_policies: { "process.list": "deny" }
      })
    });
    expect(putRes.status).toBe(200);

    const listFilteredRes = await fetch(`${h.baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })
    });
    const listFilteredJson = (await listFilteredRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    const filteredNames = listFilteredJson.result.tools.map((t) => t.name);
    expect(filteredNames).toContain("computer.screenshot");
    expect(filteredNames).not.toContain("computer.click");
    expect(filteredNames).not.toContain("process.list");

    // Calling computer.screenshot over HTTP MCP returns native MCP image content block
    const shotRes = await fetch(`${h.baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "computer.screenshot", arguments: {} }
      })
    });
    const shotJson = (await shotRes.json()) as {
      result: { isError?: boolean; content: Array<{ type: string }> };
    };
    expect(shotJson.result.isError).not.toBe(true);
    expect(shotJson.result.content.some((c) => c.type === "image")).toBe(true);
  });
});
