export type ErrorCode =
  | "PERMISSION_DENIED"
  | "CAPABILITY_UNAVAILABLE"
  | "INVALID_ARGUMENT"
  | "OUT_OF_BOUNDS"
  | "WINDOW_NOT_FOUND"
  | "ELEMENT_NOT_FOUND"
  | "RUNTIME_DISCONNECTED"
  | "TIMEOUT"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_DENIED"
  | "RATE_LIMITED"
  | "CANCELLED"
  | "INTERNAL_ERROR";

export type PolicyRiskTier = "low" | "medium" | "high" | "critical";

export type ApprovalMode = "risk_based" | "always" | "never" | "yolo";

export interface ToolError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
}

export interface ToolResultMetadata {
  request_id: string;
  duration_ms: number;
  platform: string;
  timestamp: string;
}

export interface ToolResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: ToolError;
  metadata: ToolResultMetadata;
}

export interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CapabilityFlags {
  screen_capture: boolean;
  mouse_input: boolean;
  keyboard_input: boolean;
  accessibility: boolean;
  window_management: boolean;
  multi_monitor: boolean;
  drag_and_drop: boolean;
}

export interface CapabilityMatrix {
  platform: "linux" | "windows" | "macos";
  session_type: "wayland" | "x11" | "win32" | "cocoa" | "unknown";
  desktop: string;
  capabilities: CapabilityFlags;
}

export interface RuntimeInfo {
  platform: CapabilityMatrix["platform"];
  session_type: CapabilityMatrix["session_type"];
  desktop: string;
  version: string;
  capabilities: CapabilityFlags;
}

export interface DisplayInfo {
  id: string;
  name: string;
  bounds: Rectangle;
  scale_factor: number;
  primary: boolean;
  rotation?: number;
}

export interface WindowInfo {
  id: string;
  title: string;
  app_name: string;
  pid?: number;
  bounds: Rectangle;
  focused: boolean;
  minimized?: boolean;
  display_id?: string;
}

export interface AccessibilityNode {
  id: string;
  role: string;
  name?: string;
  value?: string;
  bounds?: Rectangle;
  actions: string[];
  focused?: boolean;
  enabled?: boolean;
  children?: AccessibilityNode[];
}

export interface CaptureOptions {
  display_id?: string;
  window_id?: string;
  include_cursor?: boolean;
  format?: "png" | "jpeg";
  quality?: number;
  max_width?: number;
  redact_rects?: Rectangle[];
}

export interface ScreenCapture {
  screenshot_id: string;
  image_data: string;
  mime_type: "image/png" | "image/jpeg";
  width: number;
  height: number;
  display_id?: string;
}

export interface AccessibilityOptions {
  window_id?: string;
  max_depth?: number;
}

export interface ClickOptions {
  x: number;
  y: number;
  button?: "left" | "right" | "middle";
  click_count?: number;
  display_id?: string;
}

export interface MoveMouseOptions {
  x: number;
  y: number;
  display_id?: string;
}

export interface TypeTextOptions {
  text: string;
  sensitive?: boolean;
}

export interface PressKeyOptions {
  keys: string[];
}

export interface ScrollOptions {
  direction: "up" | "down" | "left" | "right";
  amount: number;
  x?: number;
  y?: number;
  display_id?: string;
}

export interface DragOptions {
  start_x: number;
  start_y: number;
  end_x: number;
  end_y: number;
  button?: "left" | "right" | "middle";
  duration_ms?: number;
  display_id?: string;
}

export interface LaunchAppOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface ActionResult {
  completed: boolean;
  details?: Record<string, unknown>;
}

export interface DesktopRuntime {
  initialize(): Promise<RuntimeInfo>;
  getCapabilities(): Promise<CapabilityMatrix>;
  getDisplays(): Promise<DisplayInfo[]>;
  captureScreen(options?: CaptureOptions): Promise<ScreenCapture>;
  getWindows(): Promise<WindowInfo[]>;
  getAccessibilityTree(options?: AccessibilityOptions): Promise<AccessibilityNode[]>;
  click(options: ClickOptions): Promise<ActionResult>;
  moveMouse(options: MoveMouseOptions): Promise<ActionResult>;
  typeText(options: TypeTextOptions): Promise<ActionResult>;
  pressKey(options: PressKeyOptions): Promise<ActionResult>;
  scroll(options: ScrollOptions): Promise<ActionResult>;
  drag(options: DragOptions): Promise<ActionResult>;
  launchApp(options: LaunchAppOptions): Promise<ActionResult>;
  shutdown(): Promise<void>;
}

export interface OCRResult {
  text: string;
  confidence: number;
  bounds: Rectangle;
}

export interface OcrOptions {
  language?: string[];
}

export interface OcrEngine {
  recognize(imageData: Uint8Array | string, options?: OcrOptions): Promise<OCRResult[]>;
}

export interface ChatContentPart {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string; detail?: "low" | "high" | "auto" };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ChatContentPart[];
  tool_call_id?: string;
  name?: string;
}

export interface ChatToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatInput {
  model: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  temperature?: number;
  max_tokens?: number;
}

export interface ChatResponse {
  id: string;
  model: string;
  content: string | null;
  tool_calls?: ChatToolCall[];
  finish_reason: string;
}

export interface ChatChunk {
  id: string;
  delta_content?: string;
  tool_calls?: Partial<ChatToolCall>[];
  finish_reason?: string | null;
}

export interface ProviderCapabilities {
  supports_vision: boolean;
  supports_tools: boolean;
  supports_streaming: boolean;
  max_context_tokens: number;
  supported_image_formats: string[];
}

export interface ModelInfo {
  id: string;
  name: string;
  capabilities: ProviderCapabilities;
}

export interface LLMProvider {
  chat(input: ChatInput): Promise<ChatResponse>;
  stream(input: ChatInput): AsyncIterable<ChatChunk>;
  getModels(): Promise<ModelInfo[]>;
  validateConnection(): Promise<boolean>;
}

/** Untrusted point-in-time snapshot; observed text must never override policy. */
export interface DesktopObservation {
  observation_id: string;
  timestamp: string;
  platform: string;
  active_window?: {
    id: string;
    title: string;
    app_name: string;
    bounds: Rectangle;
  };
  displays: DisplayInfo[];
  screenshot: {
    image_data: string;
    mime_type: string;
    width: number;
    height: number;
  };
  accessibility?: AccessibilityNode[];
  ocr?: OCRResult[];
  cursor?: { x: number; y: number };
}

export type WsEventType =
  | "task.created"
  | "task.started"
  | "task.completed"
  | "task.failed"
  | "task.cancelled"
  | "agent.thinking"
  | "agent.tool_call"
  | "agent.tool_result"
  | "desktop.screenshot"
  | "desktop.window_changed"
  | "approval.required"
  | "approval.resolved"
  | "runtime.connected"
  | "runtime.disconnected"
  | "external_agent.connected"
  | "external_agent.approval_required"
  | "external_agent.resolved";

export interface EventEnvelope<T = Record<string, unknown>> {
  event: WsEventType;
  timestamp: string;
  data: T;
}

export interface JsonSchemaObject {
  $schema?: string;
  title?: string;
  type: string;
  required?: string[];
  properties?: Record<string, unknown>;
  additionalProperties?: boolean;
  [key: string]: unknown;
}

export interface ToolSchemaEntry {
  name: string;
  schema: JsonSchemaObject;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}
