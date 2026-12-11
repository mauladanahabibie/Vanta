import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const SECRET_KEY_PATTERN = /api_?key|token|secret|password/i;
const REDACTED_VALUE = "[REDACTED]";

export const ALLOWED_SETTING_KEYS = [
  "base_url",
  "model",
  "approval_mode",
  "direct_actions_approval_mode",
  "security_profile",
  "tool_policies",
  "theme",
  "mcp_scopes",
  "external_agent_mode",
  "blocked_apps",
  "allowed_displays"
] as const;

export type AllowedSettingKey = (typeof ALLOWED_SETTING_KEYS)[number];
const ALLOWED_SETTING_KEY_SET = new Set<string>(ALLOWED_SETTING_KEYS);

export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export interface TaskRecord {
  id: string;
  prompt: string;
  mode: string;
  status: TaskStatus;
  approval_mode: string;
  max_steps: number;
  step_count: number;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface CreateTaskInput {
  id?: string;
  prompt: string;
  mode?: string;
  status?: TaskStatus;
  approval_mode?: string;
  max_steps?: number;
}

export interface UpdateTaskPatch {
  status?: TaskStatus;
  step_count?: number;
  result?: unknown;
  error_code?: string | null;
  error_message?: string | null;
  completed_at?: string | null;
}

export interface ToolCallRecord {
  id: string;
  task_id: string | null;
  correlation_id: string;
  tool_name: string;
  args_json: string;
  args_hash: string;
  caller: string;
  success: boolean;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  duration_ms: number;
  created_at: string;
}

export interface RecordToolCallInput {
  id?: string;
  task_id?: string | null;
  correlation_id: string;
  tool_name: string;
  args: unknown;
  args_hash: string;
  caller: string;
  success: boolean;
  result?: unknown;
  error_code?: string | null;
  error_message?: string | null;
  duration_ms: number;
  created_at?: string;
}

export type ApprovalStatus = "pending" | "approved" | "denied";

export interface ApprovalRecord {
  id: string;
  request_id: string;
  task_id: string | null;
  tool_name: string;
  args_json: string;
  args_hash: string;
  reason: string;
  status: ApprovalStatus;
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
  consumed_at: string | null;
}

export interface CreateApprovalInput {
  id?: string;
  request_id: string;
  task_id?: string | null;
  tool_name: string;
  args: unknown;
  args_hash: string;
  reason: string;
  created_at?: string;
  expires_at: string;
}

export interface AuditLogRecord {
  id: string;
  correlation_id: string;
  task_id: string | null;
  tool_name: string;
  caller: string;
  decision: string;
  risk_tier: string;
  args_json: string;
  args_hash: string;
  approval_id: string | null;
  success: boolean | null;
  error_code: string | null;
  duration_ms: number | null;
  reason: string | null;
  created_at: string;
}

export interface RecordAuditLogInput {
  id?: string;
  correlation_id: string;
  task_id?: string | null;
  tool_name: string;
  caller: string;
  decision: string;
  risk_tier: string;
  args: unknown;
  args_hash: string;
  approval_id?: string | null;
  success?: boolean | null;
  error_code?: string | null;
  duration_ms?: number | null;
  reason?: string | null;
  created_at?: string;
}

export interface AuditLogFilter {
  task_id?: string;
  tool_name?: string;
  decision?: string;
  limit?: number;
}

export function resolveDefaultDbPath(): string {
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  const baseDir = xdgDataHome || path.join(os.homedir(), ".local", "share");
  return path.join(baseDir, "danzz-computer", "database", "danzz.db");
}

export function redactValue(
  value: unknown,
  seen: Set<object> = new Set()
): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      return value.map((item) => redactValue(item, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = SECRET_KEY_PATTERN.test(key)
          ? REDACTED_VALUE
          : redactValue(entry, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

export function redactArgs(toolName: string, args: unknown): unknown {
  const redacted = redactValue(args);
  if (
    toolName === "computer.type_text" &&
    redacted !== null &&
    typeof redacted === "object" &&
    !Array.isArray(redacted)
  ) {
    const obj = redacted as Record<string, unknown>;
    if (obj.sensitive === true && "text" in obj) {
      obj.text = REDACTED_VALUE;
    }
  }
  return redacted;
}

function stripEphemeralScreenshotData(
  toolName: string,
  result: unknown
): unknown {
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

export class SqliteStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = resolveDefaultDbPath()) {
    const isMemory = dbPath === ":memory:";
    if (!isMemory) {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }

    this.db = new DatabaseSync(dbPath);

    if (!isMemory) {
      fs.chmodSync(dbPath, 0o600);
      this.db.exec("PRAGMA journal_mode = WAL;");
    }

    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  createTask(input: CreateTaskInput): TaskRecord {
    const now = new Date().toISOString();
    const record: TaskRecord = {
      id: input.id ?? `task_${randomUUID()}`,
      prompt: input.prompt,
      mode: input.mode ?? "autonomous",
      status: input.status ?? "queued",
      approval_mode: input.approval_mode ?? "risk_based",
      max_steps: input.max_steps ?? 30,
      step_count: 0,
      result_json: null,
      error_code: null,
      error_message: null,
      created_at: now,
      updated_at: now,
      completed_at: null
    };

    this.db
      .prepare(
        `INSERT INTO tasks (
          id, prompt, mode, status, approval_mode, max_steps, step_count,
          result_json, error_code, error_message, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.prompt,
        record.mode,
        record.status,
        record.approval_mode,
        record.max_steps,
        record.step_count,
        record.result_json,
        record.error_code,
        record.error_message,
        record.created_at,
        record.updated_at,
        record.completed_at
      );

    return record;
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    return row ? (row as unknown as TaskRecord) : null;
  }

  updateTask(id: string, patch: UpdateTaskPatch): TaskRecord | null {
    const existing = this.getTask(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    const updated: TaskRecord = {
      ...existing,
      status: patch.status ?? existing.status,
      step_count: patch.step_count ?? existing.step_count,
      result_json:
        patch.result !== undefined
          ? JSON.stringify(patch.result)
          : existing.result_json,
      error_code:
        patch.error_code !== undefined ? patch.error_code : existing.error_code,
      error_message:
        patch.error_message !== undefined
          ? patch.error_message
          : existing.error_message,
      updated_at: now,
      completed_at:
        patch.completed_at !== undefined
          ? patch.completed_at
          : existing.completed_at
    };

    this.db
      .prepare(
        `UPDATE tasks
         SET status = ?, step_count = ?, result_json = ?, error_code = ?,
             error_message = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`
      )
      .run(
        updated.status,
        updated.step_count,
        updated.result_json,
        updated.error_code,
        updated.error_message,
        updated.updated_at,
        updated.completed_at,
        id
      );

    return updated;
  }

  listTasks(limit = 50): TaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?")
      .all(limit);
    return rows as unknown as TaskRecord[];
  }

  recordToolCall(input: RecordToolCallInput): ToolCallRecord {
    const createdAt = input.created_at ?? new Date().toISOString();
    const id = input.id ?? `call_${randomUUID()}`;
    const argsJson = JSON.stringify(redactArgs(input.tool_name, input.args));
    const sanitizedResult =
      input.result !== undefined
        ? redactValue(stripEphemeralScreenshotData(input.tool_name, input.result))
        : undefined;
    const resultJson =
      sanitizedResult !== undefined ? JSON.stringify(sanitizedResult) : null;

    this.db
      .prepare(
        `INSERT INTO tool_calls (
          id, task_id, correlation_id, tool_name, args_json, args_hash,
          caller, success, result_json, error_code, error_message, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.task_id ?? null,
        input.correlation_id,
        input.tool_name,
        argsJson,
        input.args_hash,
        input.caller,
        input.success ? 1 : 0,
        resultJson,
        input.error_code ?? null,
        input.error_message ?? null,
        input.duration_ms,
        createdAt
      );

    return {
      id,
      task_id: input.task_id ?? null,
      correlation_id: input.correlation_id,
      tool_name: input.tool_name,
      args_json: argsJson,
      args_hash: input.args_hash,
      caller: input.caller,
      success: input.success,
      result_json: resultJson,
      error_code: input.error_code ?? null,
      error_message: input.error_message ?? null,
      duration_ms: input.duration_ms,
      created_at: createdAt
    };
  }

  getToolCall(id: string): ToolCallRecord | null {
    const row =
      this.db.prepare("SELECT * FROM tool_calls WHERE id = ?").get(id) ??
      this.db
        .prepare(
          "SELECT * FROM tool_calls WHERE correlation_id = ? ORDER BY created_at DESC LIMIT 1"
        )
        .get(id);
    if (!row) return null;
    return {
      ...(row as unknown as Omit<ToolCallRecord, "success">),
      success: Boolean((row as { success: number }).success)
    };
  }

  listToolCalls(taskId?: string, limit = 100): ToolCallRecord[] {
    const rows = taskId
      ? this.db
          .prepare(
            "SELECT * FROM tool_calls WHERE task_id = ? ORDER BY created_at ASC LIMIT ?"
          )
          .all(taskId, limit)
      : this.db
          .prepare("SELECT * FROM tool_calls ORDER BY created_at ASC LIMIT ?")
          .all(limit);

    return rows.map((row) => ({
      ...(row as unknown as Omit<ToolCallRecord, "success">),
      success: Boolean((row as { success: number }).success)
    }));
  }

  createApproval(input: CreateApprovalInput): ApprovalRecord {
    const createdAt = input.created_at ?? new Date().toISOString();
    const id = input.id ?? `apr_${randomUUID()}`;
    const argsJson = JSON.stringify(redactArgs(input.tool_name, input.args));

    this.db
      .prepare(
        `INSERT INTO approvals (
          id, request_id, task_id, tool_name, args_json, args_hash,
          reason, status, created_at, expires_at, resolved_at, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, NULL)`
      )
      .run(
        id,
        input.request_id,
        input.task_id ?? null,
        input.tool_name,
        argsJson,
        input.args_hash,
        input.reason,
        createdAt,
        input.expires_at
      );

    return {
      id,
      request_id: input.request_id,
      task_id: input.task_id ?? null,
      tool_name: input.tool_name,
      args_json: argsJson,
      args_hash: input.args_hash,
      reason: input.reason,
      status: "pending",
      created_at: createdAt,
      expires_at: input.expires_at,
      resolved_at: null,
      consumed_at: null
    };
  }

  getApproval(id: string): ApprovalRecord | null {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id);
    return row ? (row as unknown as ApprovalRecord) : null;
  }

  resolveApproval(
    id: string,
    status: "approved" | "denied",
    resolvedAt: string = new Date().toISOString()
  ): ApprovalRecord {
    const res = this.db
      .prepare(
        `UPDATE approvals
         SET status = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(status, resolvedAt, id);

    if (res.changes === 0) {
      throw new Error(`Approval '${id}' does not exist or is already resolved`);
    }
    const updated = this.getApproval(id);
    if (!updated) {
      throw new Error(`Approval '${id}' vanished after update`);
    }
    return updated;
  }

  // Single atomic update prevents concurrent replay of the same approval grant.
  consumeApproval(
    id: string,
    consumedAt: string = new Date().toISOString()
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE approvals
         SET consumed_at = ?
         WHERE id = ? AND status = 'approved' AND consumed_at IS NULL`
      )
      .run(consumedAt, id);
    return Number(res.changes) === 1;
  }

  listPendingApprovals(taskId?: string, nowIso = new Date().toISOString()): ApprovalRecord[] {
    const rows = taskId
      ? this.db
          .prepare(
            "SELECT * FROM approvals WHERE status = 'pending' AND expires_at > ? AND task_id = ? ORDER BY created_at ASC"
          )
          .all(nowIso, taskId)
      : this.db
          .prepare(
            "SELECT * FROM approvals WHERE status = 'pending' AND expires_at > ? ORDER BY created_at ASC"
          )
          .all(nowIso);
    return rows as unknown as ApprovalRecord[];
  }

  recordAuditLog(input: RecordAuditLogInput): AuditLogRecord {
    const id = input.id ?? `aud_${randomUUID()}`;
    const createdAt = input.created_at ?? new Date().toISOString();
    const argsJson = JSON.stringify(redactArgs(input.tool_name, input.args));
    const successInt =
      input.success === undefined || input.success === null
        ? null
        : input.success
          ? 1
          : 0;

    this.db
      .prepare(
        `INSERT INTO audit_logs (
          id, correlation_id, task_id, tool_name, caller, decision, risk_tier,
          args_json, args_hash, approval_id, success, error_code, duration_ms, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.correlation_id,
        input.task_id ?? null,
        input.tool_name,
        input.caller,
        input.decision,
        input.risk_tier,
        argsJson,
        input.args_hash,
        input.approval_id ?? null,
        successInt,
        input.error_code ?? null,
        input.duration_ms ?? null,
        input.reason ?? null,
        createdAt
      );

    return {
      id,
      correlation_id: input.correlation_id,
      task_id: input.task_id ?? null,
      tool_name: input.tool_name,
      caller: input.caller,
      decision: input.decision,
      risk_tier: input.risk_tier,
      args_json: argsJson,
      args_hash: input.args_hash,
      approval_id: input.approval_id ?? null,
      success: input.success ?? null,
      error_code: input.error_code ?? null,
      duration_ms: input.duration_ms ?? null,
      reason: input.reason ?? null,
      created_at: createdAt
    };
  }

  listAuditLogs(filter: AuditLogFilter = {}): AuditLogRecord[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter.task_id !== undefined) {
      conditions.push("task_id = ?");
      params.push(filter.task_id);
    }
    if (filter.tool_name !== undefined) {
      conditions.push("tool_name = ?");
      params.push(filter.tool_name);
    }
    if (filter.decision !== undefined) {
      conditions.push("decision = ?");
      params.push(filter.decision);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = filter.limit ?? 200;
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM audit_logs ${where} ORDER BY created_at ASC LIMIT ?`)
      .all(...params);

    return rows.map((row) => {
      const raw = row as unknown as Omit<AuditLogRecord, "success"> & {
        success: number | null;
      };
      return {
        ...raw,
        success: raw.success === null ? null : Boolean(raw.success)
      };
    });
  }

  setSetting<T>(key: AllowedSettingKey, value: T): void {
    if (SECRET_KEY_PATTERN.test(key) || !ALLOWED_SETTING_KEY_SET.has(key)) {
      throw new Error(
        `Refusing to store disallowed or secret setting key '${key}' in SQLite`
      );
    }
    const updatedAt = new Date().toISOString();
    const valueJson = JSON.stringify(value);
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, valueJson, updatedAt);
  }

  getSetting<T = unknown>(key: AllowedSettingKey): T | null {
    if (!ALLOWED_SETTING_KEY_SET.has(key)) {
      return null;
    }
    const row = this.db
      .prepare("SELECT value_json FROM settings WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : null;
  }

  deleteSetting(key: AllowedSettingKey): void {
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  }

  getAllSettings(): Partial<Record<AllowedSettingKey, unknown>> {
    const rows = this.db
      .prepare("SELECT key, value_json FROM settings")
      .all() as Array<{ key: string; value_json: string }>;
    const result: Partial<Record<AllowedSettingKey, unknown>> = {};
    for (const row of rows) {
      if (ALLOWED_SETTING_KEY_SET.has(row.key)) {
        result[row.key as AllowedSettingKey] = JSON.parse(row.value_json);
      }
    }
    return result;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        prompt TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        approval_mode TEXT NOT NULL,
        max_steps INTEGER NOT NULL,
        step_count INTEGER NOT NULL DEFAULT 0,
        result_json TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS tool_calls (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        correlation_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        caller TEXT NOT NULL,
        success INTEGER NOT NULL,
        result_json TEXT,
        error_code TEXT,
        error_message TEXT,
        duration_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tool_calls_task_id ON tool_calls (task_id);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_correlation_id ON tool_calls (correlation_id);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        task_id TEXT,
        tool_name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT,
        consumed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals (status);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        correlation_id TEXT NOT NULL,
        task_id TEXT,
        tool_name TEXT NOT NULL,
        caller TEXT NOT NULL,
        decision TEXT NOT NULL,
        risk_tier TEXT NOT NULL,
        args_json TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        approval_id TEXT,
        success INTEGER,
        error_code TEXT,
        duration_ms INTEGER,
        reason TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_logs_task_id ON audit_logs (task_id);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_tool_name ON audit_logs (tool_name);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_decision ON audit_logs (decision);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }
}
