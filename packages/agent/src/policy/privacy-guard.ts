import type {
  AccessibilityNode,
  DisplayInfo,
  Rectangle,
  WindowInfo
} from "@danzz/contracts";

export function normalizeBlockedApps(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function isWindowBlocked(
  win: Pick<WindowInfo, "app_name" | "title">,
  blockedApps: string[]
): boolean {
  if (blockedApps.length === 0) return false;
  const app = (win.app_name ?? "").toLowerCase();
  const title = (win.title ?? "").toLowerCase();
  return blockedApps.some((pattern) => app.includes(pattern) || title.includes(pattern));
}

export function isCommandBlocked(
  command: string,
  args: string[] | undefined,
  blockedApps: string[]
): boolean {
  if (blockedApps.length === 0) return false;
  const haystacks = [command.toLowerCase(), ...(args ?? []).map((a) => a.toLowerCase())];
  return blockedApps.some((pattern) =>
    haystacks.some((text) => text.includes(pattern))
  );
}

export function filterVisibleWindows(
  windows: WindowInfo[],
  blockedApps: string[]
): WindowInfo[] {
  if (blockedApps.length === 0) return windows;
  return windows.filter((win) => !isWindowBlocked(win, blockedApps));
}

export function getBlockedWindowRects(
  windows: WindowInfo[],
  blockedApps: string[]
): Rectangle[] {
  if (blockedApps.length === 0) return [];
  const rects: Rectangle[] = [];
  for (const win of windows) {
    if (win.minimized) continue;
    if (!isWindowBlocked(win, blockedApps)) continue;
    if (win.bounds.width > 0 && win.bounds.height > 0) {
      rects.push(win.bounds);
    }
  }
  return rects;
}

export function isPointInBlockedWindow(
  x: number,
  y: number,
  windows: WindowInfo[],
  blockedApps: string[]
): WindowInfo | null {
  if (blockedApps.length === 0) return null;
  for (const win of windows) {
    if (win.minimized) continue;
    if (!isWindowBlocked(win, blockedApps)) continue;
    const { x: wx, y: wy, width, height } = win.bounds;
    if (width <= 0 || height <= 0) continue;
    if (x >= wx && x < wx + width && y >= wy && y < wy + height) {
      return win;
    }
  }
  return null;
}

export function filterAccessibilityNodes(
  nodes: AccessibilityNode[],
  blockedApps: string[]
): AccessibilityNode[] {
  if (blockedApps.length === 0) return nodes;
  return nodes.filter((node) => {
    const name = (node.name ?? "").toLowerCase();
    return !blockedApps.some((pattern) => name.includes(pattern));
  });
}

export function normalizeAllowedDisplays(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function filterAllowedDisplays(
  displays: DisplayInfo[],
  allowedIds: string[]
): DisplayInfo[] {
  if (allowedIds.length === 0) return displays;
  const allowSet = new Set(allowedIds);
  return displays.filter((d) => allowSet.has(d.id));
}

export function isDisplayAllowed(
  displayId: string | undefined,
  allowedIds: string[]
): boolean {
  if (allowedIds.length === 0 || !displayId) return true;
  return allowedIds.includes(displayId);
}

export function isPointInDisallowedDisplay(
  x: number,
  y: number,
  displays: DisplayInfo[],
  allowedIds: string[]
): string | null {
  if (allowedIds.length === 0) return null;
  const allowSet = new Set(allowedIds);
  for (const d of displays) {
    const { x: dx, y: dy, width, height } = d.bounds;
    if (width <= 0 || height <= 0) continue;
    if (x >= dx && x < dx + width && y >= dy && y < dy + height) {
      return allowSet.has(d.id) ? null : d.id;
    }
  }
  return null;
}

export function filterWindowsByAllowedDisplays(
  windows: WindowInfo[],
  allowedIds: string[]
): WindowInfo[] {
  if (allowedIds.length === 0) return windows;
  const allowSet = new Set(allowedIds);
  return windows.filter((w) => !w.display_id || allowSet.has(w.display_id));
}
