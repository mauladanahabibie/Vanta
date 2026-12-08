import type {
  ChatChunk,
  ChatInput,
  ChatResponse,
  LLMProvider,
  ModelInfo
} from "@danzz/contracts";
import { LLMProviderError, type LLMRequestOptions } from "./openai-provider.js";

export interface MockChatResult extends Omit<ChatResponse, "id" | "model"> {
  id?: string;
  model?: string;
  delayMs?: number;
}

export type MockLLMResponder = (
  input: ChatInput,
  callIndex: number
) => MockChatResult | Promise<MockChatResult>;

export type MockLLMResponse = MockChatResult | Error | MockLLMResponder;

export interface MockLLMProviderOptions {
  responses?: MockLLMResponse[];
  responder?: MockLLMResponder;
  repeatLast?: boolean;
  delayMs?: number;
  models?: ModelInfo[];
  connectionValid?: boolean;
}

const DEFAULT_MOCK_MODELS: ModelInfo[] = [
  {
    id: "mock-vision-model",
    name: "Mock Vision Model",
    capabilities: {
      supports_vision: true,
      supports_tools: true,
      supports_streaming: true,
      max_context_tokens: 128_000,
      supported_image_formats: ["image/png", "image/jpeg"]
    }
  }
];

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new LLMProviderError("CANCELLED", "Mock LLM request cancelled")
    );
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LLMProviderError("CANCELLED", "Mock LLM request cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class MockLLMProvider implements LLMProvider {
  private readonly queue: MockLLMResponse[];
  private readonly responder?: MockLLMResponder;
  private readonly repeatLast: boolean;
  private readonly defaultDelayMs: number;
  private readonly models: ModelInfo[];
  private connectionValid: boolean;
  private readonly calls: ChatInput[] = [];
  private cursor = 0;

  constructor(options: MockLLMProviderOptions = {}) {
    this.queue = [...(options.responses ?? [])];
    this.responder = options.responder;
    this.repeatLast = options.repeatLast ?? false;
    this.defaultDelayMs = options.delayMs ?? 0;
    this.models = options.models ?? structuredClone(DEFAULT_MOCK_MODELS);
    this.connectionValid = options.connectionValid ?? true;
  }

  enqueueResponse(response: MockLLMResponse): void {
    this.queue.push(response);
  }

  setConnectionValid(valid: boolean): void {
    this.connectionValid = valid;
  }

  getCalls(): ChatInput[] {
    return [...this.calls];
  }

  reset(): void {
    this.calls.length = 0;
    this.cursor = 0;
  }

  async getModels(): Promise<ModelInfo[]> {
    return structuredClone(this.models);
  }

  async validateConnection(): Promise<boolean> {
    return this.connectionValid;
  }

  async chat(
    input: ChatInput,
    options: LLMRequestOptions = {}
  ): Promise<ChatResponse> {
    if (options.signal?.aborted) {
      throw new LLMProviderError("CANCELLED", "Mock LLM request cancelled");
    }

    const callIndex = this.calls.length;
    this.calls.push(structuredClone(input));

    const item = this.pickResponse(callIndex);
    if (item instanceof Error) {
      await waitWithSignal(this.defaultDelayMs, options.signal);
      throw item;
    }

    const resolved =
      typeof item === "function" ? await item(input, callIndex) : item;
    const delayMs = resolved.delayMs ?? this.defaultDelayMs;
    await waitWithSignal(delayMs, options.signal);

    return {
      id: resolved.id ?? `mock_chat_${callIndex + 1}`,
      model: resolved.model ?? input.model,
      content: resolved.content ?? null,
      ...(resolved.tool_calls ? { tool_calls: resolved.tool_calls } : {}),
      finish_reason:
        resolved.finish_reason ??
        (resolved.tool_calls && resolved.tool_calls.length > 0
          ? "tool_calls"
          : "stop")
    };
  }

  async *stream(
    input: ChatInput,
    options: LLMRequestOptions = {}
  ): AsyncIterable<ChatChunk> {
    const response = await this.chat(input, options);
    if (response.content) {
      yield {
        id: response.id,
        delta_content: response.content,
        finish_reason: null
      };
    }
    if (response.tool_calls && response.tool_calls.length > 0) {
      yield {
        id: response.id,
        tool_calls: response.tool_calls,
        finish_reason: null
      };
    }
    yield {
      id: response.id,
      finish_reason: response.finish_reason
    };
  }

  private pickResponse(callIndex: number): MockLLMResponse {
    if (this.responder) {
      return this.responder;
    }
    if (this.cursor < this.queue.length) {
      const next = this.queue[this.cursor]!;
      this.cursor += 1;
      return next;
    }
    if (this.repeatLast && this.queue.length > 0) {
      return this.queue[this.queue.length - 1]!;
    }
    throw new Error(
      `MockLLMProvider exhausted scripted responses at call index ${callIndex}`
    );
  }
}
