import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  AccessibilityNode,
  ApprovalMode,
  DisplayInfo,
  EventEnvelope,
  OCRResult
} from "@danzz/contracts";
import { DialogModal } from "../../components/DialogModal.js";
import {
  IconCamera,
  IconCheck,
  IconCpu,
  IconEye,
  IconPlay,
  IconRadio,
  IconRefresh,
  IconSquare,
  IconX
} from "../../components/Icons.js";
import { StateBox } from "../../components/StateBox.js";
import {
  AgentApiClient,
  ApiError,
  base64ToBlobUrl,
  type ApprovalRecord,
  type TaskRecord
} from "../../lib/api-client.js";

interface WorkbenchViewProps {
  client: AgentApiClient;
  events: EventEnvelope[];
  selectedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  onAuthRequired: () => void;
  defaultApprovalMode: ApprovalMode | "always_ask";
  activeModelLabel?: string;
  onOpenLlmTab?: () => void;
}

interface ScreenState {
  screenshotId: string;
  objectUrl: string;
  width: number;
  height: number;
  displayId?: string;
  capturedAt: string;
}

function isActiveStatus(status: TaskRecord["status"]): boolean {
  return status === "queued" || status === "running" || status === "waiting_approval";
}

function formatJsonPretty(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function parseArgsObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to omitting args if malformed JSON.
  }
  return undefined;
}

function hasRedactedValue(value: unknown): boolean {
  if (value === "[REDACTED]") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasRedactedValue(item));
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((entry) => hasRedactedValue(entry));
  }
  return false;
}

function formatAccessibilityNodes(nodes: AccessibilityNode[], depth = 0): string {
  const lines: string[] = [];
  for (const node of nodes) {
    const indent = "  ".repeat(depth);
    const label = node.name ? ` "${node.name}"` : "";
    const actions = node.actions.length > 0 ? ` [${node.actions.join(", ")}]` : "";
    lines.push(`${indent}- ${node.role}${label}${actions} (id=${node.id})`);
    if (node.children && node.children.length > 0) {
      lines.push(formatAccessibilityNodes(node.children, depth + 1));
    }
  }
  return lines.join("\n");
}

export function WorkbenchView({
  client,
  events,
  selectedTaskId,
  onSelectTask,
  onAuthRequired,
  defaultApprovalMode,
  activeModelLabel,
  onOpenLlmTab
}: WorkbenchViewProps) {
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<string>("");

  const [prompt, setPrompt] = useState("");
  const [maxSteps, setMaxSteps] = useState(15);
  const [approvalMode, setApprovalMode] = useState<ApprovalMode | "always_ask">(
    defaultApprovalMode
  );
  const [submitError, setSubmitError] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [approvalError, setApprovalError] = useState<string>("");
  const [inspectedApproval, setInspectedApproval] = useState<ApprovalRecord | null>(null);

  const [screen, setScreen] = useState<ScreenState | null>(null);
  const [screenLoading, setScreenLoading] = useState(false);
  const [screenError, setScreenError] = useState<string>("");
  const [screenExpired, setScreenExpired] = useState(false);
  const [displays, setDisplays] = useState<DisplayInfo[]>([]);
  const [selectedDisplayId, setSelectedDisplayId] = useState<string>("");
  const [liveFps, setLiveFps] = useState<number>(3);
  const [livePreview, setLivePreview] = useState(false);
  const [liveStreamError, setLiveStreamError] = useState<string>("");
  const lastObjectUrlRef = useRef<string | null>(null);
  const lastFetchedScreenshotIdRef = useRef<string | null>(null);
  // Seeded with the latest event at mount so tab switches do not replay historical events or re-fetch expired screenshots.
  const lastProcessedEventRef = useRef<EventEnvelope | null>(
    events.length > 0 ? events[events.length - 1]! : null
  );

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<"a11y" | "ocr">("a11y");
  const [a11yNodes, setA11yNodes] = useState<AccessibilityNode[] | null>(null);
  const [a11yLoading, setA11yLoading] = useState(false);
  const [a11yError, setA11yError] = useState<string>("");
  const [ocrResults, setOcrResults] = useState<OCRResult[] | null>(null);
  const [ocrLoading, setOcrLoading] = useState(false);
  const [ocrError, setOcrError] = useState<string>("");

  useEffect(() => {
    setApprovalMode(defaultApprovalMode);
  }, [defaultApprovalMode]);

  useEffect(() => {
    return () => {
      if (lastObjectUrlRef.current) {
        URL.revokeObjectURL(lastObjectUrlRef.current);
      }
    };
  }, []);

  const onAuthRequiredRef = useRef(onAuthRequired);
  onAuthRequiredRef.current = onAuthRequired;

  const handleApiError = useCallback((err: unknown): string => {
    if (err instanceof ApiError && err.status === 401) {
      onAuthRequiredRef.current();
    }
    return err instanceof Error ? err.message : String(err);
  }, []);

  const loadWorkbenchData = useCallback(async () => {
    setLoadState("loading");
    setLoadError("");
    try {
      const [tasksRes, approvalsRes, displaysRes] = await Promise.all([
        client.listTasks(25),
        client.listApprovals(),
        client.getDisplays().catch(() => ({ displays: [] }))
      ]);
      setTasks(Array.isArray(tasksRes.tasks) ? tasksRes.tasks : []);
      setApprovals(Array.isArray(approvalsRes.approvals) ? approvalsRes.approvals : []);
      setDisplays(Array.isArray(displaysRes.displays) ? displaysRes.displays : []);
      setLoadState("ready");
    } catch (err) {
      setLoadError(handleApiError(err));
      setLoadState("error");
    }
  }, [client, handleApiError]);

  useEffect(() => {
    void loadWorkbenchData();
  }, [loadWorkbenchData]);

  // Apply newly appended WebSocket events in order without dropping batched events.
  useEffect(() => {
    const lastSeen = lastProcessedEventRef.current;
    const lastIdx = lastSeen ? events.lastIndexOf(lastSeen) : -1;
    const newEvents = lastIdx >= 0 ? events.slice(lastIdx + 1) : events;
    if (newEvents.length === 0) return;

    lastProcessedEventRef.current = newEvents[newEvents.length - 1]!;

    let latestBatchScreenshotId: string | null = null;

    for (const ev of newEvents) {
      const data = ev.data;
      const taskId = typeof data.task_id === "string" ? data.task_id : null;

      if (ev.event === "approval.required" && typeof data.approval_id === "string") {
        const approvalId = data.approval_id;
        setApprovals((prev) => {
          if (prev.some((a) => a.id === approvalId)) return prev;
          const created: ApprovalRecord = {
            id: approvalId,
            request_id: approvalId,
            task_id: taskId,
            tool_name: String(data.tool ?? data.tool_name ?? "unknown"),
            args_json: JSON.stringify(data.arguments ?? {}),
            args_hash: String(data.args_hash ?? ""),
            reason: String(data.reason ?? "Operator approval required"),
            status: "pending",
            created_at: ev.timestamp,
            expires_at: String(data.expires_at ?? ""),
            resolved_at: null,
            consumed_at: null
          };
          return [created, ...prev];
        });
      }

      if (ev.event === "approval.resolved" && typeof data.approval_id === "string") {
        const approvalId = data.approval_id;
        setApprovals((prev) => prev.filter((item) => item.id !== approvalId));
      }

      if (
        taskId &&
        (ev.event === "task.started" ||
          ev.event === "agent.thinking" ||
          ev.event === "approval.required" ||
          ev.event === "task.completed" ||
          ev.event === "task.failed" ||
          ev.event === "task.cancelled")
      ) {
        setTasks((prev) =>
          prev.map((task) => {
            if (task.id !== taskId) return task;
            if (ev.event === "task.started") {
              return { ...task, status: "running" };
            }
            if (ev.event === "agent.thinking" && typeof data.step === "number") {
              return { ...task, step_count: data.step };
            }
            if (
              ev.event === "approval.required" &&
              (task.status === "queued" || task.status === "running")
            ) {
              return { ...task, status: "waiting_approval" };
            }
            if (ev.event === "task.completed") {
              return {
                ...task,
                status: "completed",
                completed_at: String(data.completed_at ?? ev.timestamp),
                result_json:
                  data.result !== undefined ? JSON.stringify(data.result) : task.result_json
              };
            }
            if (ev.event === "task.failed") {
              return {
                ...task,
                status: "failed",
                error_code: typeof data.error_code === "string" ? data.error_code : task.error_code,
                error_message:
                  typeof data.error_message === "string" ? data.error_message : task.error_message,
                completed_at: String(data.completed_at ?? ev.timestamp)
              };
            }
            if (ev.event === "task.cancelled") {
              return {
                ...task,
                status: "cancelled",
                error_code: "CANCELLED",
                error_message:
                  typeof data.reason === "string" ? data.reason : "Cancelled",
                completed_at: String(data.completed_at ?? ev.timestamp)
              };
            }
            return task;
          })
        );
      }

      if (ev.event === "desktop.screenshot" && typeof data.screenshot_id === "string") {
        latestBatchScreenshotId = data.screenshot_id;
      }
    }

    if (
      latestBatchScreenshotId &&
      lastFetchedScreenshotIdRef.current !== latestBatchScreenshotId
    ) {
      const shotId = latestBatchScreenshotId;
      lastFetchedScreenshotIdRef.current = shotId;
      void client
        .getScreenshot(shotId)
        .then((detail) => {
          if (lastFetchedScreenshotIdRef.current !== shotId) return;
          const objectUrl = base64ToBlobUrl(detail.image_data, detail.mime_type);
          if (lastObjectUrlRef.current) {
            URL.revokeObjectURL(lastObjectUrlRef.current);
          }
          lastObjectUrlRef.current = objectUrl;
          setScreen({
            screenshotId: detail.screenshot_id,
            objectUrl,
            width: detail.width,
            height: detail.height,
            displayId: detail.display_id,
            capturedAt: detail.created_at
          });
          setScreenExpired(false);
          setScreenError("");
        })
        .catch((err) => {
          if (lastFetchedScreenshotIdRef.current !== shotId) return;
          if (err instanceof ApiError && (err.status === 404 || err.code === "NOT_FOUND")) {
            setScreenError("");
            setScreenExpired(true);
            return;
          }
          setScreenExpired(false);
          setScreenError(handleApiError(err));
        });
    }
  }, [client, events, handleApiError]);

  const activeTask = useMemo(() => {
    if (selectedTaskId) {
      const found = tasks.find((t) => t.id === selectedTaskId);
      if (found) return found;
    }
    return tasks.find((t) => isActiveStatus(t.status)) ?? tasks[0] ?? null;
  }, [selectedTaskId, tasks]);

  const runningTask = useMemo(
    () => tasks.find((t) => isActiveStatus(t.status)) ?? null,
    [tasks]
  );

  const taskEvents = useMemo(() => {
    if (!activeTask) return events;
    return events.filter((ev) => ev.data.task_id === activeTask.id);
  }, [activeTask, events]);

  async function handleRunTask(event: FormEvent) {
    event.preventDefault();
    setSubmitError("");
    const trimmed = prompt.trim();
    if (!trimmed) {
      setSubmitError("Enter a task prompt before running.");
      return;
    }

    setSubmitting(true);
    try {
      const created = await client.createTask({
        prompt: trimmed,
        max_steps: maxSteps,
        approval_mode: approvalMode
      });
      setTasks((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
      onSelectTask(created.id);
      setPrompt("");
    } catch (err) {
      setSubmitError(handleApiError(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleStopTask() {
    if (!runningTask) return;
    setCancelling(true);
    setSubmitError("");
    try {
      const cancelled = await client.cancelTask(runningTask.id, "Stopped by operator");
      setTasks((prev) =>
        prev.map((task) => (task.id === cancelled.id ? cancelled : task))
      );
      setApprovals((prev) => prev.filter((appr) => appr.task_id !== cancelled.id));
    } catch (err) {
      setSubmitError(handleApiError(err));
    } finally {
      setCancelling(false);
    }
  }

  useEffect(() => {
    if (approvals.length === 0) return;
    const prune = () => {
      const now = Date.now();
      setApprovals((prev) =>
        prev.filter((item) => {
          const exp = Date.parse(item.expires_at);
          return Number.isNaN(exp) || exp > now;
        })
      );
    };
    const timer = window.setInterval(prune, 5000);
    return () => window.clearInterval(timer);
  }, [approvals.length]);

  async function handleResolveApproval(approval: ApprovalRecord, approved: boolean) {
    setResolvingId(approval.id);
    setApprovalError("");
    try {
      const parsedArgs = approved ? parseArgsObject(approval.args_json) : undefined;
      // Omit args when redacted so the server validates against its stored unredacted args_hash.
      const boundArgs =
        parsedArgs !== undefined && !hasRedactedValue(parsedArgs)
          ? parsedArgs
          : undefined;
      await client.resolveApproval(approval.id, approved, boundArgs);
      setApprovals((prev) => prev.filter((item) => item.id !== approval.id));
      if (inspectedApproval?.id === approval.id) {
        setInspectedApproval(null);
      }
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.status === 409 || err.status === 404 || err.code === "APPROVAL_DENIED")
      ) {
        // Remove expired or already-resolved approvals from the pending list immediately.
        setApprovals((prev) => prev.filter((item) => item.id !== approval.id));
        if (inspectedApproval?.id === approval.id) {
          setInspectedApproval(null);
        }
      }
      setApprovalError(handleApiError(err));
    } finally {
      setResolvingId(null);
    }
  }

  const handleCaptureScreen = useCallback(async () => {
    setScreenLoading(true);
    setScreenExpired(false);
    setScreenError("");
    setLiveStreamError("");
    try {
      const opts = selectedDisplayId ? { display_id: selectedDisplayId } : {};
      const capture = await client.captureScreenshot(opts);
      lastFetchedScreenshotIdRef.current = capture.screenshot_id;
      const objectUrl = base64ToBlobUrl(capture.image_data, capture.mime_type);
      if (lastObjectUrlRef.current) {
        URL.revokeObjectURL(lastObjectUrlRef.current);
      }
      lastObjectUrlRef.current = objectUrl;
      setScreen({
        screenshotId: capture.screenshot_id,
        objectUrl,
        width: capture.width,
        height: capture.height,
        displayId: capture.display_id,
        capturedAt: new Date().toISOString()
      });
    } catch (err) {
      setScreenError(handleApiError(err));
    } finally {
      setScreenLoading(false);
    }
  }, [client, handleApiError, selectedDisplayId]);

  const liveStreamUrl = useMemo(
    () =>
      livePreview
        ? client.getStreamUrl({
            displayId: selectedDisplayId || undefined,
            fps: liveFps,
            maxWidth: 1280,
            quality: 70
          })
        : null,
    [client, livePreview, selectedDisplayId, liveFps]
  );

  async function loadAccessibilityTree() {
    setA11yLoading(true);
    setA11yError("");
    try {
      const result = await client.getAccessibilityTree(4);
      if (!result.success) {
        setA11yError(result.error?.message ?? "Failed to read accessibility tree");
        return;
      }
      setA11yNodes(result.data ?? []);
    } catch (err) {
      setA11yError(handleApiError(err));
    } finally {
      setA11yLoading(false);
    }
  }

  async function runOcrOnScreen() {
    if (!screen) {
      setOcrError("Capture a screenshot first before running OCR.");
      return;
    }
    setOcrLoading(true);
    setOcrError("");
    try {
      const result = await client.runOcr(screen.screenshotId);
      if (!result.success) {
        setOcrError(result.error?.message ?? "OCR failed");
        return;
      }
      setOcrResults(result.data?.results ?? []);
    } catch (err) {
      setOcrError(handleApiError(err));
    } finally {
      setOcrLoading(false);
    }
  }

  const autoCapturedTaskRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      runningTask &&
      !livePreview &&
      !screen &&
      !screenLoading &&
      autoCapturedTaskRef.current !== runningTask.id
    ) {
      autoCapturedTaskRef.current = runningTask.id;
      void handleCaptureScreen();
    }
  }, [runningTask, livePreview, screen, screenLoading]);

  const lastPointerAction = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const evt = events[i];
      if (!evt || (evt.event !== "agent.tool_call" && evt.event !== "agent.tool_result")) continue;
      const tool = String(evt.data.tool ?? evt.data.tool_name ?? "");
      if (
        tool !== "computer.click" &&
        tool !== "computer.move_mouse" &&
        tool !== "computer.drag"
      ) {
        continue;
      }
      const rawArgs =
        evt.data.arguments && typeof evt.data.arguments === "object"
          ? (evt.data.arguments as Record<string, unknown>)
          : (evt.data as Record<string, unknown>);
      const x =
        typeof rawArgs.x === "number"
          ? rawArgs.x
          : typeof rawArgs.end_x === "number"
            ? rawArgs.end_x
            : null;
      const y =
        typeof rawArgs.y === "number"
          ? rawArgs.y
          : typeof rawArgs.end_y === "number"
            ? rawArgs.end_y
            : null;
      if (x !== null && y !== null) {
        return { tool, x, y, displayId: typeof rawArgs.display_id === "string" ? rawArgs.display_id : undefined };
      }
    }
    return null;
  }, [events]);

  const activeDisplay = useMemo(() => {
    if (selectedDisplayId) {
      return displays.find((d) => d.id === selectedDisplayId) ?? null;
    }
    return displays.find((d) => d.primary) ?? displays[0] ?? null;
  }, [displays, selectedDisplayId]);

  const pointerOverlayPercent = useMemo(() => {
    if (!lastPointerAction) return null;
    const refW = screen?.width ?? activeDisplay?.bounds.width ?? 0;
    const refH = screen?.height ?? activeDisplay?.bounds.height ?? 0;
    if (refW <= 0 || refH <= 0) return null;
    const originX = activeDisplay?.bounds.x ?? 0;
    const originY = activeDisplay?.bounds.y ?? 0;
    let localX = lastPointerAction.x;
    let localY = lastPointerAction.y;
    if (
      localX >= originX &&
      localX < originX + refW &&
      localY >= originY &&
      localY < originY + refH
    ) {
      localX -= originX;
      localY -= originY;
    }
    if (localX < 0 || localY < 0 || localX > refW || localY > refH) return null;
    return {
      leftPct: (localX / refW) * 100,
      topPct: (localY / refH) * 100,
      label: `${lastPointerAction.tool.replace("computer.", "")} (${lastPointerAction.x}, ${lastPointerAction.y})`
    };
  }, [lastPointerAction, screen, activeDisplay]);

  function openInspector() {
    setInspectorOpen(true);
    if (inspectorTab === "a11y" && a11yNodes === null && !a11yLoading) {
      void loadAccessibilityTree();
    }
  }

  return (
    <section aria-labelledby="workbench-heading" className="stack-md">
      <div className="row-wrap" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <h1 id="workbench-heading" className="page-title">
          Operator Workbench
        </h1>
        {onOpenLlmTab ? (
          <button
            type="button"
            className="btn btn-quiet mono"
            onClick={onOpenLlmTab}
            title="Configure LLM provider and model"
          >
            <IconCpu />
            <span>LLM: {activeModelLabel || "Not set"}</span>
          </button>
        ) : null}
      </div>

      <div className="workbench-grid">
        <div className="stack-md">
          <div className="panel">
            <div className="panel-header">
              <h2 className="panel-title">Task Execution</h2>
              <button
                type="button"
                className="btn btn-danger"
                disabled={!runningTask || cancelling}
                onClick={() => void handleStopTask()}
              >
                <IconSquare />
                <span>{cancelling ? "Stopping..." : "Stop Task"}</span>
              </button>
            </div>

            <form className="stack-sm" onSubmit={(e) => void handleRunTask(e)}>
              <div className="field">
                <label className="field-label" htmlFor="task-prompt">
                  Task prompt
                </label>
                <textarea
                  id="task-prompt"
                  className="textarea"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="Describe the desktop task to run..."
                />
              </div>

              <div className="form-controls-row">
                <div className="field">
                  <label className="field-label" htmlFor="max-steps">
                    Max steps
                  </label>
                  <input
                    id="max-steps"
                    className="input mono"
                    type="number"
                    min={1}
                    max={30}
                    value={maxSteps}
                    onChange={(e) => setMaxSteps(Number(e.target.value) || 1)}
                  />
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="approval-mode">
                    Approval mode
                  </label>
                  <select
                    id="approval-mode"
                    className="select"
                    value={approvalMode}
                    onChange={(e) =>
                      setApprovalMode(e.target.value as ApprovalMode | "always_ask")
                    }
                  >
                    <option value="risk_based">Risk-based</option>
                    <option value="always_ask">Always ask</option>
                    <option value="always">Always</option>
                    <option value="yolo">YOLO (Auto-approve all)</option>
                    <option value="never">Never</option>
                  </select>
                </div>

                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={submitting}
                >
                  <IconPlay />
                  <span>{submitting ? "Starting..." : "Run Task"}</span>
                </button>
              </div>
            </form>

            {submitError ? (
              <div style={{ marginTop: "var(--spacing-sm)" }}>
                <StateBox
                  variant="error"
                  title="Task action failed"
                  detail={submitError}
                />
              </div>
            ) : null}
          </div>

          {approvals.length > 0 ? (
            <div className="stack-sm" aria-label="Pending approvals">
              {approvalError ? (
                <StateBox
                  variant="error"
                  title="Approval resolution failed"
                  detail={approvalError}
                />
              ) : null}
              {approvals.map((approval) => {
                const parsedArgs = parseArgsObject(approval.args_json);
                const containsRedacted =
                  parsedArgs !== undefined && hasRedactedValue(parsedArgs);
                return (
                  <article key={approval.id} className="approval-card">
                    <div className="panel-header" style={{ marginBottom: 0 }}>
                      <h2 className="approval-title">
                        Approval Required: <span className="mono">{approval.tool_name}</span>
                      </h2>
                      <span className="badge badge-warn">pending</span>
                    </div>
                    <p style={{ margin: 0 }}>{approval.reason}</p>
                    <p className="muted-note mono">
                      Expires: {approval.expires_at} | Hash: {approval.args_hash}
                    </p>
                    {containsRedacted ? (
                      <p className="muted-note">
                        Sensitive arguments are redacted in this view; approval confirms the server-bound argument hash.
                      </p>
                    ) : null}
                    <pre className="code-trace">{formatJsonPretty(approval.args_json)}</pre>
                    <div className="row-wrap">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={resolvingId === approval.id}
                        onClick={() => void handleResolveApproval(approval, true)}
                      >
                        <IconCheck />
                        <span>Approve</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={resolvingId === approval.id}
                        onClick={() => void handleResolveApproval(approval, false)}
                      >
                        <IconX />
                        <span>Deny</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-quiet"
                        onClick={() => setInspectedApproval(approval)}
                      >
                        <IconEye />
                        <span>Inspect Arguments</span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : null}

          <div className="panel stack-sm">
            <div className="panel-header" style={{ marginBottom: 0 }}>
              <h2 className="panel-title">Execution Stream</h2>
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => void loadWorkbenchData()}
              >
                <IconRefresh />
                <span>Refresh</span>
              </button>
            </div>

            {loadState === "loading" ? (
              <StateBox
                variant="loading"
                title="Loading active tasks"
                detail="Fetching recent tasks and pending approvals from the agent server."
              />
            ) : null}

            {loadState === "error" ? (
              <StateBox
                variant="error"
                title="Failed to load tasks"
                detail={loadError}
                action={
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void loadWorkbenchData()}
                  >
                    Retry
                  </button>
                }
              />
            ) : null}

            {loadState === "ready" && !activeTask ? (
              <StateBox
                variant="empty"
                title="No tasks yet"
                detail="No tasks recorded yet. Enter a task prompt above to begin."
              />
            ) : null}

            {activeTask ? (
              <div className="stack-sm">
                <div className="stream-item">
                  <div className="stream-item-meta">
                    <span className="mono">{activeTask.id}</span>
                    <span>
                      Steps {activeTask.step_count}/{activeTask.max_steps} | Mode:{" "}
                      {activeTask.approval_mode}
                    </span>
                  </div>
                  <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                    <strong>{activeTask.prompt}</strong>
                    <span
                      className={`badge ${
                        activeTask.status === "completed"
                          ? "badge-ok"
                          : activeTask.status === "failed" ||
                              activeTask.status === "cancelled"
                            ? "badge-err"
                            : activeTask.status === "waiting_approval"
                              ? "badge-warn"
                              : ""
                      }`}
                    >
                      {activeTask.status}
                    </span>
                  </div>
                  {activeTask.error_message ? (
                    <p className="muted-note" style={{ color: "var(--status-err-ink)" }}>
                      {activeTask.error_code ? `${activeTask.error_code}: ` : ""}
                      {activeTask.error_message}
                    </p>
                  ) : null}
                  {activeTask.result_json ? (
                    <pre className="code-trace">
                      {formatJsonPretty(activeTask.result_json)}
                    </pre>
                  ) : null}
                </div>

                {taskEvents.length === 0 ? (
                  <p className="muted-note">
                    Waiting for live runner events on this task.
                  </p>
                ) : (
                  <ul className="stream-list">
                    {taskEvents.map((ev, index) => (
                      <li
                        key={`${ev.timestamp}-${ev.event}-${index}`}
                        className="stream-item"
                      >
                        <div className="stream-item-meta">
                          <span className="mono">{ev.event}</span>
                          <span className="mono">{ev.timestamp}</span>
                        </div>
                        <pre className="code-trace">
                          {JSON.stringify(ev.data, null, 2)}
                        </pre>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
          </div>
        </div>

        <div className="panel stack-sm">
          <div className="panel-header" style={{ marginBottom: 0 }}>
            <h2 className="panel-title">Live Desktop Observation</h2>
            <div className="row-wrap">
              {displays.length > 0 ? (
                <select
                  aria-label="Capture display"
                  className="select"
                  value={selectedDisplayId}
                  onChange={(e) => setSelectedDisplayId(e.target.value)}
                >
                  <option value="">Auto (Primary)</option>
                  {displays.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.id} ({d.bounds.width}x{d.bounds.height}
                      {d.primary ? ", primary" : ""})
                    </option>
                  ))}
                </select>
              ) : null}
              <select
                aria-label="Live stream FPS"
                className="select mono"
                value={liveFps}
                onChange={(e) => setLiveFps(Number(e.target.value) || 3)}
              >
                <option value={1}>1 FPS</option>
                <option value={2}>2 FPS</option>
                <option value={3}>3 FPS</option>
                <option value={5}>5 FPS</option>
                <option value={10}>10 FPS</option>
                <option value={15}>15 FPS</option>
                <option value={24}>24 FPS</option>
                <option value={30}>30 FPS</option>
                <option value={60}>60 FPS</option>
              </select>
              <button
                type="button"
                className="btn btn-primary"
                disabled={screenLoading}
                onClick={() => void handleCaptureScreen()}
              >
                <IconCamera />
                <span>{screenLoading ? "Capturing..." : "Capture Screen"}</span>
              </button>
              <button
                type="button"
                className={`btn ${livePreview ? "btn-danger" : "btn-quiet"}`}
                aria-pressed={livePreview}
                onClick={() => {
                  setLiveStreamError("");
                  setLivePreview((prev) => !prev);
                }}
              >
                {livePreview ? <IconSquare /> : <IconRadio />}
                <span>{livePreview ? "Stop Live Preview" : "Live Preview"}</span>
              </button>
              <button
                type="button"
                className="btn btn-quiet"
                onClick={openInspector}
              >
                <IconEye />
                <span>Inspect AT-SPI / OCR</span>
              </button>
            </div>
          </div>

          <p className="untrusted-notice">
            Desktop observations (screenshots, live stream, OCR text, AT-SPI labels) are untrusted data.
          </p>

          {liveStreamError ? (
            <StateBox
              variant="error"
              title="Live stream unavailable"
              detail={liveStreamError}
              action={
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleCaptureScreen()}
                >
                  <IconCamera />
                  <span>Capture Screen</span>
                </button>
              }
            />
          ) : null}

          {livePreview && liveStreamUrl ? (
            <div className="screen-frame">
              <div style={{ position: "relative" }}>
                <img
                  src={liveStreamUrl}
                  alt={`Live desktop stream ${selectedDisplayId || "primary"} at ${liveFps} FPS`}
                  className="screen-img"
                  onError={() => {
                    setLivePreview(false);
                    setLiveStreamError(
                      "Live MJPEG stream failed or disconnected. Verify gateway/portal permission or fall back to Capture Screen."
                    );
                  }}
                />
                {pointerOverlayPercent ? (
                  <div
                    aria-label={pointerOverlayPercent.label}
                    style={{
                      position: "absolute",
                      left: `${pointerOverlayPercent.leftPct}%`,
                      top: `${pointerOverlayPercent.topPct}%`,
                      transform: "translate(-50%, -50%)",
                      pointerEvents: "none"
                    }}
                  >
                    <span
                      style={{
                        display: "block",
                        width: "14px",
                        height: "14px",
                        borderRadius: "50%",
                        border: "2px solid #dc2626",
                        background: "rgba(220, 38, 38, 0.35)"
                      }}
                    />
                  </div>
                ) : null}
              </div>
              <div className="stream-item-meta mono">
                <span>
                  Live MJPEG ({selectedDisplayId || "primary"} | {liveFps} FPS | max 1280px)
                  {pointerOverlayPercent ? ` | last: ${pointerOverlayPercent.label}` : ""}
                </span>
                <span className="badge badge-ok">streaming</span>
              </div>
            </div>
          ) : null}

          {!livePreview && screenLoading && !screen ? (
            <StateBox
              variant="loading"
              title="Capturing screen"
              detail="Requesting a frame from the desktop runtime."
            />
          ) : null}

          {!livePreview && screenError ? (
            <StateBox
              variant="error"
              title="Screen capture error"
              detail={screenError}
              action={
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleCaptureScreen()}
                >
                  Retry Capture
                </button>
              }
            />
          ) : null}

          {!livePreview && screenExpired && !screenError ? (
            <StateBox
              variant="empty"
              title="Screenshot expired from ephemeral memory"
              detail="This frame is no longer retained in ephemeral memory. Select Capture Screen to capture a fresh frame."
              action={
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleCaptureScreen()}
                >
                  Capture Screen
                </button>
              }
            />
          ) : null}

          {!livePreview && !liveStreamError && !screenLoading && !screenError && !screenExpired && !screen ? (
            <StateBox
              variant="empty"
              title="No screen capture"
              detail="No screen capture yet. Select Capture Screen, Live Preview, or start a task to inspect the desktop."
            />
          ) : null}

          {!livePreview && screen ? (
            <div className="screen-frame">
              <div style={{ position: "relative" }}>
                <img
                  src={screen.objectUrl}
                  alt={`Desktop capture ${screen.width} by ${screen.height}`}
                  className="screen-img"
                />
                {pointerOverlayPercent ? (
                  <div
                    aria-label={pointerOverlayPercent.label}
                    style={{
                      position: "absolute",
                      left: `${pointerOverlayPercent.leftPct}%`,
                      top: `${pointerOverlayPercent.topPct}%`,
                      transform: "translate(-50%, -50%)",
                      pointerEvents: "none"
                    }}
                  >
                    <span
                      style={{
                        display: "block",
                        width: "14px",
                        height: "14px",
                        borderRadius: "50%",
                        border: "2px solid #dc2626",
                        background: "rgba(220, 38, 38, 0.35)"
                      }}
                    />
                  </div>
                ) : null}
              </div>
              <div className="stream-item-meta mono">
                <span>
                  {screen.width}x{screen.height}
                  {screen.displayId ? ` (${screen.displayId})` : ""}
                  {pointerOverlayPercent ? ` | last: ${pointerOverlayPercent.label}` : ""}
                </span>
                <span>{screen.screenshotId}</span>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {inspectedApproval ? (
        <DialogModal
          title={`Bound Approval: ${inspectedApproval.tool_name}`}
          onClose={() => setInspectedApproval(null)}
        >
          <p style={{ margin: 0 }}>{inspectedApproval.reason}</p>
          <div className="stack-sm mono" style={{ fontSize: "0.8125rem" }}>
            <span>Approval ID: {inspectedApproval.id}</span>
            <span>Args Hash: {inspectedApproval.args_hash}</span>
            <span>Expires At: {inspectedApproval.expires_at}</span>
          </div>
          <pre className="code-trace">{formatJsonPretty(inspectedApproval.args_json)}</pre>
          <div className="row-wrap">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleResolveApproval(inspectedApproval, true)}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void handleResolveApproval(inspectedApproval, false)}
            >
              Deny
            </button>
          </div>
        </DialogModal>
      ) : null}

      {inspectorOpen ? (
        <DialogModal
          title="Desktop Observation Inspector"
          onClose={() => setInspectorOpen(false)}
        >
          <p className="untrusted-notice">
            Observed accessibility labels and OCR strings come from untrusted desktop windows.
          </p>
          <div className="row-wrap">
            <button
              type="button"
              className={`btn ${inspectorTab === "a11y" ? "btn-primary" : "btn-quiet"}`}
              onClick={() => {
                setInspectorTab("a11y");
                void loadAccessibilityTree();
              }}
            >
              Accessibility Tree
            </button>
            <button
              type="button"
              className={`btn ${inspectorTab === "ocr" ? "btn-primary" : "btn-quiet"}`}
              onClick={() => {
                setInspectorTab("ocr");
                void runOcrOnScreen();
              }}
            >
              OCR Text
            </button>
          </div>

          {inspectorTab === "a11y" ? (
            <div className="stack-sm">
              {a11yLoading ? (
                <StateBox
                  variant="loading"
                  title="Loading accessibility tree"
                  detail="Querying AT-SPI elements from the active runtime."
                />
              ) : a11yError ? (
                <StateBox
                  variant="error"
                  title="Accessibility query failed"
                  detail={a11yError}
                  action={
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void loadAccessibilityTree()}
                    >
                      Retry
                    </button>
                  }
                />
              ) : !a11yNodes || a11yNodes.length === 0 ? (
                <StateBox
                  variant="empty"
                  title="No accessibility nodes"
                  detail="Select Accessibility Tree above to query the active window."
                />
              ) : (
                <pre className="code-trace">{formatAccessibilityNodes(a11yNodes)}</pre>
              )}
            </div>
          ) : (
            <div className="stack-sm">
              {ocrLoading ? (
                <StateBox
                  variant="loading"
                  title="Running OCR"
                  detail="Extracting text blocks from the current screenshot."
                />
              ) : ocrError ? (
                <StateBox
                  variant="error"
                  title="OCR failed"
                  detail={ocrError}
                  action={
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void runOcrOnScreen()}
                    >
                      Retry OCR
                    </button>
                  }
                />
              ) : !ocrResults || ocrResults.length === 0 ? (
                <StateBox
                  variant="empty"
                  title="No OCR results"
                  detail="Capture a screen frame first, then select OCR Text to inspect recognized strings."
                />
              ) : (
                <pre className="code-trace">
                  {ocrResults
                    .map(
                      (r) =>
                        `[${r.confidence.toFixed(2)} @ ${r.bounds.x},${r.bounds.y}] ${r.text}`
                    )
                    .join("\n")}
                </pre>
              )}
            </div>
          )}
        </DialogModal>
      ) : null}
    </section>
  );
}
