import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool
} from "@modelcontextprotocol/sdk/types.js";
import {
  listToolSchemas,
  type ApprovalMode,
  type ToolResult
} from "@danzz/contracts";
import {
  TOOL_RISK_TIERS,
  type McpScope,
  type PolicyApprovalMode,
  type ToolRegistry
} from "@danzz/agent";

export const DEFAULT_MCP_SCOPES: readonly McpScope[] = ["observe", "interact"];

export interface DanzzMcpServerDeps {
  registry: ToolRegistry;
}

export interface DanzzMcpServerOptions {
  name?: string;
  version?: string;
  mcpScopes?: McpScope[];
  approvalMode?: PolicyApprovalMode | ApprovalMode;
}

export interface DanzzMcpServerHandle {
  server: Server;
  mcpScopes: McpScope[];
}

function toMcpTool(entry: {
  name: string;
  riskTier: string;
  schema: Record<string, unknown>;
}): Tool {
  const { $schema: _schema, title: _title, ...rest } = entry.schema;
  return {
    name: entry.name,
    description: `${entry.name} (risk tier: ${entry.riskTier})`,
    inputSchema: {
      ...rest,
      type: "object"
    } as Tool["inputSchema"]
  };
}

function formatCallToolResult(
  toolName: string,
  result: ToolResult
): CallToolResult {
  if (!result.success) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(result) }]
    };
  }

  if (
    toolName === "computer.screenshot" &&
    result.data !== null &&
    typeof result.data === "object" &&
    !Array.isArray(result.data)
  ) {
    const dataObj = result.data as Record<string, unknown>;
    const imageData = dataObj.image_data;
    const mimeType = dataObj.mime_type;
    if (typeof imageData === "string" && typeof mimeType === "string") {
      const { image_data: _omitted, ...metadata } = dataObj;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ...result, data: metadata })
          },
          {
            type: "image",
            data: imageData,
            mimeType
          }
        ]
      };
    }
  }

  return {
    content: [{ type: "text", text: JSON.stringify(result) }]
  };
}

export function createDanzzMcpServer(
  deps: DanzzMcpServerDeps,
  opts: DanzzMcpServerOptions = {}
): DanzzMcpServerHandle {
  const mcpScopes: McpScope[] = opts.mcpScopes
    ? [...opts.mcpScopes]
    : [...DEFAULT_MCP_SCOPES];
  const approvalMode = opts.approvalMode ?? "risk_based";

  const server = new Server(
    {
      name: opts.name ?? "danzz-computer",
      version: opts.version ?? "0.1.0"
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = deps.registry.listTools().map((entry) =>
      toMcpTool({
        name: entry.name,
        riskTier: entry.riskTier,
        schema: entry.schema
      })
    );
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const rawArgs = request.params.arguments ?? {};
    // Read optional approval_id from _meta so strict tool schemas stay untouched.
    const meta = request.params._meta as Record<string, unknown> | undefined;
    const approvalId =
      typeof meta?.approval_id === "string" ? meta.approval_id : undefined;

    const result = await deps.registry.execute(toolName, rawArgs, {
      caller: "mcp",
      mcpScopes,
      approvalMode,
      approvalId
    });

    return formatCallToolResult(toolName, result);
  });

  return { server, mcpScopes };
}

export interface GatewayMcpServerOptions {
  gatewayUrl: string;
  name?: string;
  version?: string;
  mcpScopes?: McpScope[];
  token?: string;
  tokenFilePath?: string;
  fetchImpl?: typeof fetch;
}

const RUNTIME_MODE_TOOLS: ReadonlyArray<{
  name: string;
  riskTier: McpScope;
  description: string;
  schema: Record<string, unknown>;
}> = [
  {
    name: "runtime.get_mode",
    riskTier: "observe",
    description:
      "Get the active Vanta desktop runtime mode ('host' or 'virtual') and isolated virtual display status.",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {}
    }
  },
  {
    name: "runtime.set_mode",
    riskTier: "interact",
    description:
      "Switch Vanta between 'host' desktop and isolated 'virtual' desktop mode so GUI clicks never fight the user's physical mouse cursor.",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["mode"],
      properties: {
        mode: {
          type: "string",
          enum: ["host", "virtual"],
          description: "Target runtime mode: 'virtual' for isolated display, 'host' for physical desktop."
        },
        width: {
          type: "integer",
          minimum: 640,
          maximum: 3840,
          description: "Optional virtual display width in pixels (default 1920)."
        },
        height: {
          type: "integer",
          minimum: 480,
          maximum: 2160,
          description: "Optional virtual display height in pixels (default 1080)."
        }
      }
    }
  }
];

function resolveDefaultGatewayTokenPath(): string {
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  const baseDir = xdgDataHome || path.join(os.homedir(), ".local", "share");
  return path.join(baseDir, "danzz-computer", "auth.token");
}

function normalizeGatewayApiBase(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/api/v1")) {
    return trimmed;
  }
  return `${trimmed}/api/v1`;
}

function readGatewayBearerToken(opts: GatewayMcpServerOptions): string | null {
  if (opts.token?.trim()) return opts.token.trim();
  const fromEnv = process.env.VANTA_TOKEN?.trim() || process.env.DANZZ_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const tokenPath = opts.tokenFilePath?.trim() || resolveDefaultGatewayTokenPath();
  try {
    const content = fs.readFileSync(tokenPath, "utf8").trim();
    return content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

function makeGatewayMetadata(startedAt: number) {
  return {
    request_id: `mcp_${randomUUID()}`,
    duration_ms: Math.max(0, Date.now() - startedAt),
    platform: process.platform,
    timestamp: new Date().toISOString()
  };
}

function makeGatewayErrorResult(
  code: NonNullable<ToolResult["error"]>["code"],
  message: string,
  retryable: boolean,
  startedAt: number
): ToolResult {
  return {
    success: false,
    error: { code, message, retryable },
    metadata: makeGatewayMetadata(startedAt)
  };
}

export function createGatewayMcpServer(
  opts: GatewayMcpServerOptions
): DanzzMcpServerHandle {
  const mcpScopes: McpScope[] = opts.mcpScopes
    ? [...opts.mcpScopes]
    : [...DEFAULT_MCP_SCOPES];
  const apiBase = normalizeGatewayApiBase(opts.gatewayUrl);
  const fetchFn = opts.fetchImpl ?? fetch;

  const server = new Server(
    {
      name: opts.name ?? "vanta",
      version: opts.version ?? "0.1.0"
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  const staticTools: Tool[] = [
    ...listToolSchemas().map((entry) =>
      toMcpTool({
        name: entry.name,
        riskTier: TOOL_RISK_TIERS[entry.name] ?? "execute",
        schema: entry.schema
      })
    ),
    ...RUNTIME_MODE_TOOLS.map((entry) => ({
      name: entry.name,
      description: `${entry.description} (risk tier: ${entry.riskTier})`,
      inputSchema: entry.schema as Tool["inputSchema"]
    }))
  ];

  const tierMap = new Map<string, McpScope>();
  for (const entry of listToolSchemas()) {
    tierMap.set(entry.name, (TOOL_RISK_TIERS[entry.name] ?? "execute") as McpScope);
  }
  for (const entry of RUNTIME_MODE_TOOLS) {
    tierMap.set(entry.name, entry.riskTier);
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: staticTools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const startedAt = Date.now();
    const toolName = request.params.name;
    const rawArgs = (request.params.arguments ?? {}) as Record<string, unknown>;
    const meta = request.params._meta as Record<string, unknown> | undefined;
    const approvalId =
      typeof meta?.approval_id === "string" ? meta.approval_id : undefined;

    const requiredScope = tierMap.get(toolName);
    if (!requiredScope) {
      return formatCallToolResult(
        toolName,
        makeGatewayErrorResult(
          "INVALID_ARGUMENT",
          `Unknown tool '${toolName}'`,
          false,
          startedAt
        )
      );
    }

    if (!mcpScopes.includes(requiredScope)) {
      return formatCallToolResult(
        toolName,
        makeGatewayErrorResult(
          "PERMISSION_DENIED",
          `Tool '${toolName}' requires MCP scope '${requiredScope}'`,
          false,
          startedAt
        )
      );
    }

    const token = readGatewayBearerToken(opts);
    if (!token) {
      return formatCallToolResult(
        toolName,
        makeGatewayErrorResult(
          "PERMISSION_DENIED",
          "Vanta auth token not found. Start the Vanta desktop app once or set VANTA_TOKEN.",
          true,
          startedAt
        )
      );
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "vanta-mcp/0.1.0"
    };

    try {
      if (toolName === "runtime.get_mode" || toolName === "runtime.set_mode") {
        const isSet = toolName === "runtime.set_mode";
        const resp = await fetchFn(`${apiBase}/runtime/mode`, {
          method: isSet ? "POST" : "GET",
          headers,
          ...(isSet ? { body: JSON.stringify(rawArgs) } : {})
        });
        const payload = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
        if (!resp.ok) {
          const errObj = payload.error as { code?: string; message?: string } | undefined;
          return formatCallToolResult(
            toolName,
            makeGatewayErrorResult(
              (errObj?.code as NonNullable<ToolResult["error"]>["code"]) ?? "INTERNAL_ERROR",
              errObj?.message ?? `Gateway returned HTTP ${resp.status}`,
              resp.status >= 500,
              startedAt
            )
          );
        }
        return formatCallToolResult(toolName, {
          success: true,
          data: payload,
          metadata: makeGatewayMetadata(startedAt)
        });
      }

      const resp = await fetchFn(`${apiBase}/actions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          tool: toolName,
          arguments: rawArgs,
          ...(approvalId ? { approval_id: approvalId } : {})
        })
      });

      const payload = (await resp.json().catch(() => null)) as ToolResult | null;
      if (payload && typeof payload === "object" && typeof payload.success === "boolean") {
        return formatCallToolResult(toolName, payload);
      }

      const errObj = (payload as unknown as { error?: { code?: string; message?: string } })
        ?.error;
      return formatCallToolResult(
        toolName,
        makeGatewayErrorResult(
          (errObj?.code as NonNullable<ToolResult["error"]>["code"]) ?? "INTERNAL_ERROR",
          errObj?.message ?? `Gateway returned HTTP ${resp.status}`,
          resp.status >= 500,
          startedAt
        )
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return formatCallToolResult(
        toolName,
        makeGatewayErrorResult(
          "RUNTIME_DISCONNECTED",
          `Vanta Gateway is not reachable at ${opts.gatewayUrl} (${detail}). Open the Vanta desktop app and retry.`,
          true,
          startedAt
        )
      );
    }
  });

  return { server, mcpScopes };
}
