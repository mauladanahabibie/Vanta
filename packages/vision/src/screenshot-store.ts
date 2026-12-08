import { randomUUID } from "node:crypto";
import type { ScreenCapture } from "@danzz/contracts";
import { decodeImageData, sha256Hex } from "./image-utils.js";

const DEFAULT_MAX_ITEMS = 20;
const DEFAULT_TTL_MS = 300_000;

export interface EphemeralScreenshotStoreOptions {
  maxItems?: number;
  ttlMs?: number;
  now?: () => number;
}

export interface StoredScreenshot {
  screenshot_id: string;
  capture: ScreenCapture;
  imageHash: string;
  createdAt: number;
  expiresAt: number;
}

export interface PutScreenshotResult {
  screenshot_id: string;
  imageHash: string;
  createdAt: number;
  expiresAt: number;
}

export interface ScreenshotStoreError {
  code: "NOT_FOUND";
  message: string;
}

export type ScreenshotGetResult =
  | { ok: true; entry: StoredScreenshot }
  | { ok: false; error: ScreenshotStoreError };

// shortcut: in-memory ring buffer capped at 20 frames / 5m TTL, upgrade to disk opt-in cache if retention requested
export class EphemeralScreenshotStore {
  private readonly maxItems: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, StoredScreenshot>();

  constructor(options: EphemeralScreenshotStoreOptions = {}) {
    const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    if (!Number.isInteger(maxItems) || maxItems < 1) {
      throw new RangeError("maxItems must be a positive integer");
    }
    if (!Number.isFinite(ttlMs) || ttlMs < 1) {
      throw new RangeError("ttlMs must be a positive number");
    }
    this.maxItems = maxItems;
    this.ttlMs = ttlMs;
    this.now = options.now ?? (() => Date.now());
  }

  put(capture: ScreenCapture): PutScreenshotResult {
    const currentTime = this.now();
    this.pruneExpired(currentTime);

    const screenshotId = capture.screenshot_id || randomUUID();
    const imageBytes = decodeImageData(capture.image_data);
    const imageHash = sha256Hex(imageBytes);
    const expiresAt = currentTime + this.ttlMs;

    if (this.entries.has(screenshotId)) {
      this.entries.delete(screenshotId);
    }
    while (this.entries.size >= this.maxItems) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }

    const entry: StoredScreenshot = {
      screenshot_id: screenshotId,
      capture: { ...capture, screenshot_id: screenshotId },
      imageHash,
      createdAt: currentTime,
      expiresAt
    };
    this.entries.set(screenshotId, entry);

    return {
      screenshot_id: screenshotId,
      imageHash,
      createdAt: currentTime,
      expiresAt
    };
  }

  get(screenshotId: string): ScreenshotGetResult {
    const currentTime = this.now();
    this.pruneExpired(currentTime);

    const entry = this.entries.get(screenshotId);
    if (!entry) {
      return {
        ok: false,
        error: {
          code: "NOT_FOUND",
          message: `Screenshot '${screenshotId}' not found, evicted, or expired`
        }
      };
    }

    return { ok: true, entry };
  }

  size(): number {
    this.pruneExpired(this.now());
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  private pruneExpired(currentTime: number): void {
    for (const [id, entry] of this.entries.entries()) {
      if (currentTime > entry.expiresAt) {
        this.entries.delete(id);
      }
    }
  }
}
