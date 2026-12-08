import type { EventEnvelope, WsEventType } from "@danzz/contracts";
import { redactValue } from "../store/sqlite-store.js";

export type EventPayloadMap = {
  "task.created": Record<string, unknown>;
  "task.started": Record<string, unknown>;
  "task.completed": Record<string, unknown>;
  "task.failed": Record<string, unknown>;
  "task.cancelled": Record<string, unknown>;
  "agent.thinking": Record<string, unknown>;
  "agent.tool_call": Record<string, unknown>;
  "agent.tool_result": Record<string, unknown>;
  "desktop.screenshot": Record<string, unknown>;
  "desktop.window_changed": Record<string, unknown>;
  "approval.required": Record<string, unknown>;
  "approval.resolved": Record<string, unknown>;
  "runtime.connected": Record<string, unknown>;
  "runtime.disconnected": Record<string, unknown>;
  "external_agent.connected": Record<string, unknown>;
  "external_agent.approval_required": Record<string, unknown>;
  "external_agent.resolved": Record<string, unknown>;
};

export type EventListener<T = Record<string, unknown>> = (
  envelope: EventEnvelope<T>
) => void;

export class EventBus {
  private readonly typedListeners = new Map<WsEventType, Set<EventListener>>();
  private readonly wildcardListeners = new Set<EventListener>();

  emit<K extends WsEventType>(
    event: K,
    data: EventPayloadMap[K] = {}
  ): EventEnvelope<EventPayloadMap[K]> {
    const sanitized = redactValue(data);
    const safeData =
      sanitized !== null && typeof sanitized === "object" && !Array.isArray(sanitized)
        ? (sanitized as EventPayloadMap[K])
        : ({} as EventPayloadMap[K]);

    const envelope: EventEnvelope<EventPayloadMap[K]> = {
      event,
      timestamp: new Date().toISOString(),
      data: safeData
    };

    const listeners = this.typedListeners.get(event);
    if (listeners) {
      for (const listener of [...listeners]) {
        listener(envelope);
      }
    }

    for (const listener of [...this.wildcardListeners]) {
      listener(envelope);
    }

    return envelope;
  }

  on<K extends WsEventType>(
    event: K,
    listener: EventListener<EventPayloadMap[K]>
  ): () => void {
    let set = this.typedListeners.get(event);
    if (!set) {
      set = new Set();
      this.typedListeners.set(event, set);
    }
    const wrapped = listener as EventListener;
    set.add(wrapped);
    return () => {
      this.off(event, listener);
    };
  }

  once<K extends WsEventType>(
    event: K,
    listener: EventListener<EventPayloadMap[K]>
  ): () => void {
    const unsubscribe = this.on(event, (envelope) => {
      unsubscribe();
      listener(envelope);
    });
    return unsubscribe;
  }

  off<K extends WsEventType>(
    event: K,
    listener: EventListener<EventPayloadMap[K]>
  ): void {
    const set = this.typedListeners.get(event);
    if (!set) return;
    set.delete(listener as EventListener);
    if (set.size === 0) {
      this.typedListeners.delete(event);
    }
  }

  onAny(listener: EventListener): () => void {
    this.wildcardListeners.add(listener);
    return () => {
      this.wildcardListeners.delete(listener);
    };
  }

  subscribe(listener: EventListener): () => void {
    return this.onAny(listener);
  }

  listenerCount(event?: WsEventType): number {
    if (event) {
      return this.typedListeners.get(event)?.size ?? 0;
    }
    let total = this.wildcardListeners.size;
    for (const set of this.typedListeners.values()) {
      total += set.size;
    }
    return total;
  }

  clear(): void {
    this.typedListeners.clear();
    this.wildcardListeners.clear();
  }
}
