import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";

const TOKEN_BYTE_LENGTH = 32;

export function resolveDefaultTokenPath(): string {
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  const baseDir = xdgDataHome || path.join(os.homedir(), ".local", "share");
  return path.join(baseDir, "danzz-computer", "auth.token");
}

export function loadOrCreateAuthToken(
  tokenPath: string = resolveDefaultTokenPath()
): string {
  const dir = path.dirname(tokenPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(dir, 0o700);
  }

  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length > 0) {
      if (process.platform !== "win32") {
        fs.chmodSync(tokenPath, 0o600);
      }
      return existing;
    }
  }

  const token = randomBytes(TOKEN_BYTE_LENGTH).toString("hex");
  fs.writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    fs.chmodSync(tokenPath, 0o600);
  }
  return token;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) {
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}

export function extractBearerToken(
  headerValue: string | string[] | undefined
): string | null {
  if (typeof headerValue !== "string") {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  if (!match) {
    return null;
  }
  const token = match[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

export function verifyBearerToken(
  headerValue: string | string[] | undefined,
  expectedToken: string
): boolean {
  const candidate = extractBearerToken(headerValue);
  if (!candidate || !expectedToken) {
    return false;
  }
  return timingSafeEqualStrings(candidate, expectedToken);
}

export function extractWsToken(req: IncomingMessage): string | null {
  const fromHeader = extractBearerToken(req.headers.authorization);
  if (fromHeader) {
    return fromHeader;
  }
  if (!req.url) {
    return null;
  }
  try {
    const parsed = new URL(req.url, "http://127.0.0.1");
    const token = parsed.searchParams.get("token")?.trim() ?? "";
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

export function isAllowedOrigin(
  originHeader: string | string[] | undefined
): boolean {
  // Native clients, curl, and tests typically omit the Origin header.
  if (originHeader === undefined) {
    return true;
  }
  if (typeof originHeader !== "string") {
    return false;
  }
  const trimmed = originHeader.trim();
  if (!trimmed) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol === "tauri:") {
    return parsed.hostname === "localhost";
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "tauri.localhost"
    );
  }
  return false;
}
