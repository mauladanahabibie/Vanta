#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  ChatChunk,
  ChatInput,
  ChatResponse,
  LLMProvider,
  ModelInfo
} from "@danzz/contracts";
import {
  DesktopRuntimeError,
  SwitchableDesktopRuntime,
  UdsDesktopRuntime,
  WindowsDesktopRuntime
} from "@danzz/runtime-client";
import { EphemeralScreenshotStore, TesseractOcrEngine } from "@danzz/vision";
import {
  AgentRunner,
  EventBus,
  OPENCODE_HOP_BASE_URL,
  OpenAICompatProvider,
  OpenCodeHopProvider,
  PolicyEngine,
  SqliteStore,
  ToolRegistry,
  createDefaultSecretStore,
  type LLMRequestOptions,
  type SecretStore,
  type TaskControl
} from "@danzz/agent";
import { createAgentServer, type AgentServerInstance } from "./server.js";

export * from "./auth.js";
export * from "./provider-detect.js";
export * from "./remote-access.js";
export * from "./server.js";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const API_KEY_SECRET_NAME = "llm_api_key";

export interface AgentServerCliOptions {
  host: string;
  port: number;
  socketPath?: string;
  dbPath?: string;
  tokenPath?: string;
}

export function parseCliArgs(argv: string[]): AgentServerCliOptions {
  const portEnv = process.env.VANTA_PORT ?? process.env.DANZZ_PORT;
  const opts: AgentServerCliOptions = {
    host: process.env.VANTA_HOST?.trim() || process.env.DANZZ_HOST?.trim() || "127.0.0.1",
    port: portEnv ? Number(portEnv) : 17890,
    socketPath: process.env.DANZZ_RUNTIME_SOCKET?.trim() || undefined,
    dbPath: process.env.VANTA_DB_PATH?.trim() || process.env.DANZZ_DB_PATH?.trim() || undefined,
    tokenPath: process.env.VANTA_TOKEN_PATH?.trim() || process.env.DANZZ_TOKEN_PATH?.trim() || undefined
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--host") {
      opts.host = argv[++i] ?? opts.host;
    } else if (arg === "--port") {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 0 || val > 65535) {
        throw new Error("Invalid --port value");
      }
      opts.port = val;
    } else if (arg === "--socket") {
      opts.socketPath = argv[++i];
    } else if (arg === "--db") {
      opts.dbPath = argv[++i];
    } else if (arg === "--token-path") {
      opts.tokenPath = argv[++i];
    } else {
      throw new Error(`Unknown CLI argument '${arg}'`);
    }
  }

  return opts;
}

export function resolveProviderSettings(store: SqliteStore): {
  baseUrl: string;
  model: string | undefined;
} {
  const storedBaseUrl = store.getSetting<string>("base_url");
  const storedModel = store.getSetting<string>("model");
  return {
    baseUrl: storedBaseUrl?.trim() ? storedBaseUrl.trim() : DEFAULT_BASE_URL,
    model: storedModel?.trim() ? storedModel.trim() : undefined
  };
}

export function createDynamicProvider(
  store: SqliteStore,
  secretStore: SecretStore,
  options?: { fetchFn?: typeof fetch }
): LLMProvider & {
  chat(input: ChatInput, reqOpts?: LLMRequestOptions): Promise<ChatResponse>;
} {
  // Resolve current settings and secret on every call so PUT /settings applies immediately.
  const buildProvider = () => {
    const { baseUrl, model } = resolveProviderSettings(store);
    if (baseUrl.startsWith(OPENCODE_HOP_BASE_URL)) {
      return new OpenCodeHopProvider({ model });
    }
    return new OpenAICompatProvider({
      baseUrl,
      model,
      secretStore,
      secretKeyName: API_KEY_SECRET_NAME,
      fetchFn: options?.fetchFn
    });
  };

  return {
    chat(input: ChatInput, reqOpts?: LLMRequestOptions): Promise<ChatResponse> {
      return buildProvider().chat(input, reqOpts);
    },
    stream(input: ChatInput, reqOpts?: LLMRequestOptions): AsyncIterable<ChatChunk> {
      return buildProvider().stream(input, reqOpts);
    },
    getModels(reqOpts?: LLMRequestOptions): Promise<ModelInfo[]> {
      return buildProvider().getModels(reqOpts);
    },
    validateConnection(reqOpts?: LLMRequestOptions): Promise<boolean> {
      return buildProvider().validateConnection(reqOpts);
    }
  };
}

export function createRunnerTaskControl(
  getRunner: () => AgentRunner | null,
  store: SqliteStore
): TaskControl {
  return {
    getStatus: async (taskId) => {
      const runner = getRunner();
      const task = runner ? runner.getTask(taskId) : store.getTask(taskId);
      if (!task) {
        throw new DesktopRuntimeError(
          "INVALID_ARGUMENT",
          `Task '${taskId}' not found`
        );
      }
      return task;
    },
    cancel: async (taskId, reason) => {
      const runner = getRunner();
      if (!runner) {
        throw new DesktopRuntimeError(
          "INTERNAL_ERROR",
          "AgentRunner is not initialized"
        );
      }
      try {
        return await runner.cancelTask(taskId, reason);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("not found")) {
          throw new DesktopRuntimeError("INVALID_ARGUMENT", msg);
        }
        throw err;
      }
    }
  };
}

export async function bootstrapAgentServer(
  opts: AgentServerCliOptions
): Promise<{ server: AgentServerInstance; shutdown: () => Promise<void> }> {
  const store = new SqliteStore(opts.dbPath);
  const secretStore = createDefaultSecretStore();
  const policy = new PolicyEngine(store);
  const switchable =
    process.platform === "win32"
      ? null
      : new SwitchableDesktopRuntime(new UdsDesktopRuntime({ socketPath: opts.socketPath }));
  const runtime = switchable ?? new WindowsDesktopRuntime();
  const screenshotStore = new EphemeralScreenshotStore();
  const ocrEngine = new TesseractOcrEngine();
  const eventBus = new EventBus();
  // Defer runner resolution until AgentRunner is constructed so task.cancel aborts active runs.
  const runnerRef: { current: AgentRunner | null } = { current: null };
  const registry = new ToolRegistry({
    store,
    policy,
    runtime,
    screenshotStore,
    ocrEngine,
    taskControl: createRunnerTaskControl(() => runnerRef.current, store)
  });
  const provider = createDynamicProvider(store, secretStore);
  const runner = new AgentRunner({
    store,
    registry,
    provider,
    policy,
    eventBus
  });
  runnerRef.current = runner;

  const server = createAgentServer(
    {
      store,
      secretStore,
      policy,
      runtime,
      runtimeModeController: switchable ?? undefined,
      registry,
      runner,
      screenshotStore,
      eventBus
    },
    {
      host: opts.host,
      port: opts.port,
      tokenPath: opts.tokenPath
    }
  );

  const bound = await server.start();
  console.error(
    `[vanta-agent-server] listening on http://${bound.host}:${bound.port}/api/v1`
  );

  const shutdown = async () => {
    await server.stop();
    await runtime.shutdown();
    store.close();
  };

  return { server, shutdown };
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const { shutdown } = await bootstrapAgentServer(opts);

  let closing = false;
  const onSignal = () => {
    if (closing) return;
    closing = true;
    void shutdown().finally(() => process.exit(0));
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  fs.realpathSync(fileURLToPath(import.meta.url)) ===
    fs.realpathSync(process.argv[1]);

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[danzz-agent-server] fatal:", err);
    process.exit(1);
  });
}
