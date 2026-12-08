import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ChatChunk,
  ChatInput,
  ChatMessage,
  ChatResponse,
  ChatToolCall,
  LLMProvider,
  ModelInfo,
  ProviderCapabilities
} from "@danzz/contracts";
import { LLMProviderError, type LLMRequestOptions } from "./openai-provider.js";

export const OPENCODE_HOP_BASE_URL = "cli://opencode-hop";

const DEFAULT_TIMEOUT_MS = 90_000;
const MODELS_TIMEOUT_MS = 8_000;

export interface OpenCodeHopProviderOptions {
  binaryPath?: string;
  model?: string;
  timeoutMs?: number;
}

export function resolveOpenCodeHopBinary(customPath?: string): string | null {
  if (customPath && fs.existsSync(customPath)) {
    return customPath;
  }
  const candidates = [
    path.join(os.homedir(), ".local", "bin", "opencode-hop"),
    "/usr/local/bin/opencode-hop",
    "/usr/bin/opencode-hop"
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, "opencode-hop");
    if (fs.existsSync(full)) {
      return full;
    }
  }
  return null;
}

export function parseOpenCodeHopModelsOutput(stdout: string): string[] {
  const models: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("/") || /\s/.test(line)) continue;
    // Exclude user-defined OpenAI router entries like VansRoute/* so OpenCode-Hop stays distinct.
    if (/^vansroute\//i.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    models.push(line);
  }
  return models;
}

export function pickDefaultOpenCodeHopModel(models: string[]): string | null {
  if (models.length === 0) return null;
  const preferred = [
    "tokenharbor/deepseek-v4-flash:free",
    "tokenharbor/claude-sonnet-5.5",
    "tokenharbor/deepseek-v4-pro"
  ];
  for (const id of preferred) {
    if (models.includes(id)) return id;
  }
  const firstFree = models.find((m) => m.endsWith(":free"));
  if (firstFree) return firstFree;
  const firstTokenHarbor = models.find((m) => m.startsWith("tokenharbor/"));
  if (firstTokenHarbor) return firstTokenHarbor;
  return models[0] ?? null;
}

export async function listOpenCodeHopModels(
  binaryPath?: string,
  timeoutMs = MODELS_TIMEOUT_MS
): Promise<string[]> {
  const bin = resolveOpenCodeHopBinary(binaryPath);
  if (!bin) return [];
  return new Promise<string[]>((resolve, reject) => {
    execFile(
      bin,
      ["models"],
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(parseOpenCodeHopModelsOutput(stdout));
      }
    );
  });
}

function buildModelInfo(id: string): ModelInfo {
  const supportsVision = /claude|gemini|gpt-4o|gpt-5|vl|vision/i.test(id);
  const capabilities: ProviderCapabilities = {
    supports_vision: supportsVision,
    supports_tools: true,
    supports_streaming: false,
    max_context_tokens: 128_000,
    supported_image_formats: supportsVision ? ["image/png", "image/jpeg"] : []
  };
  return { id, name: id, capabilities };
}

function formatMessageText(msg: ChatMessage): string {
  if (typeof msg.content === "string") {
    return msg.content;
  }
  if (!Array.isArray(msg.content)) {
    return "";
  }
  return msg.content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "image_url") return "[image attached]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractInlineImages(input: ChatInput): Array<{ ext: string; data: Buffer }> {
  const images: Array<{ ext: string; data: Buffer }> = [];
  for (const msg of input.messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part.type !== "image_url" || !part.image_url?.url) continue;
      const match = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(part.image_url.url);
      if (!match) continue;
      const ext = match[1]!.toLowerCase() === "jpeg" ? "jpg" : match[1]!.toLowerCase();
      try {
        images.push({ ext, data: Buffer.from(match[2]!, "base64") });
      } catch {
        // Ignore malformed base64 image parts.
      }
    }
  }
  // Attach only the latest 2 screenshots to keep CLI invocation fast and focused.
  return images.slice(-2);
}

function buildCliPrompt(input: ChatInput): string {
  const lines: string[] = [];
  if (input.tools && input.tools.length > 0) {
    const toolList = input.tools
      .map((t) => `- ${t.function.name}: ${JSON.stringify(t.function.parameters ?? {})}`)
      .join("\n");
    lines.push(
      "If you need to invoke a desktop tool, respond ONLY with a JSON object in this exact shape:",
      '{"tool_calls":[{"name":"<tool_name>","arguments":{...}}]}',
      "Otherwise reply normally with plain text.",
      "Available tools:",
      toolList,
      ""
    );
  }
  for (const msg of input.messages) {
    const text = formatMessageText(msg).trim();
    if (!text) continue;
    const role = msg.role.toUpperCase();
    lines.push(`[${role}]\n${text}`);
  }
  return lines.join("\n\n");
}

function tryExtractToolCalls(content: string): ChatToolCall[] | undefined {
  const trimmed = content.trim();
  const jsonText = trimmed.startsWith("```")
    ? trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
    : trimmed;
  if (!jsonText.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(jsonText) as {
      tool_calls?: Array<{ name?: unknown; arguments?: unknown }>;
    };
    if (!Array.isArray(parsed.tool_calls) || parsed.tool_calls.length === 0) {
      return undefined;
    }
    const calls: ChatToolCall[] = [];
    for (let i = 0; i < parsed.tool_calls.length; i++) {
      const item = parsed.tool_calls[i];
      if (!item || typeof item.name !== "string" || !item.name.trim()) continue;
      calls.push({
        id: `call_hop_${Date.now()}_${i}`,
        type: "function",
        function: {
          name: item.name.trim(),
          arguments:
            typeof item.arguments === "string"
              ? item.arguments
              : JSON.stringify(item.arguments ?? {})
        }
      });
    }
    return calls.length > 0 ? calls : undefined;
  } catch {
    return undefined;
  }
}

export class OpenCodeHopProvider implements LLMProvider {
  private readonly binaryPath?: string;
  private readonly defaultModel?: string;
  private readonly timeoutMs: number;

  constructor(options: OpenCodeHopProviderOptions = {}) {
    this.binaryPath = options.binaryPath;
    this.defaultModel = options.model?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async getModels(_reqOpts?: LLMRequestOptions): Promise<ModelInfo[]> {
    const bin = resolveOpenCodeHopBinary(this.binaryPath);
    if (!bin) {
      throw new LLMProviderError(
        "INTERNAL_ERROR",
        "opencode-hop binary not found on PATH or ~/.local/bin/opencode-hop"
      );
    }
    try {
      const ids = await listOpenCodeHopModels(bin, MODELS_TIMEOUT_MS);
      return ids.map(buildModelInfo);
    } catch (err) {
      throw new LLMProviderError(
        "INTERNAL_ERROR",
        `Failed to list opencode-hop models: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
  }

  async validateConnection(reqOpts?: LLMRequestOptions): Promise<boolean> {
    try {
      const models = await this.getModels(reqOpts);
      return models.length > 0;
    } catch {
      return false;
    }
  }

  async probeCapabilities(modelId: string): Promise<ModelInfo> {
    return buildModelInfo(modelId);
  }

  async chat(input: ChatInput, reqOpts?: LLMRequestOptions): Promise<ChatResponse> {
    const bin = resolveOpenCodeHopBinary(this.binaryPath);
    if (!bin) {
      throw new LLMProviderError(
        "INTERNAL_ERROR",
        "opencode-hop binary not found on PATH or ~/.local/bin/opencode-hop"
      );
    }
    const model = input.model?.trim() || this.defaultModel || "tokenharbor/deepseek-v4-flash:free";
    const prompt = buildCliPrompt(input);
    const timeoutMs = reqOpts?.timeoutMs ?? this.timeoutMs;
    const inlineImages = extractInlineImages(input);
    const tempFiles: string[] = [];
    const fileArgs: string[] = [];
    for (let i = 0; i < inlineImages.length; i++) {
      const img = inlineImages[i]!;
      const tmpPath = path.join(
        os.tmpdir(),
        `vanta-hop-${process.pid}-${Date.now()}-${i}.${img.ext}`
      );
      try {
        fs.writeFileSync(tmpPath, img.data, { mode: 0o600 });
        tempFiles.push(tmpPath);
        fileArgs.push("--file", tmpPath);
      } catch {
        // Skip attachment if temp write fails.
      }
    }
    const cleanupTempFiles = () => {
      for (const f of tempFiles) {
        try {
          fs.unlinkSync(f);
        } catch {
          // Best-effort temp cleanup.
        }
      }
    };

    return new Promise<ChatResponse>((resolve, reject) => {
      const child = spawn(
        bin,
        [
          "run",
          "--standalone",
          "--archived",
          "--model",
          model,
          "--format",
          "json",
          ...fileArgs,
          prompt
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
      );

      let stdout = "";
      let stderr = "";
      let finished = false;

      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        child.kill("SIGTERM");
        cleanupTempFiles();
        reject(
          new LLMProviderError(
            "TIMEOUT",
            `opencode-hop timed out after ${timeoutMs}ms`,
            { retryable: true }
          )
        );
      }, timeoutMs);

      const onAbort = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        child.kill("SIGTERM");
        cleanupTempFiles();
        reject(new LLMProviderError("CANCELLED", "opencode-hop request cancelled"));
      };
      reqOpts?.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reqOpts?.signal?.removeEventListener("abort", onAbort);
        cleanupTempFiles();
        reject(
          new LLMProviderError(
            "INTERNAL_ERROR",
            `Failed to start opencode-hop: ${err.message}`,
            { cause: err }
          )
        );
      });

      child.on("close", (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reqOpts?.signal?.removeEventListener("abort", onAbort);
        cleanupTempFiles();

        const textParts: string[] = [];
        let lastError: string | null = null;
        let promptTokens = 0;
        let completionTokens = 0;
        let finishReason = "stop";

        for (const rawLine of stdout.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line.startsWith("{")) continue;
          try {
            const evt = JSON.parse(line) as {
              type?: string;
              part?: {
                type?: string;
                text?: string;
                reason?: string;
                tokens?: { input?: number; output?: number };
              };
              error?: { message?: string };
            };
            if (evt.type === "text" && typeof evt.part?.text === "string") {
              textParts.push(evt.part.text);
            } else if (evt.type === "step_finish") {
              if (typeof evt.part?.reason === "string") {
                finishReason = evt.part.reason;
              }
              if (typeof evt.part?.tokens?.input === "number") {
                promptTokens += evt.part.tokens.input;
              }
              if (typeof evt.part?.tokens?.output === "number") {
                completionTokens += evt.part.tokens.output;
              }
            } else if (evt.type === "error" && typeof evt.error?.message === "string") {
              lastError = evt.error.message;
            }
          } catch {
            // Ignore non-JSON log lines.
          }
        }

        if (lastError && textParts.length === 0) {
          reject(new LLMProviderError("INTERNAL_ERROR", lastError));
          return;
        }
        if (code !== 0 && textParts.length === 0) {
          reject(
            new LLMProviderError(
              "INTERNAL_ERROR",
              stderr.trim() || `opencode-hop exited with status ${code ?? "unknown"}`
            )
          );
          return;
        }

        const content = textParts.join("");
        const toolCalls = input.tools?.length ? tryExtractToolCalls(content) : undefined;
        resolve({
          id: `hop_${Date.now()}`,
          model,
          content: toolCalls ? null : content,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
          finish_reason: toolCalls ? "tool_calls" : finishReason
        });
      });
    });
  }

  async *stream(input: ChatInput, reqOpts?: LLMRequestOptions): AsyncIterable<ChatChunk> {
    const res = await this.chat(input, reqOpts);
    if (res.content) {
      yield {
        id: res.id,
        delta_content: res.content,
        finish_reason: null
      };
    }
    yield {
      id: res.id,
      ...(res.tool_calls ? { tool_calls: res.tool_calls } : {}),
      finish_reason: res.finish_reason
    };
  }
}
