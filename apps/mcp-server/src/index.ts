#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { UdsDesktopRuntime, WindowsDesktopRuntime } from "@danzz/runtime-client";
import { EphemeralScreenshotStore, TesseractOcrEngine } from "@danzz/vision";
import {
  PolicyEngine,
  SqliteStore,
  ToolRegistry,
  type McpScope
} from "@danzz/agent";
import {
  DEFAULT_MCP_SCOPES,
  createDanzzMcpServer,
  createGatewayMcpServer
} from "./mcp-adapter.js";

export * from "./mcp-adapter.js";

const VALID_SCOPES = new Set<McpScope>(["observe", "interact", "execute"]);

export interface McpCliOptions {
  transport: "stdio";
  scopes: McpScope[];
  socketPath?: string;
  dbPath?: string;
  gatewayUrl?: string;
  tokenFilePath?: string;
}

export function parseCliArgs(argv: string[]): McpCliOptions {
  let transport = "stdio";
  let scopes: McpScope[] = [...DEFAULT_MCP_SCOPES];
  let socketPath = process.env.DANZZ_RUNTIME_SOCKET?.trim() || undefined;
  let dbPath = process.env.DANZZ_DB_PATH?.trim() || undefined;
  let gatewayUrl =
    process.env.VANTA_GATEWAY_URL?.trim() ||
    process.env.DANZZ_GATEWAY_URL?.trim() ||
    undefined;
  let tokenFilePath = process.env.VANTA_TOKEN_FILE?.trim() || undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--transport") {
      transport = argv[++i] ?? "";
      if (transport !== "stdio") {
        throw new Error(
          `Unsupported transport '${transport}'. Only '--transport stdio' is supported.`
        );
      }
    } else if (arg === "--scopes") {
      const raw = argv[++i] ?? "";
      const parsed = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (parsed.length === 0) {
        throw new Error("--scopes must specify at least one scope");
      }
      for (const s of parsed) {
        if (!VALID_SCOPES.has(s as McpScope)) {
          throw new Error(
            `Invalid MCP scope '${s}'. Allowed: observe, interact, execute`
          );
        }
      }
      scopes = [...new Set(parsed)] as McpScope[];
    } else if (arg === "--socket") {
      socketPath = argv[++i];
    } else if (arg === "--db") {
      dbPath = argv[++i];
    } else if (arg === "--gateway") {
      const val = (argv[++i] ?? "").trim();
      if (!/^https?:\/\/.+/i.test(val)) {
        throw new Error(
          `Invalid --gateway URL '${val}'. Expected an http:// or https:// URL.`
        );
      }
      gatewayUrl = val;
    } else if (arg === "--token-file") {
      const val = (argv[++i] ?? "").trim();
      if (!val) {
        throw new Error("--token-file requires a file path");
      }
      tokenFilePath = val;
    } else {
      throw new Error(`Unknown CLI argument '${arg}'`);
    }
  }

  return {
    transport: "stdio",
    scopes,
    ...(socketPath ? { socketPath } : {}),
    ...(dbPath ? { dbPath } : {}),
    ...(gatewayUrl ? { gatewayUrl } : {}),
    ...(tokenFilePath ? { tokenFilePath } : {})
  };
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.gatewayUrl) {
    const { server } = createGatewayMcpServer({
      gatewayUrl: opts.gatewayUrl,
      mcpScopes: opts.scopes,
      tokenFilePath: opts.tokenFilePath
    });
    const transport = new StdioServerTransport();
    await server.connect(transport);

    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      await server.close().catch(() => {});
    };
    process.once("SIGINT", () => {
      void shutdown().finally(() => process.exit(0));
    });
    process.once("SIGTERM", () => {
      void shutdown().finally(() => process.exit(0));
    });
    return;
  }

  const store = new SqliteStore(opts.dbPath);
  const policy = new PolicyEngine(store);
  const runtime =
    process.platform === "win32"
      ? new WindowsDesktopRuntime()
      : new UdsDesktopRuntime({ socketPath: opts.socketPath });
  const screenshotStore = new EphemeralScreenshotStore();
  const ocrEngine = new TesseractOcrEngine();
  const registry = new ToolRegistry({
    store,
    policy,
    runtime,
    screenshotStore,
    ocrEngine
  });

  const { server } = createDanzzMcpServer(
    { registry },
    { mcpScopes: opts.scopes }
  );
  const transport = new StdioServerTransport();
  await server.connect(transport);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await server.close().catch(() => {});
    await runtime.shutdown().catch(() => {});
    store.close();
  };

  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  fs.realpathSync(fileURLToPath(import.meta.url)) ===
    fs.realpathSync(process.argv[1]);

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[vanta-mcp] fatal:", err);
    process.exit(1);
  });
}
