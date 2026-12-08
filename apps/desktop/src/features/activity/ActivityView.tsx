import { useCallback, useEffect, useState } from "react";
import { IconDownload, IconEye, IconRefresh, IconSquare } from "../../components/Icons.js";
import { StateBox } from "../../components/StateBox.js";
import {
  AgentApiClient,
  ApiError,
  type AuditLogRecord,
  type TaskRecord
} from "../../lib/api-client.js";

interface ActivityViewProps {
  client: AgentApiClient;
  onOpenTask: (taskId: string) => void;
  onAuthRequired: () => void;
}

export function ActivityView({
  client,
  onOpenTask,
  onAuthRequired
}: ActivityViewProps) {
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [tasksState, setTasksState] = useState<"loading" | "ready" | "error">("loading");
  const [tasksError, setTasksError] = useState("");

  const [logs, setLogs] = useState<AuditLogRecord[]>([]);
  const [logsState, setLogsState] = useState<"loading" | "ready" | "error">("loading");
  const [logsError, setLogsError] = useState("");

  const [toolFilter, setToolFilter] = useState("");
  const [decisionFilter, setDecisionFilter] = useState("");

  const handleApiError = useCallback((err: unknown): string => {
    if (err instanceof ApiError && err.status === 401) {
      onAuthRequired();
    }
    return err instanceof Error ? err.message : String(err);
  }, [onAuthRequired]);

  const loadTasks = useCallback(async () => {
    setTasksState("loading");
    setTasksError("");
    try {
      const res = await client.listTasks(100);
      setTasks(Array.isArray(res.tasks) ? res.tasks : []);
      setTasksState("ready");
    } catch (err) {
      setTasksError(handleApiError(err));
      setTasksState("error");
    }
  }, [client, handleApiError]);

  const loadAudit = useCallback(async () => {
    setLogsState("loading");
    setLogsError("");
    try {
      const res = await client.listAuditLogs({
        tool_name: toolFilter.trim() || undefined,
        decision: decisionFilter || undefined,
        limit: 100
      });
      setLogs(Array.isArray(res.logs) ? res.logs : []);
      setLogsState("ready");
    } catch (err) {
      setLogsError(handleApiError(err));
      setLogsState("error");
    }
  }, [client, decisionFilter, handleApiError, toolFilter]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  function triggerDownload(filename: string, content: string, mimeType: string) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function handleExportJson() {
    triggerDownload(
      `vanta-audit-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`,
      JSON.stringify(logs, null, 2),
      "application/json"
    );
  }

  function handleExportCsv() {
    const header = [
      "created_at",
      "tool_name",
      "caller",
      "decision",
      "risk_tier",
      "success",
      "error_code",
      "duration_ms",
      "task_id"
    ];
    const escapeCsv = (val: unknown) => {
      const s = val === null || val === undefined ? "" : String(val);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, "\"\"")}"` : s;
    };
    const rows = logs.map((l) =>
      [
        l.created_at,
        l.tool_name,
        l.caller,
        l.decision,
        l.risk_tier,
        l.success,
        l.error_code,
        l.duration_ms,
        l.task_id
      ]
        .map(escapeCsv)
        .join(",")
    );
    triggerDownload(
      `vanta-audit-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.csv`,
      [header.join(","), ...rows].join("\n"),
      "text/csv"
    );
  }

  async function handleCancelTask(taskId: string) {
    try {
      const cancelled = await client.cancelTask(taskId, "Cancelled from Activity");
      setTasks((prev) =>
        prev.map((item) => (item.id === cancelled.id ? cancelled : item))
      );
    } catch (err) {
      setTasksError(handleApiError(err));
      setTasksState("error");
    }
  }

  return (
    <section aria-labelledby="activity-heading" className="stack-md">
      <h1 id="activity-heading" className="page-title">
        Activity and Audit
      </h1>

      <div className="panel stack-sm">
        <div className="panel-header" style={{ marginBottom: 0 }}>
          <h2 className="panel-title">Task History</h2>
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => void loadTasks()}
          >
            Refresh Tasks
          </button>
        </div>

        {tasksState === "loading" ? (
          <StateBox
            variant="loading"
            title="Loading task history"
            detail="Reading recorded tasks from SQLite."
          />
        ) : null}

        {tasksState === "error" ? (
          <StateBox
            variant="error"
            title="Failed to load task history"
            detail={tasksError}
            action={
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void loadTasks()}
              >
                Retry
              </button>
            }
          />
        ) : null}

        {tasksState === "ready" && tasks.length === 0 ? (
          <StateBox
            variant="empty"
            title="No tasks recorded"
            detail="No tasks have been created yet. Switch to Workbench and run a task to populate history."
          />
        ) : null}

        {tasksState === "ready" && tasks.length > 0 ? (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Prompt</th>
                  <th>Steps</th>
                  <th>Approval Mode</th>
                  <th>Created</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {tasks.map((task) => {
                  const active =
                    task.status === "queued" ||
                    task.status === "running" ||
                    task.status === "waiting_approval";
                  return (
                    <tr key={task.id}>
                      <td className="col-nowrap">
                        <span
                          className={`badge ${
                            task.status === "completed"
                              ? "badge-ok"
                              : task.status === "failed" ||
                                  task.status === "cancelled"
                                ? "badge-err"
                                : task.status === "waiting_approval"
                                  ? "badge-warn"
                                  : ""
                          }`}
                        >
                          {task.status}
                        </span>
                      </td>
                      <td className="col-wrap">
                        <div>{task.prompt}</div>
                        {task.error_message ? (
                          <div className="muted-note">
                            {task.error_code ? `${task.error_code}: ` : ""}
                            {task.error_message}
                          </div>
                        ) : null}
                      </td>
                      <td className="mono col-nowrap">
                        {task.step_count}/{task.max_steps}
                      </td>
                      <td className="mono col-nowrap">{task.approval_mode}</td>
                      <td className="mono col-nowrap">{task.created_at}</td>
                      <td className="col-nowrap">
                        <div className="row-wrap" style={{ flexWrap: "nowrap" }}>
                          <button
                            type="button"
                            className="btn btn-quiet"
                            onClick={() => onOpenTask(task.id)}
                          >
                            <IconEye />
                            <span>Inspect</span>
                          </button>
                          {active ? (
                            <button
                              type="button"
                              className="btn btn-danger"
                              onClick={() => void handleCancelTask(task.id)}
                            >
                              <IconSquare />
                              <span>Stop</span>
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>

      <div className="panel stack-sm">
        <div className="panel-header" style={{ marginBottom: 0 }}>
          <h2 className="panel-title">Audit Log</h2>
          <div className="row-wrap">
            <div className="field">
              <label className="field-label" htmlFor="audit-tool-filter">
                Filter tool
              </label>
              <input
                id="audit-tool-filter"
                className="input mono"
                value={toolFilter}
                onChange={(e) => setToolFilter(e.target.value)}
                placeholder="e.g. computer.click"
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="audit-decision-filter">
                Decision
              </label>
              <select
                id="audit-decision-filter"
                className="select"
                value={decisionFilter}
                onChange={(e) => setDecisionFilter(e.target.value)}
              >
                <option value="">All decisions</option>
                <option value="allow">allow</option>
                <option value="require_approval">require_approval</option>
                <option value="deny">deny</option>
              </select>
            </div>

            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => void loadAudit()}
            >
              <IconRefresh />
              <span>Refresh Audit</span>
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={logs.length === 0}
              onClick={handleExportJson}
            >
              <IconDownload />
              <span>Export JSON</span>
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={logs.length === 0}
              onClick={handleExportCsv}
            >
              <IconDownload />
              <span>Export CSV</span>
            </button>
          </div>
        </div>

        {logsState === "loading" ? (
          <StateBox
            variant="loading"
            title="Loading audit log"
            detail="Reading policy decisions and tool executions from SQLite."
          />
        ) : null}

        {logsState === "error" ? (
          <StateBox
            variant="error"
            title="Failed to load audit log"
            detail={logsError}
            action={
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void loadAudit()}
              >
                Retry
              </button>
            }
          />
        ) : null}

        {logsState === "ready" && logs.length === 0 ? (
          <StateBox
            variant="empty"
            title="No audit entries match"
            detail="No tool audit entries match the current filter. Clear filters or execute a desktop action."
          />
        ) : null}

        {logsState === "ready" && logs.length > 0 ? (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Tool</th>
                  <th>Decision</th>
                  <th>Risk</th>
                  <th>Caller</th>
                  <th>Outcome</th>
                  <th>Args Hash</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((entry) => (
                  <tr key={entry.id}>
                    <td className="mono">{entry.created_at}</td>
                    <td className="mono">{entry.tool_name}</td>
                    <td>
                      <span
                        className={`badge ${
                          entry.decision === "allow"
                            ? "badge-ok"
                            : entry.decision === "deny"
                              ? "badge-err"
                              : "badge-warn"
                        }`}
                      >
                        {entry.decision}
                      </span>
                    </td>
                    <td className="mono">{entry.risk_tier}</td>
                    <td className="mono">{entry.caller}</td>
                    <td className="mono">
                      {entry.success === null
                        ? "gated"
                        : entry.success
                          ? `ok (${entry.duration_ms ?? 0}ms)`
                          : entry.error_code ?? "failed"}
                    </td>
                    <td className="mono">{entry.args_hash}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </section>
  );
}
