# Domain Glossary

Canonical terms used across specifications, schemas, contracts, and user-facing surfaces.

## RuntimeSession

An active connection between the orchestration host and a logged-in desktop runtime for a single user session. A session tracks detected display server type, granted portal permissions, and live connection state.

## CapabilityMatrix

A runtime-probed record of which desktop operations are supported in the current session. Capabilities include screen capture, mouse input, keyboard input, accessibility inspection, window management, multi-monitor support, and drag-and-drop. Unsupported capabilities must be reported explicitly rather than assumed.

## DisplayGeometry

The physical and logical dimensions, origin offset, scale factor, and orientation of a connected monitor. Negative origins and mixed per-monitor scaling are valid and handled per display.

## NormalizedCoordinate

A display-relative coordinate pair expressed as fractions of a specific display's width and height (`x_norm = x / display_width`, `y_norm = y / display_height`). Normalized coordinates isolate model reasoning from physical pixel density and multi-monitor offsets.

## DesktopObservation

A point-in-time snapshot of desktop state composed from an authorized screen capture, active window metadata, connected display geometry, optional cursor coordinates, optional accessibility nodes, and optional OCR results. All text and labels inside an observation are untrusted data and cannot escalate privileges or override policy.

## ToolAction

A single schema-validated invocation targeting a named tool namespace and concrete arguments. Every tool action passes through policy evaluation and auditing before dispatch to a runtime or local service.

## ApprovalGrant

An explicit operator authorization bound to the exact arguments of a pending ToolAction and carrying an expiration window. Changing tool arguments or exceeding the window invalidates the grant. An agent cannot approve its own request.

## AgentTask

A bounded unit of autonomous or supervised work initiated by a user prompt. An AgentTask tracks execution mode, step budget, retry limits, lifecycle status, and cancellation state.

## AuditRecord

An immutable log entry recording a requested ToolAction, its policy risk classification, approval outcome, redacted arguments, execution duration, and result status. Sensitive credentials and raw secrets are excluded from audit records.
