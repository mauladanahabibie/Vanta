import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool
} from "@modelcontextprotocol/sdk/types.js";
import type { ApprovalMode, ToolResult } from "@danzz/contracts";
import type {
  McpScope,
  PolicyApprovalMode,
  ToolRegistry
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
