import type {
  ChatChunk,
  ChatInput,
  ChatMessage,
  ChatResponse,
  ChatToolCall,
  ChatToolDefinition,
  ErrorCode,
  JsonSchemaObject,
  LLMProvider,
  ModelInfo,
  ProviderCapabilities,
  ToolSchemaEntry
} from "@danzz/contracts";
import type { SecretStore } from "../store/secret-store.js";
import type { ToolDefinitionEntry } from "../tools/tool-registry.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_CONTEXT_TOKENS = 128_000;
const DEFAULT_IMAGE_FORMATS = ["image/png", "image/jpeg"];
const DEFAULT_SECRET_KEY_NAMES = ["llm_api_key", "openai_api_key"] as const;

const VISION_MODEL_RE =
  /gpt-4o|gpt-4\.1|gpt-4-vision|gpt-5|claude-3|claude-sonnet-4|claude-opus-4|gemini|qwen.*vl|llava|pixtral|vision|internvl|minicpm-v/i;

export interface LLMRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ProbeCapabilitiesOptions extends LLMRequestOptions {
  activeProbe?: boolean;
}

export interface OpenAICompatProviderOptions {
  baseUrl: string;
  model?: string;
  secretStore?: SecretStore;
  secretKeyName?: string;
  getApiKey?: () => Promise<string | null>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  defaultHeaders?: Record<string, string>;
}

export class LLMProviderError extends Error {
  readonly code: ErrorCode;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    code: ErrorCode,
    message: string,
    options: { status?: number; retryable?: boolean; cause?: unknown } = {}
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "LLMProviderError";
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

function cleanSchemaParameters(schema: JsonSchemaObject): Record<string, unknown> {
  const { $schema: _schema, title: _title, ...rest } = schema;
  return {
    ...rest,
    type: rest.type || "object"
  };
}

export function buildOpenAITools(
  tools: ReadonlyArray<ToolDefinitionEntry | ToolSchemaEntry>
): ChatToolDefinition[] {
  return tools.map((entry) => ({
    type: "function",
    function: {
      name: entry.name,
      description: `Invoke ${entry.name}`,
      parameters: cleanSchemaParameters(entry.schema)
    }
  }));
}

function redactSecretFromText(text: string, apiKey: string | null): string {
  let clean = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  if (apiKey && apiKey.length > 0) {
    clean = clean.split(apiKey).join("[REDACTED]");
  }
  return clean;
}

function combineSignals(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number
): {
  signal: AbortSignal;
  cleanup: () => void;
  isCallerAborted: () => boolean;
  isTimedOut: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const isCallerAborted = () => Boolean(callerSignal?.aborted);
  const isTimedOut = () => timedOut;

  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
    return {
      signal: controller.signal,
      cleanup: () => {},
      isCallerAborted,
      isTimedOut
    };
  }

  const onCallerAbort = () => {
    controller.abort(
      callerSignal?.reason ?? new DOMException("Request aborted", "AbortError")
    );
  };
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      new DOMException(`Request timed out after ${timeoutMs}ms`, "TimeoutError")
    );
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  };

  return { signal: controller.signal, cleanup, isCallerAborted, isTimedOut };
}

function mapHttpStatusToErrorCode(status: number): {
  code: ErrorCode;
  retryable: boolean;
} {
  if (status === 401 || status === 403) {
    return { code: "PERMISSION_DENIED", retryable: false };
  }
  if (status === 429) {
    return { code: "RATE_LIMITED", retryable: true };
  }
  if (status === 408 || status === 504) {
    return { code: "TIMEOUT", retryable: true };
  }
  if (status >= 500) {
    return { code: "INTERNAL_ERROR", retryable: true };
  }
  return { code: "INVALID_ARGUMENT", retryable: false };
}

function inferModelCapabilities(raw: Record<string, unknown>): ProviderCapabilities {
  const id = typeof raw.id === "string" ? raw.id : "";
  const caps =
    raw.capabilities && typeof raw.capabilities === "object"
      ? (raw.capabilities as Record<string, unknown>)
      : {};
  const arch =
    raw.architecture && typeof raw.architecture === "object"
      ? (raw.architecture as Record<string, unknown>)
      : {};
  const supportedParams = Array.isArray(raw.supported_parameters)
    ? raw.supported_parameters.map((p) => String(p))
    : [];

  const explicitVision =
    typeof caps.supports_vision === "boolean"
      ? caps.supports_vision
      : typeof caps.vision === "boolean"
        ? caps.vision
        : undefined;
  const modality = typeof arch.modality === "string" ? arch.modality : "";
  const supportsVision =
    explicitVision ?? (modality.includes("image") || VISION_MODEL_RE.test(id));

  const explicitTools =
    typeof caps.supports_tools === "boolean"
      ? caps.supports_tools
      : typeof caps.tools === "boolean"
        ? caps.tools
        : supportedParams.length > 0
          ? supportedParams.includes("tools")
          : undefined;
  const supportsTools = explicitTools ?? true;

  const explicitStreaming =
    typeof caps.supports_streaming === "boolean"
      ? caps.supports_streaming
      : typeof caps.streaming === "boolean"
        ? caps.streaming
        : undefined;
  const supportsStreaming = explicitStreaming ?? true;

  const maxContext =
    typeof caps.max_context_tokens === "number"
      ? caps.max_context_tokens
      : typeof raw.max_context_tokens === "number"
        ? raw.max_context_tokens
        : typeof raw.context_length === "number"
          ? raw.context_length
          : DEFAULT_CONTEXT_TOKENS;

  const supportedImageFormats = Array.isArray(caps.supported_image_formats)
    ? caps.supported_image_formats.map((f) => String(f))
    : [...DEFAULT_IMAGE_FORMATS];

  return {
    supports_vision: supportsVision,
    supports_tools: supportsTools,
    supports_streaming: supportsStreaming,
    max_context_tokens: maxContext,
    supported_image_formats: supportedImageFormats
  };
}

function serializeMessage(msg: ChatMessage): Record<string, unknown> {
  const out: Record<string, unknown> = {
    role: msg.role,
    content: msg.content
  };
  if (msg.tool_call_id !== undefined) {
    out.tool_call_id = msg.tool_call_id;
  }
  if (msg.name !== undefined) {
    out.name = msg.name;
  }
  const withTools = msg as ChatMessage & { tool_calls?: ChatToolCall[] };
  if (Array.isArray(withTools.tool_calls) && withTools.tool_calls.length > 0) {
    out.tool_calls = withTools.tool_calls;
  }
  return out;
}

function normalizeToolCalls(raw: unknown): ChatToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.map((item, idx) => {
    const entry = (item ?? {}) as Record<string, unknown>;
    const fn = (entry.function ?? {}) as Record<string, unknown>;
    const argsRaw = fn.arguments;
    return {
      id: typeof entry.id === "string" ? entry.id : `call_${idx}`,
      type: "function",
      function: {
        name: typeof fn.name === "string" ? fn.name : "",
        arguments:
          typeof argsRaw === "string" ? argsRaw : JSON.stringify(argsRaw ?? {})
      }
    };
  });
}

export class OpenAICompatProvider implements LLMProvider {
  private readonly baseUrl: string;
  private readonly defaultModel?: string;
  private readonly secretStore?: SecretStore;
  private readonly secretKeyName?: string;
  private readonly getApiKeyFn?: () => Promise<string | null>;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly defaultHeaders: Record<string, string>;

  constructor(options: OpenAICompatProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.defaultModel = options.model;
    this.secretStore = options.secretStore;
    this.secretKeyName = options.secretKeyName;
    this.getApiKeyFn = options.getApiKey;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };
  }

  async getModels(options: LLMRequestOptions = {}): Promise<ModelInfo[]> {
    const data = await this.requestJson<{ data?: Array<Record<string, unknown>> }>(
      "GET",
      "/models",
      undefined,
      options
    );
    const items = Array.isArray(data.data)
      ? data.data
      : Array.isArray(data)
        ? (data as Array<Record<string, unknown>>)
        : [];

    return items.map((item) => {
      const id = String(item.id ?? "");
      return {
        id,
        name: typeof item.name === "string" ? item.name : id,
        capabilities: inferModelCapabilities(item)
      };
    });
  }

  async validateConnection(options: LLMRequestOptions = {}): Promise<boolean> {
    try {
      await this.getModels(options);
      return true;
    } catch {
      return false;
    }
  }

  async probeCapabilities(
    modelId?: string,
    options: ProbeCapabilitiesOptions = {}
  ): Promise<ModelInfo> {
    const targetId = modelId ?? this.defaultModel;
    const models = await this.getModels(options);
    const matched = targetId
      ? models.find((m) => m.id === targetId)
      : models[0];

    const baseInfo: ModelInfo = matched ?? {
      id: targetId ?? "unknown",
      name: targetId ?? "unknown",
      capabilities: inferModelCapabilities({ id: targetId ?? "" })
    };

    if (!options.activeProbe || !targetId) {
      return baseInfo;
    }

    const supportsTools = await this.probeToolSupport(targetId, options);
    const supportsVision = await this.probeVisionSupport(targetId, options);

    return {
      ...baseInfo,
      capabilities: {
        ...baseInfo.capabilities,
        supports_tools: supportsTools,
        supports_vision: supportsVision
      }
    };
  }

  async chat(
    input: ChatInput,
    options: LLMRequestOptions = {}
  ): Promise<ChatResponse> {
    const model = input.model || this.defaultModel;
    if (!model) {
      throw new LLMProviderError("INVALID_ARGUMENT", "Model name is required");
    }

    const payload: Record<string, unknown> = {
      model,
      messages: input.messages.map(serializeMessage),
      stream: false
    };
    if (input.tools && input.tools.length > 0) {
      payload.tools = input.tools;
    }
    if (input.temperature !== undefined) {
      payload.temperature = input.temperature;
    }
    if (input.max_tokens !== undefined) {
      payload.max_tokens = input.max_tokens;
    }

    const raw = await this.requestJson<Record<string, unknown>>(
      "POST",
      "/chat/completions",
      payload,
      options
    );

    const choices = Array.isArray(raw.choices)
      ? (raw.choices as Array<Record<string, unknown>>)
      : [];
    const first = choices[0];
    if (!first) {
      throw new LLMProviderError(
        "INTERNAL_ERROR",
        "LLM response contained no choices"
      );
    }

    const message = (first.message ?? {}) as Record<string, unknown>;
    const content = typeof message.content === "string" ? message.content : null;
    const toolCalls = normalizeToolCalls(message.tool_calls);

    return {
      id: typeof raw.id === "string" ? raw.id : `chat_${Date.now()}`,
      model: typeof raw.model === "string" ? raw.model : model,
      content,
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
      finish_reason:
        typeof first.finish_reason === "string"
          ? first.finish_reason
          : toolCalls
            ? "tool_calls"
            : "stop"
    };
  }

  async *stream(
    input: ChatInput,
    options: LLMRequestOptions = {}
  ): AsyncIterable<ChatChunk> {
    const model = input.model || this.defaultModel;
    if (!model) {
      throw new LLMProviderError("INVALID_ARGUMENT", "Model name is required");
    }

    const payload: Record<string, unknown> = {
      model,
      messages: input.messages.map(serializeMessage),
      stream: true
    };
    if (input.tools && input.tools.length > 0) {
      payload.tools = input.tools;
    }
    if (input.temperature !== undefined) {
      payload.temperature = input.temperature;
    }
    if (input.max_tokens !== undefined) {
      payload.max_tokens = input.max_tokens;
    }

    const apiKey = await this.resolveApiKey();
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const { signal, cleanup, isCallerAborted, isTimedOut } = combineSignals(
      options.signal,
      timeoutMs
    );

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.buildHeaders(apiKey, true),
        body: JSON.stringify(payload),
        signal
      });
    } catch (err) {
      cleanup();
      throw this.normalizeFetchError(err, isCallerAborted(), isTimedOut());
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      cleanup();
      throw this.normalizeHttpError(response.status, errorText, apiKey);
    }

    if (!response.body) {
      cleanup();
      throw new LLMProviderError("INTERNAL_ERROR", "Stream response had no body");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        if (options.signal?.aborted) {
          throw new LLMProviderError("CANCELLED", "Stream aborted by caller");
        }
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf("\n");

          if (!line.startsWith("data:")) continue;
          const rawData = line.slice(5).trim();
          if (!rawData || rawData === "[DONE]") {
            if (rawData === "[DONE]") return;
            continue;
          }

          const parsed = JSON.parse(rawData) as Record<string, unknown>;
          const choices = Array.isArray(parsed.choices)
            ? (parsed.choices as Array<Record<string, unknown>>)
            : [];
          const first = choices[0];
          if (!first) continue;
          const delta = (first.delta ?? {}) as Record<string, unknown>;
          const deltaContent =
            typeof delta.content === "string" ? delta.content : undefined;
          const toolCalls = Array.isArray(delta.tool_calls)
            ? (delta.tool_calls as Partial<ChatToolCall>[])
            : undefined;
          const finishReason =
            typeof first.finish_reason === "string" || first.finish_reason === null
              ? (first.finish_reason as string | null)
              : undefined;

          yield {
            id: typeof parsed.id === "string" ? parsed.id : "",
            ...(deltaContent !== undefined ? { delta_content: deltaContent } : {}),
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
            ...(finishReason !== undefined ? { finish_reason: finishReason } : {})
          };
        }
      }
    } catch (err) {
      if (err instanceof LLMProviderError) throw err;
      throw this.normalizeFetchError(err, isCallerAborted(), isTimedOut());
    } finally {
      cleanup();
      reader.releaseLock();
    }
  }

  private async probeToolSupport(
    model: string,
    options: LLMRequestOptions
  ): Promise<boolean> {
    try {
      await this.chat(
        {
          model,
          max_tokens: 1,
          messages: [{ role: "user", content: "ping" }],
          tools: [
            {
              type: "function",
              function: {
                name: "noop_probe",
                description: "Probe tool support",
                parameters: { type: "object", properties: {} }
              }
            }
          ]
        },
        options
      );
      return true;
    } catch (err) {
      if (err instanceof LLMProviderError && err.code === "INVALID_ARGUMENT") {
        return false;
      }
      throw err;
    }
  }

  private async probeVisionSupport(
    model: string,
    options: LLMRequestOptions
  ): Promise<boolean> {
    // Minimal 1x1 transparent PNG to verify multimodal image_url acceptance.
    const tinyPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    try {
      await this.chat(
        {
          model,
          max_tokens: 1,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "ping" },
                { type: "image_url", image_url: { url: tinyPng, detail: "low" } }
              ]
            }
          ]
        },
        options
      );
      return true;
    } catch (err) {
      if (err instanceof LLMProviderError && err.code === "INVALID_ARGUMENT") {
        return false;
      }
      throw err;
    }
  }

  private async resolveApiKey(): Promise<string | null> {
    if (this.getApiKeyFn) {
      const val = await this.getApiKeyFn();
      return val && val.trim().length > 0 ? val.trim() : null;
    }
    if (!this.secretStore) return null;

    if (this.secretKeyName) {
      const val = await this.secretStore.getSecret(this.secretKeyName);
      return val && val.trim().length > 0 ? val.trim() : null;
    }

    for (const candidate of DEFAULT_SECRET_KEY_NAMES) {
      const val = await this.secretStore.getSecret(candidate);
      if (val && val.trim().length > 0) {
        return val.trim();
      }
    }
    return null;
  }

  private buildHeaders(
    apiKey: string | null,
    hasBody: boolean
  ): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.defaultHeaders
    };
    if (hasBody) {
      headers["Content-Type"] = "application/json";
    }
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    endpoint: string,
    body: unknown,
    options: LLMRequestOptions
  ): Promise<T> {
    const apiKey = await this.resolveApiKey();
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const { signal, cleanup, isCallerAborted, isTimedOut } = combineSignals(
      options.signal,
      timeoutMs
    );

    try {
      const response = await this.fetchFn(`${this.baseUrl}${endpoint}`, {
        method,
        headers: this.buildHeaders(apiKey, body !== undefined),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal
      });

      const rawText = await response.text();
      if (!response.ok) {
        throw this.normalizeHttpError(response.status, rawText, apiKey);
      }
      return JSON.parse(rawText) as T;
    } catch (err) {
      if (err instanceof LLMProviderError) throw err;
      throw this.normalizeFetchError(err, isCallerAborted(), isTimedOut());
    } finally {
      cleanup();
    }
  }

  private normalizeHttpError(
    status: number,
    rawBody: string,
    apiKey: string | null
  ): LLMProviderError {
    const { code, retryable } = mapHttpStatusToErrorCode(status);
    let detail = rawBody;
    try {
      const parsed = JSON.parse(rawBody) as { error?: { message?: string } };
      if (parsed?.error?.message) {
        detail = parsed.error.message;
      }
    } catch {
      // Keep raw body text when upstream response is non-JSON.
    }
    const safeDetail = redactSecretFromText(detail.trim(), apiKey);
    const suffix = safeDetail ? `: ${safeDetail.slice(0, 300)}` : "";
    return new LLMProviderError(code, `LLM HTTP ${status}${suffix}`, {
      status,
      retryable
    });
  }

  private normalizeFetchError(
    err: unknown,
    callerAborted: boolean,
    timedOut: boolean
  ): LLMProviderError {
    if (callerAborted) {
      return new LLMProviderError("CANCELLED", "LLM request cancelled", {
        retryable: false,
        cause: err
      });
    }
    if (
      timedOut ||
      (err instanceof Error &&
        (err.name === "TimeoutError" || err.name === "AbortError"))
    ) {
      return new LLMProviderError("TIMEOUT", "LLM request timed out", {
        retryable: true,
        cause: err
      });
    }
    const message = err instanceof Error ? err.message : String(err);
    return new LLMProviderError("INTERNAL_ERROR", `LLM request failed: ${message}`, {
      retryable: true,
      cause: err
    });
  }
}
