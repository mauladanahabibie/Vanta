import { createHash } from "node:crypto";
import type { ApprovalMode } from "@danzz/contracts";
import type { ApprovalRecord, SqliteStore } from "../store/sqlite-store.js";

export type PolicyCaller = "internal" | "mcp";
export type PolicyApprovalMode = "risk_based" | "always_ask" | "yolo";
export type McpScope = "observe" | "interact" | "execute";
export type PolicyRiskLevel = "observe" | "interact" | "execute";
export type PolicyAction = "allow" | "require_approval" | "deny";
export type SecurityProfile = "safe" | "read_only" | "full";
export type ToolPolicyAction = "allow" | "ask" | "deny";

export interface PolicyActiveWindow {
  title?: string;
  app_name?: string;
}

export interface PolicyContext {
  toolName: string;
  args: Record<string, unknown>;
  caller: PolicyCaller;
  approvalMode?: PolicyApprovalMode | ApprovalMode;
  mcpScopes?: McpScope[];
  approvalId?: string;
  taskId?: string;
  requestId?: string;
  activeWindow?: PolicyActiveWindow;
}

export interface PolicyApprovalInfo {
  approval_id: string;
  args_hash: string;
  expires_at: string;
}

export interface PolicyDecision {
  decision: PolicyAction;
  riskTier: PolicyRiskLevel;
  argsHash: string;
  reason: string;
  errorCode?: "PERMISSION_DENIED" | "APPROVAL_REQUIRED" | "APPROVAL_DENIED";
  approval?: PolicyApprovalInfo;
}

export interface PolicyEngineOptions {
  now?: () => number;
  defaultApprovalTtlMs?: number;
}

const DEFAULT_APPROVAL_TTL_MS = 300_000;

export const TOOL_RISK_TIERS: Readonly<Record<string, PolicyRiskLevel>> = {
  "computer.screenshot": "observe",
  "screen.list_displays": "observe",
  "window.list": "observe",
  "accessibility.get_tree": "observe",
  "vision.ocr": "observe",
  "system.get_info": "observe",
  "task.get_status": "observe",
  "clipboard.read": "observe",
  "process.list": "observe",

  "computer.click": "interact",
  "computer.move_mouse": "interact",
  "computer.type_text": "interact",
  "computer.press_key": "interact",
  "computer.scroll": "interact",
  "computer.drag": "interact",
  "window.focus": "interact",
  "accessibility.click_element": "interact",
  "task.cancel": "interact",
  "clipboard.write": "interact",
  "desktop.notify": "interact",

  "process.launch": "execute",
  "process.kill": "execute",
  "shell.execute": "execute"
};

const SENSITIVE_APP_SUBSTRINGS = [
  "1password",
  "bitwarden",
  "keepassxc",
  "polkit",
  "sudo"
];

const KEY_ALIASES: Readonly<Record<string, string>> = {
  control: "ctrl",
  ctrl_l: "ctrl",
  ctrl_r: "ctrl",
  alt_l: "alt",
  alt_r: "alt",
  delete: "del",
  escape: "esc",
  super_l: "super",
  super_r: "super",
  meta: "super",
  win: "super"
};

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalize(item)));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        out[key] = canonicalize(entry);
      }
    }
    return out;
  }
  return value;
}

export function hashArgs(toolName: string, args: unknown): string {
  const payload = JSON.stringify({
    toolName,
    args: canonicalize(args ?? {})
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function normalizeApprovalMode(
  mode: PolicyContext["approvalMode"]
): PolicyApprovalMode {
  if (mode === "yolo" || mode === "never") {
    return "yolo";
  }
  if (mode === "always_ask" || mode === "always") {
    return "always_ask";
  }
  return "risk_based";
}

function isDangerousHotkey(keys: unknown): boolean {
  if (!Array.isArray(keys) || keys.length === 0) {
    return false;
  }
  const normalized = keys
    .map((k) => String(k).trim().toLowerCase())
    .map((k) => KEY_ALIASES[k] ?? k);
  const combo = [...new Set(normalized)].sort().join("+");

  if (
    combo === "alt+ctrl+del" ||
    combo === "alt+backspace+ctrl" ||
    combo === "alt+ctrl+esc"
  ) {
    return true;
  }

  const hasCtrlAlt = normalized.includes("ctrl") && normalized.includes("alt");
  if (hasCtrlAlt && normalized.some((k) => /^f([1-9]|1[0-2])$/.test(k))) {
    return true;
  }

  return false;
}

function isSensitiveWindow(activeWindow?: PolicyActiveWindow): boolean {
  if (!activeWindow) return false;
  const haystacks = [
    activeWindow.app_name?.toLowerCase() ?? "",
    activeWindow.title?.toLowerCase() ?? ""
  ];
  return SENSITIVE_APP_SUBSTRINGS.some((pattern) =>
    haystacks.some((text) => text.includes(pattern))
  );
}

export class PolicyEngine {
  private readonly store: SqliteStore;
  private readonly now: () => number;
  private readonly defaultApprovalTtlMs: number;

  constructor(store: SqliteStore, options: PolicyEngineOptions = {}) {
    this.store = store;
    this.now = options.now ?? (() => Date.now());
    this.defaultApprovalTtlMs =
      options.defaultApprovalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
  }

  getRiskTier(toolName: string): PolicyRiskLevel | null {
    return TOOL_RISK_TIERS[toolName] ?? null;
  }

  createPendingApproval(input: {
    requestId?: string;
    taskId?: string;
    toolName: string;
    args: Record<string, unknown>;
    reason: string;
    ttlMs?: number;
  }): ApprovalRecord {
    const nowMs = this.now();
    const ttlMs = input.ttlMs ?? this.defaultApprovalTtlMs;
    const argsHash = hashArgs(input.toolName, input.args);
    return this.store.createApproval({
      request_id: input.requestId ?? `req_${nowMs}`,
      task_id: input.taskId ?? null,
      tool_name: input.toolName,
      args: input.args,
      args_hash: argsHash,
      reason: input.reason,
      created_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + ttlMs).toISOString()
    });
  }

  issueApprovalGrant(
    requestId: string,
    toolName: string,
    args: Record<string, unknown>,
    reason: string,
    ttlMs?: number,
    taskId?: string
  ): ApprovalRecord {
    return this.createPendingApproval({
      requestId,
      taskId,
      toolName,
      args,
      reason,
      ttlMs
    });
  }

  resolveApproval(
    approvalId: string,
    approved: boolean,
    exactArgs?: Record<string, unknown>
  ): ApprovalRecord {
    const record = this.store.getApproval(approvalId);
    if (!record) {
      throw new Error(`Approval '${approvalId}' not found`);
    }

    const nowMs = this.now();
    const resolvedAt = new Date(nowMs).toISOString();

    if (nowMs > Date.parse(record.expires_at)) {
      if (record.status === "pending") {
        this.store.resolveApproval(approvalId, "denied", resolvedAt);
      }
      throw new Error(`Approval '${approvalId}' has expired`);
    }

    if (exactArgs !== undefined) {
      const exactHash = hashArgs(record.tool_name, exactArgs);
      if (exactHash !== record.args_hash) {
        throw new Error(
          `Approval '${approvalId}' arguments do not match pending request`
        );
      }
    }

    return this.store.resolveApproval(
      approvalId,
      approved ? "approved" : "denied",
      resolvedAt
    );
  }

  evaluate(ctx: PolicyContext): PolicyDecision {
    const riskTier = this.getRiskTier(ctx.toolName);
    const argsHash = hashArgs(ctx.toolName, ctx.args);

    if (!riskTier) {
      return {
        decision: "deny",
        riskTier: "execute",
        argsHash,
        errorCode: "PERMISSION_DENIED",
        reason: `Unknown tool '${ctx.toolName}' is not permitted`
      };
    }

    if (ctx.caller === "mcp") {
      const scopes = ctx.mcpScopes ?? [];
      if (!scopes.includes(riskTier)) {
        return {
          decision: "deny",
          riskTier,
          argsHash,
          errorCode: "PERMISSION_DENIED",
          reason: `MCP caller lacks required '${riskTier}' scope for '${ctx.toolName}'`
        };
      }
    }

    const rawProfile = this.store.getSetting<string>("security_profile");
    const securityProfile: SecurityProfile =
      rawProfile === "read_only" || rawProfile === "full" ? rawProfile : "safe";
    const rawToolPolicies = this.store.getSetting<Record<string, unknown>>("tool_policies");
    const toolOverrideRaw =
      rawToolPolicies && typeof rawToolPolicies === "object"
        ? rawToolPolicies[ctx.toolName]
        : undefined;
    const toolOverride: ToolPolicyAction | undefined =
      toolOverrideRaw === "allow" || toolOverrideRaw === "ask" || toolOverrideRaw === "deny"
        ? toolOverrideRaw
        : undefined;

    if (toolOverride === "deny") {
      return {
        decision: "deny",
        riskTier,
        argsHash,
        errorCode: "PERMISSION_DENIED",
        reason: `Tool '${ctx.toolName}' is denied by per-tool policy`
      };
    }

    if (securityProfile === "read_only" && riskTier !== "observe" && toolOverride !== "allow") {
      return {
        decision: "deny",
        riskTier,
        argsHash,
        errorCode: "PERMISSION_DENIED",
        reason: `Security profile 'read_only' blocks '${ctx.toolName}' (${riskTier} tier)`
      };
    }

    if (ctx.approvalId !== undefined) {
      return this.verifyApprovalGrant(ctx, riskTier, argsHash);
    }

    if (toolOverride === "allow") {
      return {
        decision: "allow",
        riskTier,
        argsHash,
        reason: `Allowed by per-tool policy for '${ctx.toolName}'`
      };
    }

    const effectiveCtx: PolicyContext =
      securityProfile === "full" && toolOverride !== "ask"
        ? { ...ctx, approvalMode: "yolo" }
        : ctx;

    const approvalReason =
      toolOverride === "ask"
        ? `Tool '${ctx.toolName}' requires approval under per-tool policy`
        : this.getApprovalReason(effectiveCtx, riskTier);
    if (approvalReason !== null) {
      const pending = this.createPendingApproval({
        requestId: ctx.requestId,
        taskId: ctx.taskId,
        toolName: ctx.toolName,
        args: ctx.args,
        reason: approvalReason
      });
      return {
        decision: "require_approval",
        riskTier,
        argsHash,
        errorCode: "APPROVAL_REQUIRED",
        reason: approvalReason,
        approval: {
          approval_id: pending.id,
          args_hash: pending.args_hash,
          expires_at: pending.expires_at
        }
      };
    }

    return {
      decision: "allow",
      riskTier,
      argsHash,
      reason: `Allowed under ${normalizeApprovalMode(effectiveCtx.approvalMode)} policy`
    };
  }

  private verifyApprovalGrant(
    ctx: PolicyContext,
    riskTier: PolicyRiskLevel,
    argsHash: string
  ): PolicyDecision {
    const approvalId = ctx.approvalId!;
    const record = this.store.getApproval(approvalId);

    if (!record) {
      return {
        decision: "deny",
        riskTier,
        argsHash,
        errorCode: "APPROVAL_DENIED",
        reason: `Approval '${approvalId}' was not found`
      };
    }

    if (record.status !== "approved") {
      return {
        decision: "deny",
        riskTier,
        argsHash,
        errorCode: "APPROVAL_DENIED",
        reason: `Approval '${approvalId}' status is '${record.status}'`
      };
    }

    if (record.tool_name !== ctx.toolName) {
      return {
        decision: "deny",
        riskTier,
        argsHash,
        errorCode: "APPROVAL_DENIED",
        reason: `Approval '${approvalId}' is bound to '${record.tool_name}', not '${ctx.toolName}'`
      };
    }

    if (record.args_hash !== argsHash) {
      return {
        decision: "deny",
        riskTier,
        argsHash,
        errorCode: "APPROVAL_DENIED",
        reason: `Arguments do not match approved hash for '${approvalId}'`
      };
    }

    const nowMs = this.now();
    if (nowMs > Date.parse(record.expires_at)) {
      return {
        decision: "deny",
        riskTier,
        argsHash,
        errorCode: "APPROVAL_DENIED",
        reason: `Approval '${approvalId}' has expired`
      };
    }

    // Consume atomically so a grant can never be replayed.
    const consumed = this.store.consumeApproval(
      approvalId,
      new Date(nowMs).toISOString()
    );
    if (!consumed) {
      return {
        decision: "deny",
        riskTier,
        argsHash,
        errorCode: "APPROVAL_DENIED",
        reason: `Approval '${approvalId}' has already been consumed`
      };
    }

    return {
      decision: "allow",
      riskTier,
      argsHash,
      reason: `Approved via grant '${approvalId}'`
    };
  }

  private getApprovalReason(
    ctx: PolicyContext,
    riskTier: PolicyRiskLevel
  ): string | null {
    if (normalizeApprovalMode(ctx.approvalMode) === "yolo") {
      return null;
    }

    if (riskTier === "execute") {
      return `Tool '${ctx.toolName}' requires explicit execution approval`;
    }

    if (ctx.toolName === "computer.type_text" && ctx.args.sensitive === true) {
      return "Typing sensitive text requires explicit user approval";
    }

    if (
      ctx.toolName === "computer.press_key" &&
      isDangerousHotkey(ctx.args.keys)
    ) {
      return "Dangerous key combination requires explicit user approval";
    }

    if (riskTier === "interact" && isSensitiveWindow(ctx.activeWindow)) {
      return "Interacting with a sensitive application requires explicit user approval";
    }

    if (
      riskTier === "interact" &&
      normalizeApprovalMode(ctx.approvalMode) === "always_ask"
    ) {
      return `Interactive tool '${ctx.toolName}' requires approval in always_ask mode`;
    }

    return null;
  }
}
