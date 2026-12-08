import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  validateEventEnvelope,
  type ChatInput,
  type EventEnvelope,
  type ScreenCapture
} from "@danzz/contracts";
import { DesktopRuntimeError, FakeDesktopRuntime } from "@danzz/runtime-client";
import { EphemeralScreenshotStore, FakeOcrEngine } from "@danzz/vision";
import {
  AgentRunner,
  EventBus,
  InMemorySecretStore,
  LLMProviderError,
  MockLLMProvider,
  OpenAICompatProvider,
  PolicyEngine,
  SqliteStore,
  ToolRegistry,
  buildOpenAITools,
  type ShellExecutor
} from "../src/index.js";

const openServers: http.Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

async function startTestHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}/v1`;
}

function createHarness(options: {
  provider: MockLLMProvider;
  shellExecutor?: ShellExecutor;
  screenshotGenerator?: (opts?: unknown, callIndex?: number) => ScreenCapture;
  maxSteps?: number;
  maxRetries?: number;
  toolTimeoutMs?: number;
  approvalTimeoutMs?: number;
  clickError?: Error;
}) {
  const store = new SqliteStore(":memory:");
  const policy = new PolicyEngine(store);
  const runtime = new FakeDesktopRuntime({
    screenshotGenerator: options.screenshotGenerator
  });
  if (options.clickError) {
    const err = options.clickError;
    const origClick = runtime.click.bind(runtime);
    runtime.click = async (clickOpts) => {
      await origClick(clickOpts).catch(() => {});
      throw err;
    };
  }
  const screenshotStore = new EphemeralScreenshotStore();
  const ocrEngine = new FakeOcrEngine([
    { text: "Submit", confidence: 0.98, bounds: { x: 100, y: 100, width: 60, height: 24 } }
  ]);
  const shellExecutor: ShellExecutor = options.shellExecutor ?? {
    execute: vi.fn(async () => ({
      exit_code: 0,
      stdout: "ok",
      stderr: "",
      truncated: false
    }))
  };
  const registry = new ToolRegistry({
    store,
    policy,
    runtime,
    screenshotStore,
    ocrEngine,
    shellExecutor
  });
  const eventBus = new EventBus();
  const events: EventEnvelope[] = [];
  eventBus.onAny((evt) => {
    events.push(evt);
  });

  const runner = new AgentRunner({
    store,
    policy,
    registry,
    provider: options.provider,
    eventBus,
    model: "gpt-4o-test",
    maxSteps: options.maxSteps,
    maxRetries: options.maxRetries,
    toolTimeoutMs: options.toolTimeoutMs,
    approvalTimeoutMs: options.approvalTimeoutMs
  });

  return { store, policy, runtime, registry, eventBus, events, runner, shellExecutor };
}

function assertAllEventsValid(events: EventEnvelope[]): void {
  expect(events.length).toBeGreaterThan(0);
  for (const envelope of events) {
    const validation = validateEventEnvelope(envelope);
    expect(validation.valid, `Invalid event ${envelope.event}: ${validation.errors.join(", ")}`).toBe(
      true
    );
  }
}

describe("EventBus", () => {
  it("emits schema-valid EventEnvelopes, supports unsubscribe, and redacts secrets", () => {
    const bus = new EventBus();
    const received: EventEnvelope[] = [];
    const specific: EventEnvelope[] = [];

    const offAny = bus.onAny((evt) => received.push(evt));
    const offSpecific = bus.on("agent.tool_call", (evt) => specific.push(evt));

    bus.emit("agent.tool_call", {
      task_id: "task_1",
      tool: "process.launch",
      arguments: { command: "app", api_key: "sk-secret-value" }
    });

    expect(received).toHaveLength(1);
    expect(specific).toHaveLength(1);
    assertAllEventsValid(received);
    expect(JSON.stringify(received[0])).not.toContain("sk-secret-value");
    expect((received[0]!.data.arguments as Record<string, unknown>).api_key).toBe("[REDACTED]");

    offAny();
    offSpecific();
    bus.emit("task.started", { task_id: "task_1" });
    expect(received).toHaveLength(1);
    expect(specific).toHaveLength(1);
  });
});

describe("OpenAICompatProvider", () => {
  it("fetches /models, probes capabilities, and validates connection", async () => {
    const baseUrl = await startTestHttpServer((req, _body, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "gpt-4o-mini",
                context_length: 128000,
                capabilities: { vision: true, tools: true, streaming: true }
              },
              {
                id: "llama-3-8b-text",
                context_length: 8192
              }
            ]
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    const secrets = new InMemorySecretStore();
    await secrets.setSecret("llm_api_key", "sk-live-secret-1");

    const provider = new OpenAICompatProvider({
      baseUrl,
      model: "gpt-4o-mini",
      secretStore: secrets
    });

    expect(await provider.validateConnection()).toBe(true);
    const models = await provider.getModels();
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      id: "gpt-4o-mini",
      capabilities: {
        supports_vision: true,
        supports_tools: true,
        supports_streaming: true,
        max_context_tokens: 128000
      }
    });

    const probed = await provider.probeCapabilities("gpt-4o-mini");
    expect(probed.id).toBe("gpt-4o-mini");
    expect(probed.capabilities.supports_vision).toBe(true);
    expect(probed.capabilities.supports_tools).toBe(true);
  });

  it("sends multimodal chat requests with dynamic bearer key from SecretStore, tools, and handles streaming & abort", async () => {
    const seenAuthHeaders: string[] = [];
    const seenBodies: Record<string, unknown>[] = [];

    const baseUrl = await startTestHttpServer((req, body, res) => {
      seenAuthHeaders.push(req.headers.authorization ?? "");
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        seenBodies.push(parsed);

        if (parsed.stream === true) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "chunk_1",
              choices: [{ delta: { content: "Hello " }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chunk_2",
              choices: [{ delta: { content: "world" }, finish_reason: "stop" }]
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if ((parsed.messages as Array<{ content: string }>).some((m) => String(m.content).includes("SLOW"))) {
          // Hold open until client aborts.
          return;
        }

        if (seenAuthHeaders[seenAuthHeaders.length - 1] === "Bearer sk-bad") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Invalid key sk-bad" } }));
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chat_1",
            model: "gpt-4o",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "computer.click",
                        arguments: JSON.stringify({ x: 10, y: 20 })
                      }
                    }
                  ]
                },
                finish_reason: "tool_calls"
              }
            ]
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    const secrets = new InMemorySecretStore();
    await secrets.setSecret("llm_api_key", "sk-first-secret");

    const store = new SqliteStore(":memory:");
    const registry = new ToolRegistry({
      store,
      policy: new PolicyEngine(store),
      runtime: new FakeDesktopRuntime()
    });
    const tools = buildOpenAITools(registry.listTools());

    const provider = new OpenAICompatProvider({
      baseUrl,
      model: "gpt-4o",
      secretStore: secrets
    });

    const chatRes = await provider.chat({
      model: "gpt-4o",
      tools,
      messages: [
        { role: "system", content: "System" },
        {
          role: "user",
          content: [
            { type: "text", text: "Click button" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "high" } }
          ]
        }
      ]
    });

    expect(seenAuthHeaders[0]).toBe("Bearer sk-first-secret");
    expect(chatRes.finish_reason).toBe("tool_calls");
    expect(chatRes.tool_calls?.[0]?.function.name).toBe("computer.click");
    expect((seenBodies[0]!.tools as unknown[]).length).toBe(18);

    // Rotate secret dynamically and confirm provider uses new key and redacts errors.
    await secrets.setSecret("llm_api_key", "sk-bad");
    await expect(
      provider.chat({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] })
    ).rejects.toThrow();

    await secrets.setSecret("llm_api_key", "sk-second-secret");
    const streamed: string[] = [];
    for await (const chunk of provider.stream({
      model: "gpt-4o",
      messages: [{ role: "user", content: "stream" }]
    })) {
      if (chunk.delta_content) streamed.push(chunk.delta_content);
    }
    expect(streamed.join("")).toBe("Hello world");
    expect(seenAuthHeaders[seenAuthHeaders.length - 1]).toBe("Bearer sk-second-secret");

    // AbortSignal cancellation.
    const abortController = new AbortController();
    setTimeout(() => abortController.abort(), 30);
    await expect(
      provider.chat(
        { model: "gpt-4o", messages: [{ role: "user", content: "SLOW" }] },
        { signal: abortController.signal }
      )
    ).rejects.toThrow(/abort|cancel/i);
  });

  it("returns false from validateConnection when endpoint is unreachable", async () => {
    const provider = new OpenAICompatProvider({
      baseUrl: "http://127.0.0.1:1/v1",
      timeoutMs: 200
    });
    expect(await provider.validateConnection()).toBe(false);
  });

  it("classifies request timeouts as TIMEOUT rather than INTERNAL_ERROR", async () => {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const baseUrl = await startTestHttpServer((req, _body, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        // Delay past timeoutMs without responding immediately.
        const t = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                id: "late",
                choices: [{ message: { role: "assistant", content: "too late" }, finish_reason: "stop" }]
              })
            );
          }
        }, 500);
        t.unref();
        timers.push(t);
        return;
      }
      res.writeHead(404).end();
    });

    const provider = new OpenAICompatProvider({
      baseUrl,
      model: "gpt-4o",
      timeoutMs: 40
    });

    let caught: unknown;
    try {
      await provider.chat({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hello" }]
      });
    } catch (err) {
      caught = err;
    } finally {
      for (const t of timers) clearTimeout(t);
    }

    expect(caught).toBeInstanceOf(LLMProviderError);
    expect((caught as LLMProviderError).code).toBe("TIMEOUT");
    expect((caught as LLMProviderError).retryable).toBe(true);
  });
});

describe("AgentRunner", () => {
  it("completes multi-step task with untrusted prompt framing, semantic tool call, post-action verification, and unchanged image dedup", async () => {
    const identicalImage = Buffer.from("same-frame-bytes").toString("base64");
    const capturedInputs: ChatInput[] = [];

    const provider = new MockLLMProvider({
      responses: [
        (input) => {
          capturedInputs.push(structuredClone(input));
          return {
            id: "r1",
            model: "gpt-4o-test",
            content: null,
            finish_reason: "tool_calls",
            tool_calls: [
              {
                id: "tc_1",
                type: "function",
                function: {
                  name: "accessibility.click_element",
                  arguments: JSON.stringify({ element_id: "el_0", action: "invoke" })
                }
              }
            ]
          };
        },
        (input) => {
          capturedInputs.push(structuredClone(input));
          return {
            id: "r2",
            model: "gpt-4o-test",
            content: "Clicked element el_0 and verified frame remained stable.",
            finish_reason: "stop"
          };
        }
      ]
    });

    const { store, runtime, events, runner } = createHarness({
      provider,
      screenshotGenerator: (_opts, callIndex) => ({
        screenshot_id: `shot_${callIndex ?? 1}`,
        image_data: identicalImage,
        mime_type: "image/png",
        width: 1920,
        height: 1080,
        display_id: "DP-1"
      })
    });

    const task = await runner.createTask({ prompt: "Activate the terminal frame" });
    expect(task.status).toBe("queued");

    const done = await runner.waitForTask(task.id);
    expect(done.status).toBe("completed");
    expect(done.step_count).toBe(2);
    expect(JSON.parse(done.result_json ?? "{}")).toMatchObject({
      content: "Clicked element el_0 and verified frame remained stable."
    });

    // System prompt framing checks.
    const systemMsg = capturedInputs[0]!.messages[0]!;
    expect(systemMsg.role).toBe("system");
    expect(String(systemMsg.content)).toContain("[UNTRUSTED_DESKTOP_OBSERVATION]");
    expect(String(systemMsg.content)).toMatch(/accessibility\.\*/i);

    // Step 1 user message includes image_url; step 2 post-action observation skips unchanged pixels.
    const step1User = capturedInputs[0]!.messages[1]!;
    expect(Array.isArray(step1User.content)).toBe(true);
    expect(
      (step1User.content as Array<{ type: string }>).some((p) => p.type === "image_url")
    ).toBe(true);

    const step2Msgs = capturedInputs[1]!.messages;
    const postActionObsMsg = step2Msgs[step2Msgs.length - 1]!;
    expect(postActionObsMsg.role).toBe("user");
    expect(typeof postActionObsMsg.content).toBe("string");
    expect(String(postActionObsMsg.content)).toContain("[UNTRUSTED_DESKTOP_OBSERVATION]");

    // Post-action screenshot was captured after clickElement.
    const runtimeMethods = runtime.getCallHistory().map((c) => c.method);
    const clickIdx = runtimeMethods.indexOf("clickElement");
    const lastCaptureIdx = runtimeMethods.lastIndexOf("captureScreen");
    expect(clickIdx).toBeGreaterThan(-1);
    expect(lastCaptureIdx).toBeGreaterThan(clickIdx);

    // Events are schema-valid and screenshots never leak image_data.
    assertAllEventsValid(events);
    const eventNames = events.map((e) => e.event);
    expect(eventNames).toContain("task.created");
    expect(eventNames).toContain("task.started");
    expect(eventNames).toContain("desktop.screenshot");
    expect(eventNames).toContain("agent.tool_call");
    expect(eventNames).toContain("agent.tool_result");
    expect(eventNames).toContain("task.completed");

    for (const evt of events.filter((e) => e.event === "desktop.screenshot")) {
      expect("image_data" in evt.data).toBe(false);
    }

    expect(store.getTask(task.id)?.status).toBe("completed");
  });

  it("pauses on APPROVAL_REQUIRED, resumes with exact bound args when approved, and completes", async () => {
    const executeSpy = vi.fn(async () => ({
      exit_code: 0,
      stdout: "hello",
      stderr: "",
      truncated: false
    }));

    const provider = new MockLLMProvider({
      responses: [
        {
          id: "r1",
          model: "gpt-4o-test",
          content: null,
          finish_reason: "tool_calls",
          tool_calls: [
            {
              id: "tc_shell",
              type: "function",
              function: {
                name: "shell.execute",
                arguments: JSON.stringify({ command: "echo hello" })
              }
            }
          ]
        },
        {
          id: "r2",
          model: "gpt-4o-test",
          content: "Shell command completed.",
          finish_reason: "stop"
        }
      ]
    });

    const { events, eventBus, runner, store } = createHarness({
      provider,
      shellExecutor: { execute: executeSpy }
    });

    const approvalReady = new Promise<string>((resolve) => {
      eventBus.on("approval.required", (evt) => {
        resolve(String(evt.data.approval_id));
      });
    });

    const task = await runner.createTask({ prompt: "Run echo hello" });
    const approvalId = await approvalReady;

    expect(store.getTask(task.id)?.status).toBe("waiting_approval");
    expect(runner.listPendingApprovals(task.id)).toHaveLength(1);
    expect(executeSpy).not.toHaveBeenCalled();

    await runner.resolveApproval(approvalId, true);

    const finished = await runner.waitForTask(task.id);
    expect(finished.status).toBe("completed");
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(executeSpy).toHaveBeenCalledWith({
      command: "echo hello",
      cwd: undefined,
      timeout_ms: undefined
    });

    assertAllEventsValid(events);
    expect(events.map((e) => e.event)).toContain("approval.resolved");
  });

  it("halts task cleanly and never executes tool when approval is denied", async () => {
    const executeSpy = vi.fn(async () => ({
      exit_code: 0,
      stdout: "nope",
      stderr: "",
      truncated: false
    }));

    const provider = new MockLLMProvider({
      responses: [
        {
          id: "r1",
          model: "gpt-4o-test",
          content: null,
          finish_reason: "tool_calls",
          tool_calls: [
            {
              id: "tc_shell",
              type: "function",
              function: {
                name: "shell.execute",
                arguments: JSON.stringify({ command: "rm -rf /tmp/x" })
              }
            }
          ]
        },
        {
          id: "r2",
          model: "gpt-4o-test",
          content: "Should never reach step 2",
          finish_reason: "stop"
        }
      ]
    });

    const { events, eventBus, runner, store } = createHarness({
      provider,
      shellExecutor: { execute: executeSpy }
    });

    const approvalReady = new Promise<string>((resolve) => {
      eventBus.on("approval.required", (evt) => {
        resolve(String(evt.data.approval_id));
      });
    });

    const task = await runner.createTask({ prompt: "Delete temp file" });
    const approvalId = await approvalReady;

    await runner.resolveApproval(approvalId, false);
    const finished = await runner.waitForTask(task.id);

    expect(finished.status).toBe("failed");
    expect(finished.error_code).toBe("APPROVAL_DENIED");
    expect(executeSpy).not.toHaveBeenCalled();
    expect(provider.getCalls()).toHaveLength(1);
    expect(store.getTask(task.id)?.status).toBe("failed");
    assertAllEventsValid(events);
    expect(events.map((e) => e.event)).toContain("task.failed");
  });

  it("cancels immediately while waiting for approval without executing tool (Review Focus #4)", async () => {
    const executeSpy = vi.fn(async () => ({
      exit_code: 0,
      stdout: "nope",
      stderr: "",
      truncated: false
    }));

    const provider = new MockLLMProvider({
      responses: [
        {
          id: "r1",
          model: "gpt-4o-test",
          content: null,
          finish_reason: "tool_calls",
          tool_calls: [
            {
              id: "tc_shell",
              type: "function",
              function: {
                name: "shell.execute",
                arguments: JSON.stringify({ command: "echo should_not_run" })
              }
            }
          ]
        }
      ]
    });

    const { events, eventBus, runner, store } = createHarness({
      provider,
      shellExecutor: { execute: executeSpy }
    });

    const approvalReady = new Promise<string>((resolve) => {
      eventBus.on("approval.required", (evt) => {
        resolve(String(evt.data.approval_id));
      });
    });

    const task = await runner.createTask({ prompt: "Run guarded command" });
    await approvalReady;

    const cancelled = await runner.cancelTask(task.id, "User aborted");
    expect(cancelled.status).toBe("cancelled");

    const finished = await runner.waitForTask(task.id);
    expect(finished.status).toBe("cancelled");
    expect(executeSpy).not.toHaveBeenCalled();
    expect(runner.listPendingApprovals(task.id)).toHaveLength(0);
    expect(store.getTask(task.id)?.status).toBe("cancelled");
    assertAllEventsValid(events);
    expect(events.map((e) => e.event)).toContain("task.cancelled");
  });

  it("cancels mid-flight between steps and aborts LLM call without further tool execution (Review Focus #4)", async () => {
    const provider = new MockLLMProvider({
      responses: [
        {
          id: "r1",
          model: "gpt-4o-test",
          content: null,
          finish_reason: "tool_calls",
          tool_calls: [
            {
              id: "tc_1",
              type: "function",
              function: {
                name: "computer.click",
                arguments: JSON.stringify({ x: 100, y: 100 })
              }
            }
          ]
        },
        {
          id: "r2",
          model: "gpt-4o-test",
          delayMs: 5_000,
          content: null,
          finish_reason: "tool_calls",
          tool_calls: [
            {
              id: "tc_2",
              type: "function",
              function: {
                name: "computer.click",
                arguments: JSON.stringify({ x: 200, y: 200 })
              }
            }
          ]
        }
      ]
    });

    const { events, eventBus, runner, runtime, store } = createHarness({ provider });

    const secondStepThinking = new Promise<void>((resolve) => {
      eventBus.on("agent.thinking", (evt) => {
        if (evt.data.step === 2) resolve();
      });
    });

    const task = await runner.createTask({ prompt: "Click twice" });
    await secondStepThinking;

    const startedAt = Date.now();
    await runner.cancelTask(task.id, "Mid-flight cancel");
    const finished = await runner.waitForTask(task.id);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1_000);
    expect(finished.status).toBe("cancelled");
    expect(store.getTask(task.id)?.status).toBe("cancelled");

    // Only the first click ran; the second click was never dispatched.
    const clicks = runtime.getCallHistory().filter((c) => c.method === "click");
    expect(clicks).toHaveLength(1);
    assertAllEventsValid(events);
    expect(events.map((e) => e.event)).toContain("task.cancelled");
  });

  it("halts cleanly when retry budget is exhausted on retryable tool error", async () => {
    const provider = new MockLLMProvider({
      responses: [
        {
          id: "r1",
          model: "gpt-4o-test",
          content: null,
          finish_reason: "tool_calls",
          tool_calls: [
            {
              id: "tc_1",
              type: "function",
              function: {
                name: "computer.click",
                arguments: JSON.stringify({ x: 50, y: 50 })
              }
            }
          ]
        }
      ]
    });

    const { events, runner, runtime } = createHarness({
      provider,
      maxRetries: 2,
      clickError: new DesktopRuntimeError("TIMEOUT", "Display stalled", true)
    });

    const task = await runner.createTask({ prompt: "Click button" });
    const finished = await runner.waitForTask(task.id);

    expect(finished.status).toBe("failed");
    expect(finished.error_code).toBe("TIMEOUT");
    // 1 initial attempt + 2 retries = 3 invocations.
    const clicks = runtime.getCallHistory().filter((c) => c.method === "click");
    expect(clicks).toHaveLength(3);
    assertAllEventsValid(events);
    expect(events.map((e) => e.event)).toContain("task.failed");
  });

  it("caps max_steps at 30 and halts cleanly when step budget is exhausted", async () => {
    const provider = new MockLLMProvider({
      repeatLast: true,
      responses: [
        () => ({
          id: "loop",
          model: "gpt-4o-test",
          content: null,
          finish_reason: "tool_calls",
          tool_calls: [
            {
              id: `tc_${Math.random()}`,
              type: "function",
              function: {
                name: "computer.click",
                arguments: JSON.stringify({ x: 10, y: 10 })
              }
            }
          ]
        })
      ]
    });

    const { events, runner } = createHarness({ provider, maxSteps: 2 });

    // Oversized max_steps should be clamped to 30 on creation.
    const clampedTask = await runner.createTask({ prompt: "Check clamp", max_steps: 999 });
    expect(clampedTask.max_steps).toBe(30);
    await runner.cancelTask(clampedTask.id);
    await runner.waitForTask(clampedTask.id);

    const boundedTask = await runner.createTask({ prompt: "Infinite clicks", max_steps: 2 });
    const finished = await runner.waitForTask(boundedTask.id);
    expect(finished.status).toBe("failed");
    expect(finished.step_count).toBe(2);
    expect(finished.error_message).toMatch(/step budget/i);
    assertAllEventsValid(events);
  });

  it("resends image_url when post-action screenshot bytes change", async () => {
    const capturedInputs: ChatInput[] = [];
    const provider = new MockLLMProvider({
      responses: [
        (input) => {
          capturedInputs.push(structuredClone(input));
          return {
            content: null,
            finish_reason: "tool_calls",
            tool_calls: [
              {
                id: "tc_1",
                type: "function",
                function: {
                  name: "computer.click",
                  arguments: JSON.stringify({ x: 25, y: 35 })
                }
              }
            ]
          };
        },
        (input) => {
          capturedInputs.push(structuredClone(input));
          return {
            content: "Observed updated frame.",
            finish_reason: "stop"
          };
        }
      ]
    });

    const { runner } = createHarness({
      provider,
      screenshotGenerator: (_opts, callIndex) => ({
        screenshot_id: `shot_${callIndex ?? 1}`,
        image_data: Buffer.from(`unique-frame-${callIndex ?? 1}`).toString("base64"),
        mime_type: "image/png",
        width: 1920,
        height: 1080,
        display_id: "DP-1"
      })
    });

    const task = await runner.createTask({ prompt: "Click and verify changed frame" });
    const finished = await runner.waitForTask(task.id);
    expect(finished.status).toBe("completed");

    const step2Msgs = capturedInputs[1]!.messages;
    const postActionMsg = step2Msgs[step2Msgs.length - 1]!;
    expect(Array.isArray(postActionMsg.content)).toBe(true);
    expect(
      (postActionMsg.content as Array<{ type: string }>).some((p) => p.type === "image_url")
    ).toBe(true);
  });

  it("enforces per-tool timeout and approval timeout cleanly", async () => {
    // 1. Per-tool timeout feeds into retry budget and fails cleanly with TIMEOUT.
    const slowProvider = new MockLLMProvider({
      responses: [
        {
          content: null,
          finish_reason: "tool_calls",
          tool_calls: [
            {
              id: "tc_slow",
              type: "function",
              function: {
                name: "computer.click",
                arguments: JSON.stringify({ x: 1, y: 1 })
              }
            }
          ]
        }
      ]
    });

    const { runner: timeoutRunner, runtime: timeoutRuntime } = createHarness({
      provider: slowProvider,
      maxRetries: 1,
      toolTimeoutMs: 25
    });
    timeoutRuntime.click = () => new Promise(() => {});

    const t1 = await timeoutRunner.createTask({ prompt: "Slow tool" });
    const r1 = await timeoutRunner.waitForTask(t1.id);
    expect(r1.status).toBe("failed");
    expect(r1.error_code).toBe("TIMEOUT");

    // 2. Approval timeout denies without executing the guarded tool.
    const executeSpy = vi.fn(async () => ({
      exit_code: 0,
      stdout: "never",
      stderr: "",
      truncated: false
    }));
    const approvalProvider = new MockLLMProvider({
      responses: [
        {
          content: null,
          finish_reason: "tool_calls",
          tool_calls: [
            {
              id: "tc_shell",
              type: "function",
              function: {
                name: "shell.execute",
                arguments: JSON.stringify({ command: "echo hi" })
              }
            }
          ]
        }
      ]
    });

    const { runner: approvalRunner, events } = createHarness({
      provider: approvalProvider,
      shellExecutor: { execute: executeSpy },
      approvalTimeoutMs: 30
    });

    const t2 = await approvalRunner.createTask({ prompt: "Wait for approval timeout" });
    const r2 = await approvalRunner.waitForTask(t2.id);
    expect(r2.status).toBe("failed");
    expect(r2.error_code).toBe("TIMEOUT");
    expect(executeSpy).not.toHaveBeenCalled();
    assertAllEventsValid(events);
  });

  it("preserves terminal task status when cancelTask is called on a new AgentRunner instance", async () => {
    const provider = new MockLLMProvider({
      responses: [
        {
          id: "r1",
          model: "gpt-4o-test",
          content: "Done.",
          finish_reason: "stop"
        }
      ]
    });

    const { store, policy, registry, runner } = createHarness({ provider });
    const task = await runner.createTask({ prompt: "Complete quickly" });
    const completed = await runner.waitForTask(task.id);
    expect(completed.status).toBe("completed");

    // Simulate a fresh AgentRunner instance whose in-memory finalizedTasks set is empty.
    const nextEvents: EventEnvelope[] = [];
    const nextBus = new EventBus();
    nextBus.onAny((evt) => {
      nextEvents.push(evt);
    });
    const nextRunner = new AgentRunner({
      store,
      policy,
      registry,
      provider,
      eventBus: nextBus,
      model: "gpt-4o-test"
    });

    const result = await nextRunner.cancelTask(task.id, "Cancel after completion");
    expect(result.status).toBe("completed");
    expect(result.completed_at).toBe(completed.completed_at);
    expect(result.result_json).toBe(completed.result_json);
    expect(store.getTask(task.id)?.status).toBe("completed");
    expect(nextEvents.filter((e) => e.event === "task.cancelled")).toHaveLength(0);
  });
});
