import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  listToolSchemas,
  validateToolArgs,
  type ApprovalMode,
  type DesktopRuntime,
  type ErrorCode,
  type JsonSchemaObject,
  type OcrEngine,
  type ToolResult
} from "@danzz/contracts";
import {
  DesktopRuntimeError,
  type ClickElementOptions,
  type FocusWindowOptions
} from "@danzz/runtime-client";
import { EphemeralScreenshotStore } from "@danzz/vision";
import {
  applyCoordinateGridOverlay,
  killSystemProcess,
  listSystemProcesses,
  readSystemClipboard,
  sendDesktopNotification,
  writeSystemClipboard
} from "./system-tools.js";
import {
  PolicyEngine,
  hashArgs,
  type McpScope,
  type PolicyActiveWindow,
  type PolicyApprovalInfo,
  type PolicyApprovalMode,
  type PolicyCaller,
  type PolicyRiskLevel
} from "../policy/policy-engine.js";
import {
  filterAccessibilityNodes,
  filterAllowedDisplays,
  filterVisibleWindows,
  filterWindowsByAllowedDisplays,
  getBlockedWindowRects,
  isCommandBlocked,
  isDisplayAllowed,
  isPointInBlockedWindow,
  isPointInDisallowedDisplay,
  isWindowBlocked,
  normalizeAllowedDisplays,
  normalizeBlockedApps
} from "../policy/privacy-guard.js";
import type { SqliteStore } from "../store/sqlite-store.js";

export type DesktopRuntimeClient = DesktopRuntime & {
  ping?: (timeoutMs?: number) => Promise<{ ok: boolean; latency_ms: number }>;
  focusWindow?: (options: FocusWindowOptions) => Promise<{ completed: boolean; details?: Record<string, unknown> }>;
  clickElement?: (options: ClickElementOptions) => Promise<{ completed: boolean; details?: Record<string, unknown> }>;
};

export interface ShellExecuteArgs {
  command: string;
  cwd?: string;
  timeout_ms?: number;
}

export interface ShellExecuteResult {
  exit_code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface ShellExecutor {
  execute(args: ShellExecuteArgs): Promise<ShellExecuteResult>;
}

export interface TaskControl {
  getStatus(taskId: string): Promise<unknown>;
  cancel(taskId: string, reason?: string): Promise<unknown>;
}

export interface ToolExecutionContext {
  caller: PolicyCaller;
  approvalMode?: PolicyApprovalMode | ApprovalMode;
  mcpScopes?: McpScope[];
  approvalId?: string;
  taskId?: string;
  requestId?: string;
  correlationId?: string;
  activeWindow?: PolicyActiveWindow;
}

export interface ToolDefinitionEntry {
  name: string;
  riskTier: PolicyRiskLevel;
  schema: JsonSchemaObject;
}

export interface ToolRegistryOptions {
  store: SqliteStore;
  policy: PolicyEngine;
  runtime: DesktopRuntimeClient;
  screenshotStore?: EphemeralScreenshotStore;
  ocrEngine?: OcrEngine;
  shellExecutor?: ShellExecutor;
  taskControl?: TaskControl;
  platform?: string;
}

const DEFAULT_SHELL_TIMEOUT_MS = 15_000;
const MAX_SHELL_OUTPUT_BYTES = 64 * 1024;

export class NodeShellExecutor implements ShellExecutor {
  execute(args: ShellExecuteArgs): Promise<ShellExecuteResult> {
    const timeoutMs = args.timeout_ms ?? DEFAULT_SHELL_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", args.command], {
        cwd: args.cwd,
        stdio: ["ignore", "pipe", "pipe"]
      });

      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;

      const appendChunk = (
        chunks: Buffer[],
        currentBytes: number,
        chunk: Buffer,
        onTruncate: () => void
      ): number => {
        if (currentBytes >= MAX_SHELL_OUTPUT_BYTES) {
          onTruncate();
          return currentBytes;
        }
        const remaining = MAX_SHELL_OUTPUT_BYTES - currentBytes;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          onTruncate();
          return MAX_SHELL_OUTPUT_BYTES;
        }
        chunks.push(chunk);
        return currentBytes + chunk.length;
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes = appendChunk(stdoutChunks, stdoutBytes, chunk, () => {
          stdoutTruncated = true;
        });
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBytes = appendChunk(stderrChunks, stderrBytes, chunk, () => {
          stderrTruncated = true;
        });
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 500).unref();
        reject(
          new DesktopRuntimeError(
            "TIMEOUT",
            `Shell command timed out after ${timeoutMs}ms`,
            true
          )
        );
      }, timeoutMs);

      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new DesktopRuntimeError("INTERNAL_ERROR", err.message, false));
      });

      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const truncated = stdoutTruncated || stderrTruncated;
        const stdoutSuffix = stdoutTruncated ? "\n...[truncated]" : "";
        const stderrSuffix = stderrTruncated ? "\n...[truncated]" : "";
        resolve({
          exit_code: code,
          stdout: Buffer.concat(stdoutChunks).toString("utf8") + stdoutSuffix,
          stderr: Buffer.concat(stderrChunks).toString("utf8") + stderrSuffix,
          truncated
        });
      });
    });
  }
}

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

export class ToolRegistry {
  private readonly store: SqliteStore;
  private readonly policy: PolicyEngine;
  private readonly runtime: DesktopRuntimeClient;
  private readonly screenshotStore: EphemeralScreenshotStore;
  private readonly ocrEngine?: OcrEngine;
  private readonly shellExecutor: ShellExecutor;
  private readonly taskControl: TaskControl;
  private platform: string;

  private readonly definitions: ToolDefinitionEntry[] = [];
  private readonly handlers = new Map<string, ToolHandler>();

  constructor(options: ToolRegistryOptions) {
    this.store = options.store;
    this.policy = options.policy;
    this.runtime = options.runtime;
    this.screenshotStore =
      options.screenshotStore ?? new EphemeralScreenshotStore();
    this.ocrEngine = options.ocrEngine;
    this.shellExecutor = options.shellExecutor ?? new NodeShellExecutor();
    this.platform = options.platform ?? process.platform;
    this.taskControl = options.taskControl ?? {
      getStatus: async (taskId) => {
        const task = this.store.getTask(taskId);
        if (!task) {
          throw new DesktopRuntimeError(
            "INVALID_ARGUMENT",
            `Task '${taskId}' not found`
          );
        }
        return task;
      },
      cancel: async (taskId, reason) => {
        const updated = this.store.updateTask(taskId, {
          status: "cancelled",
          error_code: "CANCELLED",
          error_message: reason ?? "Cancelled by tool call",
          completed_at: new Date().toISOString()
        });
        if (!updated) {
          throw new DesktopRuntimeError(
            "INVALID_ARGUMENT",
            `Task '${taskId}' not found`
          );
        }
        return updated;
      }
    };

    this.registerHandlers();
    this.loadDefinitions();
  }

  listTools(): ToolDefinitionEntry[] {
    return [...this.definitions];
  }

  hasTool(toolName: string): boolean {
    return this.handlers.has(toolName);
  }

  async execute<T = unknown>(
    toolName: string,
    rawArgs: unknown,
    ctx: ToolExecutionContext
  ): Promise<ToolResult<T>> {
    const startedAt = performance.now();
    const requestId = ctx.requestId ?? randomUUID();
    const correlationId = ctx.correlationId ?? requestId;
    const args =
      rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};

    const validation = validateToolArgs(toolName, rawArgs);
    if (!validation.valid || !this.handlers.has(toolName)) {
      const durationMs = Math.round(performance.now() - startedAt);
      const errorMessage = !this.handlers.has(toolName)
        ? `Unknown tool '${toolName}'`
        : validation.errors.join("; ");
      const riskTier = this.policy.getRiskTier(toolName) ?? "execute";
      const argsHash = hashArgs(toolName, rawArgs);

      this.recordOutcome({
        correlationId,
        taskId: ctx.taskId,
        toolName,
        caller: ctx.caller,
        decision: "deny",
        riskTier,
        args,
        argsHash,
        success: false,
        errorCode: "INVALID_ARGUMENT",
        errorMessage,
        durationMs,
        reason: errorMessage
      });

      return this.buildResult<T>(requestId, durationMs, false, undefined, {
        code: "INVALID_ARGUMENT",
        message: errorMessage,
        retryable: false
      });
    }

    const blockedApps = normalizeBlockedApps(this.store.getSetting("blocked_apps"));
    const allowedDisplays = normalizeAllowedDisplays(
      this.store.getSetting("allowed_displays")
    );
    if (blockedApps.length > 0 || allowedDisplays.length > 0) {
      const displayDenial =
        allowedDisplays.length > 0
          ? await this.checkDisplayAccessBlock(toolName, args, allowedDisplays)
          : null;
      const privacyDenial =
        displayDenial ??
        (blockedApps.length > 0
          ? await this.checkPrivacyBlock(toolName, args, blockedApps)
          : null);
      if (privacyDenial) {
        const durationMs = Math.round(performance.now() - startedAt);
        const riskTier = this.policy.getRiskTier(toolName) ?? "interact";
        const argsHash = hashArgs(toolName, args);
        this.recordOutcome({
          correlationId,
          taskId: ctx.taskId,
          toolName,
          caller: ctx.caller,
          decision: "deny",
          riskTier,
          args,
          argsHash,
          success: false,
          errorCode: "PERMISSION_DENIED",
          errorMessage: privacyDenial,
          durationMs,
          reason: privacyDenial
        });
        return this.buildResult<T>(requestId, durationMs, false, undefined, {
          code: "PERMISSION_DENIED",
          message: privacyDenial,
          retryable: false
        });
      }
    }

    const decision = this.policy.evaluate({
      toolName,
      args,
      caller: ctx.caller,
      approvalMode: ctx.approvalMode,
      mcpScopes: ctx.mcpScopes,
      approvalId: ctx.approvalId,
      taskId: ctx.taskId,
      requestId,
      activeWindow: ctx.activeWindow
    });

    if (decision.decision !== "allow") {
      const durationMs = Math.round(performance.now() - startedAt);
      const errorCode: ErrorCode =
        decision.errorCode ??
        (decision.decision === "require_approval"
          ? "APPROVAL_REQUIRED"
          : "PERMISSION_DENIED");

      this.recordOutcome({
        correlationId,
        taskId: ctx.taskId,
        toolName,
        caller: ctx.caller,
        decision: decision.decision,
        riskTier: decision.riskTier,
        args,
        argsHash: decision.argsHash,
        approvalId: decision.approval?.approval_id,
        success: false,
        errorCode,
        errorMessage: decision.reason,
        durationMs,
        reason: decision.reason
      });

      return this.buildResult<T>(
        requestId,
        durationMs,
        false,
        decision.approval as T | undefined,
        {
          code: errorCode,
          message: decision.reason,
          retryable: decision.decision === "require_approval"
        }
      );
    }

    const handler = this.handlers.get(toolName)!;
    try {
      const data = (await handler(args)) as T;
      const durationMs = Math.round(performance.now() - startedAt);

      this.recordOutcome({
        correlationId,
        taskId: ctx.taskId,
        toolName,
        caller: ctx.caller,
        decision: "allow",
        riskTier: decision.riskTier,
        args,
        argsHash: decision.argsHash,
        approvalId: ctx.approvalId,
        success: true,
        result: data,
        durationMs,
        reason: decision.reason
      });

      return this.buildResult<T>(requestId, durationMs, true, data);
    } catch (err) {
      const durationMs = Math.round(performance.now() - startedAt);
      const mapped = this.mapError(err);

      this.recordOutcome({
        correlationId,
        taskId: ctx.taskId,
        toolName,
        caller: ctx.caller,
        decision: "allow",
        riskTier: decision.riskTier,
        args,
        argsHash: decision.argsHash,
        approvalId: ctx.approvalId,
        success: false,
        errorCode: mapped.code,
        errorMessage: mapped.message,
        durationMs,
        reason: decision.reason
      });

      return this.buildResult<T>(requestId, durationMs, false, undefined, mapped);
    }
  }

  private loadDefinitions(): void {
    for (const entry of listToolSchemas()) {
      if (!this.handlers.has(entry.name)) {
        throw new Error(`Missing handler for schema tool '${entry.name}'`);
      }
      const riskTier = this.policy.getRiskTier(entry.name);
      if (!riskTier) {
        throw new Error(`Missing risk tier for schema tool '${entry.name}'`);
      }
      this.definitions.push({
        name: entry.name,
        riskTier,
        schema: entry.schema
      });
    }
  }

  private registerHandlers(): void {
    this.handlers.set("computer.screenshot", async (args) => {
      const blockedApps = normalizeBlockedApps(this.store.getSetting("blocked_apps"));
      let redactRects = undefined;
      if (blockedApps.length > 0) {
        const windows = await this.runtime.getWindows().catch(() => []);
        const rects = getBlockedWindowRects(windows, blockedApps);
        if (rects.length > 0) {
          redactRects = rects;
        }
      }
      const allowedDisplays = normalizeAllowedDisplays(
        this.store.getSetting("allowed_displays")
      );
      const requestedDisplayId = args.display_id as string | undefined;
      const effectiveDisplayId =
        requestedDisplayId ?? (allowedDisplays.length > 0 ? allowedDisplays[0] : undefined);
      const captureOpts = {
        display_id: effectiveDisplayId,
        window_id: args.window_id as string | undefined,
        include_cursor: args.include_cursor as boolean | undefined,
        format: args.format as "png" | "jpeg" | undefined,
        quality: args.quality as number | undefined,
        ...(redactRects ? { redact_rects: redactRects } : {})
      };
      let capture;
      try {
        capture = await this.runtime.captureScreen(captureOpts);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (redactRects && msg.includes("redact_rects")) {
          const { redact_rects: _ignored, ...fallbackOpts } = captureOpts;
          capture = await this.runtime.captureScreen(fallbackOpts);
        } else {
          throw err;
        }
      }
      let gridApplied = false;
      let gridStep: number | undefined;
      if (args.grid === true) {
        const overlaid = await applyCoordinateGridOverlay(
          capture,
          typeof args.grid_step === "number" ? args.grid_step : 100
        );
        capture = overlaid.capture;
        gridApplied = overlaid.grid_applied;
        gridStep = overlaid.grid_step;
      }
      const stored = this.screenshotStore.put(capture);
      const displays = await this.runtime.getDisplays().catch(() => []);
      const matchedDisplay =
        displays.find((d) => d.id === capture.display_id) ??
        displays.find((d) => d.primary) ??
        displays[0];
      return {
        ...capture,
        ...(matchedDisplay
          ? {
              display_origin: {
                x: matchedDisplay.bounds.x,
                y: matchedDisplay.bounds.y
              },
              display_bounds: matchedDisplay.bounds
            }
          : {}),
        ...(args.grid === true ? { grid_applied: gridApplied, grid_step: gridStep } : {}),
        screenshot_id: stored.screenshot_id,
        image_hash: stored.imageHash
      };
    });

    this.handlers.set("screen.list_displays", async () => {
      const allowedDisplays = normalizeAllowedDisplays(
        this.store.getSetting("allowed_displays")
      );
      const displays = await this.runtime.getDisplays();
      return filterAllowedDisplays(displays, allowedDisplays);
    });
    this.handlers.set("window.list", async () => {
      const blockedApps = normalizeBlockedApps(this.store.getSetting("blocked_apps"));
      const allowedDisplays = normalizeAllowedDisplays(
        this.store.getSetting("allowed_displays")
      );
      const windows = await this.runtime.getWindows();
      return filterWindowsByAllowedDisplays(
        filterVisibleWindows(windows, blockedApps),
        allowedDisplays
      );
    });

    this.handlers.set("window.focus", async (args) => {
      if (!this.runtime.focusWindow) {
        throw new DesktopRuntimeError(
          "CAPABILITY_UNAVAILABLE",
          "window.focus is not supported by the active runtime"
        );
      }
      return this.runtime.focusWindow({
        window_id: args.window_id as string
      });
    });

    this.handlers.set("accessibility.get_tree", async (args) => {
      const blockedApps = normalizeBlockedApps(this.store.getSetting("blocked_apps"));
      if (blockedApps.length > 0) {
        const windows = await this.runtime.getWindows().catch(() => []);
        const targetId = args.window_id as string | undefined;
        const targetWin = targetId
          ? windows.find((w) => w.id === targetId)
          : windows.find((w) => w.focused);
        if (targetWin && isWindowBlocked(targetWin, blockedApps)) {
          return [];
        }
      }
      const tree = await this.runtime.getAccessibilityTree({
        window_id: args.window_id as string | undefined,
        max_depth: args.max_depth as number | undefined
      });
      return filterAccessibilityNodes(tree, blockedApps);
    });

    this.handlers.set("accessibility.click_element", async (args) => {
      if (!this.runtime.clickElement) {
        throw new DesktopRuntimeError(
          "CAPABILITY_UNAVAILABLE",
          "accessibility.click_element is not supported by the active runtime"
        );
      }
      return this.runtime.clickElement({
        element_id: args.element_id as string,
        action: args.action as "invoke" | "select" | "toggle"
      });
    });

    const translateDisplayPoint = async (
      displayId: string | undefined,
      x: number,
      y: number
    ): Promise<{ x: number; y: number }> => {
      if (!displayId) return { x, y };
      const displays = await this.runtime.getDisplays().catch(() => []);
      const d = displays.find((item) => item.id === displayId);
      if (!d) return { x, y };
      const inGlobal =
        x >= d.bounds.x &&
        x < d.bounds.x + d.bounds.width &&
        y >= d.bounds.y &&
        y < d.bounds.y + d.bounds.height;
      if (inGlobal) return { x, y };
      const inLocal = x >= 0 && x < d.bounds.width && y >= 0 && y < d.bounds.height;
      if (inLocal) {
        return { x: d.bounds.x + x, y: d.bounds.y + y };
      }
      return { x, y };
    };

    this.handlers.set("computer.click", async (args) => {
      const displayId = args.display_id as string | undefined;
      const pt = await translateDisplayPoint(displayId, args.x as number, args.y as number);
      return this.runtime.click({
        x: pt.x,
        y: pt.y,
        button: args.button as "left" | "right" | "middle" | undefined,
        click_count: args.click_count as number | undefined,
        display_id: displayId
      });
    });

    this.handlers.set("computer.move_mouse", async (args) => {
      const displayId = args.display_id as string | undefined;
      const pt = await translateDisplayPoint(displayId, args.x as number, args.y as number);
      return this.runtime.moveMouse({
        x: pt.x,
        y: pt.y,
        display_id: displayId
      });
    });

    this.handlers.set("computer.type_text", (args) =>
      this.runtime.typeText({
        text: args.text as string,
        sensitive: args.sensitive as boolean | undefined
      })
    );

    this.handlers.set("computer.press_key", (args) =>
      this.runtime.pressKey({
        keys: args.keys as string[]
      })
    );

    this.handlers.set("computer.scroll", async (args) => {
      const displayId = args.display_id as string | undefined;
      const rawX = args.x as number | undefined;
      const rawY = args.y as number | undefined;
      const pt =
        rawX !== undefined && rawY !== undefined
          ? await translateDisplayPoint(displayId, rawX, rawY)
          : undefined;
      return this.runtime.scroll({
        direction: args.direction as "up" | "down" | "left" | "right",
        amount: args.amount as number,
        x: pt ? pt.x : rawX,
        y: pt ? pt.y : rawY,
        display_id: displayId
      });
    });

    this.handlers.set("computer.drag", async (args) => {
      const displayId = args.display_id as string | undefined;
      const start = await translateDisplayPoint(
        displayId,
        args.start_x as number,
        args.start_y as number
      );
      const end = await translateDisplayPoint(
        displayId,
        args.end_x as number,
        args.end_y as number
      );
      return this.runtime.drag({
        start_x: start.x,
        start_y: start.y,
        end_x: end.x,
        end_y: end.y,
        button: args.button as "left" | "right" | "middle" | undefined,
        duration_ms: args.duration_ms as number | undefined,
        display_id: displayId
      });
    });

    this.handlers.set("process.launch", (args) =>
      this.runtime.launchApp({
        command: args.command as string,
        args: args.args as string[] | undefined,
        cwd: args.cwd as string | undefined,
        env: args.env as Record<string, string> | undefined
      })
    );

    this.handlers.set("system.get_info", async () => {
      const info = await this.runtime.initialize();
      this.platform = info.platform;
      return info;
    });

    this.handlers.set("vision.ocr", async (args) => {
      if (!this.ocrEngine) {
        throw new DesktopRuntimeError(
          "CAPABILITY_UNAVAILABLE",
          "OCR engine is not configured"
        );
      }
      const screenshotId = args.screenshot_id as string;
      const stored = this.screenshotStore.get(screenshotId);
      if (!stored.ok) {
        throw new DesktopRuntimeError(
          "INVALID_ARGUMENT",
          stored.error.message
        );
      }
      const results = await this.ocrEngine.recognize(
        stored.entry.capture.image_data,
        { language: args.language as string[] | undefined }
      );
      return { screenshot_id: screenshotId, results };
    });

    this.handlers.set("task.get_status", (args) =>
      this.taskControl.getStatus(args.task_id as string)
    );

    this.handlers.set("task.cancel", (args) =>
      this.taskControl.cancel(
        args.task_id as string,
        args.reason as string | undefined
      )
    );

    this.handlers.set("shell.execute", (args) =>
      this.shellExecutor.execute({
        command: args.command as string,
        cwd: args.cwd as string | undefined,
        timeout_ms: args.timeout_ms as number | undefined
      })
    );

    this.handlers.set("clipboard.read", (args) =>
      readSystemClipboard(typeof args.max_length === "number" ? args.max_length : 16_384)
    );

    this.handlers.set("clipboard.write", (args) =>
      writeSystemClipboard(args.text as string)
    );

    this.handlers.set("process.list", (args) =>
      listSystemProcesses(
        typeof args.filter === "string" ? args.filter : undefined,
        typeof args.limit === "number" ? args.limit : 50
      )
    );

    this.handlers.set("process.kill", async (args) =>
      killSystemProcess(args.pid as number, args.force === true)
    );

    this.handlers.set("desktop.notify", (args) =>
      sendDesktopNotification(
        args.title as string,
        args.body as string,
        (args.urgency as "low" | "normal" | "critical" | undefined) ?? "normal"
      )
    );
  }

  private async checkDisplayAccessBlock(
    toolName: string,
    args: Record<string, unknown>,
    allowedDisplays: string[]
  ): Promise<string | null> {
    if (allowedDisplays.length === 0) return null;
    const explicitDisplay =
      typeof args.display_id === "string" && args.display_id.trim().length > 0
        ? args.display_id.trim()
        : undefined;
    if (explicitDisplay && !isDisplayAllowed(explicitDisplay, allowedDisplays)) {
      return `Display '${explicitDisplay}' is excluded by operator Display Access policy`;
    }

    if (
      toolName !== "computer.click" &&
      toolName !== "computer.move_mouse" &&
      toolName !== "computer.scroll" &&
      toolName !== "computer.drag"
    ) {
      return null;
    }
    if (explicitDisplay) {
      return null;
    }

    const displays = await this.runtime.getDisplays().catch(() => []);
    if (displays.length === 0) return null;

    const points: Array<[number, number]> = [];
    if (typeof args.x === "number" && typeof args.y === "number") {
      points.push([args.x, args.y]);
    }
    if (typeof args.start_x === "number" && typeof args.start_y === "number") {
      points.push([args.start_x, args.start_y]);
    }
    if (typeof args.end_x === "number" && typeof args.end_y === "number") {
      points.push([args.end_x, args.end_y]);
    }
    for (const [px, py] of points) {
      const blockedDisplay = isPointInDisallowedDisplay(px, py, displays, allowedDisplays);
      if (blockedDisplay) {
        return `Pointer action at (${px}, ${py}) targets excluded display '${blockedDisplay}'`;
      }
    }
    return null;
  }

  private async checkPrivacyBlock(
    toolName: string,
    args: Record<string, unknown>,
    blockedApps: string[]
  ): Promise<string | null> {
    if (toolName === "process.launch") {
      const cmd = typeof args.command === "string" ? args.command : "";
      const cmdArgs = Array.isArray(args.args)
        ? args.args.filter((a): a is string => typeof a === "string")
        : undefined;
      if (isCommandBlocked(cmd, cmdArgs, blockedApps)) {
        return `Launching '${cmd}' is blocked by Privacy Excluded Apps policy`;
      }
      return null;
    }

    if (
      toolName !== "window.focus" &&
      toolName !== "computer.click" &&
      toolName !== "computer.move_mouse" &&
      toolName !== "computer.scroll" &&
      toolName !== "computer.drag" &&
      toolName !== "computer.type_text" &&
      toolName !== "computer.press_key" &&
      toolName !== "accessibility.click_element"
    ) {
      return null;
    }

    const windows = await this.runtime.getWindows().catch(() => []);
    if (windows.length === 0) return null;

    if (toolName === "window.focus") {
      const winId = typeof args.window_id === "string" ? args.window_id : "";
      const target = windows.find((w) => w.id === winId);
      if (target && isWindowBlocked(target, blockedApps)) {
        return `Focusing '${target.app_name}' is blocked by Privacy Excluded Apps policy`;
      }
      return null;
    }

    if (
      toolName === "computer.click" ||
      toolName === "computer.move_mouse" ||
      toolName === "computer.scroll"
    ) {
      if (typeof args.x === "number" && typeof args.y === "number") {
        const hit = isPointInBlockedWindow(args.x, args.y, windows, blockedApps);
        if (hit) {
          return `Pointer action blocked: coordinates fall inside excluded app '${hit.app_name}'`;
        }
      }
      return null;
    }

    if (toolName === "computer.drag") {
      const startHit =
        typeof args.start_x === "number" && typeof args.start_y === "number"
          ? isPointInBlockedWindow(args.start_x, args.start_y, windows, blockedApps)
          : null;
      const endHit =
        typeof args.end_x === "number" && typeof args.end_y === "number"
          ? isPointInBlockedWindow(args.end_x, args.end_y, windows, blockedApps)
          : null;
      const hit = startHit ?? endHit;
      if (hit) {
        return `Drag action blocked: coordinates fall inside excluded app '${hit.app_name}'`;
      }
      return null;
    }

    // Keyboard & accessibility click actions: block when an excluded app currently holds focus.
    const focused = windows.find((w) => w.focused);
    if (focused && isWindowBlocked(focused, blockedApps)) {
      return `Input blocked while excluded app '${focused.app_name}' is focused`;
    }
    return null;
  }

  private recordOutcome(entry: {
    correlationId: string;
    taskId?: string;
    toolName: string;
    caller: PolicyCaller;
    decision: string;
    riskTier: PolicyRiskLevel;
    args: Record<string, unknown>;
    argsHash: string;
    approvalId?: string;
    success: boolean;
    result?: unknown;
    errorCode?: ErrorCode;
    errorMessage?: string;
    durationMs: number;
    reason?: string;
  }): void {
    this.store.recordAuditLog({
      correlation_id: entry.correlationId,
      task_id: entry.taskId ?? null,
      tool_name: entry.toolName,
      caller: entry.caller,
      decision: entry.decision,
      risk_tier: entry.riskTier,
      args: entry.args,
      args_hash: entry.argsHash,
      approval_id: entry.approvalId ?? null,
      success: entry.success,
      error_code: entry.errorCode ?? null,
      duration_ms: entry.durationMs,
      reason: entry.reason ?? null
    });

    const persistedResult = this.sanitizePersistedResult(
      entry.toolName,
      entry.result
    );

    this.store.recordToolCall({
      task_id: entry.taskId ?? null,
      correlation_id: entry.correlationId,
      tool_name: entry.toolName,
      args: entry.args,
      args_hash: entry.argsHash,
      caller: entry.caller,
      success: entry.success,
      result: persistedResult,
      error_code: entry.errorCode ?? null,
      error_message: entry.errorMessage ?? null,
      duration_ms: entry.durationMs
    });
  }

  private sanitizePersistedResult(toolName: string, result: unknown): unknown {
    if (
      toolName !== "computer.screenshot" ||
      result === null ||
      typeof result !== "object" ||
      Array.isArray(result)
    ) {
      return result;
    }
    const { image_data: _omitted, ...metadata } = result as Record<
      string,
      unknown
    >;
    return metadata;
  }

  private mapError(err: unknown): {
    code: ErrorCode;
    message: string;
    retryable: boolean;
  } {
    if (err instanceof DesktopRuntimeError) {
      return {
        code: err.code,
        message: err.message,
        retryable: err.retryable
      };
    }
    if (err instanceof Error) {
      return {
        code: "INTERNAL_ERROR",
        message: err.message,
        retryable: false
      };
    }
    return {
      code: "INTERNAL_ERROR",
      message: String(err),
      retryable: false
    };
  }

  private buildResult<T>(
    requestId: string,
    durationMs: number,
    success: boolean,
    data?: T,
    error?: { code: ErrorCode; message: string; retryable: boolean }
  ): ToolResult<T> {
    return {
      success,
      ...(data !== undefined ? { data } : {}),
      ...(error ? { error } : {}),
      metadata: {
        request_id: requestId,
        duration_ms: durationMs,
        platform: this.platform,
        timestamp: new Date().toISOString()
      }
    };
  }
}

export type { PolicyApprovalInfo };
