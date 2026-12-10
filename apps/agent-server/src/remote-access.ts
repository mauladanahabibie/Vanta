import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type TailscaleState =
  | "not_installed"
  | "stopped"
  | "needs_login"
  | "connected"
  | "error";

export interface TailscaleStatus {
  installed: boolean;
  state: TailscaleState;
  backend_state: string | null;
  version: string | null;
  hostname: string | null;
  dns_name: string | null;
  ipv4: string | null;
  auth_url: string | null;
  serve_enabled: boolean;
  serve_url: string | null;
  download_url: string;
  install_command: string;
  error: string | null;
}

export interface RemoteAccessInfo {
  local_url: string;
  port: number;
  username: string;
  mcp_entry_path: string;
  node_path: string;
  llm_configured?: boolean;
  stale_binaries?: string[];
  tailscale: TailscaleStatus;
}

export interface RemoteAccessActionResult {
  remote_access: RemoteAccessInfo;
  action_message: string;
  auth_url?: string | null;
}

export interface RemoteAccessController {
  getStatus(port: number): Promise<RemoteAccessInfo>;
  connectTailscale(port: number): Promise<RemoteAccessActionResult>;
  disconnectTailscale(port: number): Promise<RemoteAccessActionResult>;
  setTailscaleServe(
    port: number,
    enabled: boolean
  ): Promise<RemoteAccessActionResult>;
  openExternalUrl(url: string): Promise<void>;
}

const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download/linux";
const TAILSCALE_INSTALL_COMMAND = "curl -fsSL https://tailscale.com/install.sh | sh";
const ALLOWED_EXTERNAL_HOSTS = new Set(["tailscale.com", "login.tailscale.com"]);

interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | string | null;
  notFound: boolean;
  message: string;
}

function execFileAsync(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : "";
        const err = typeof stderr === "string" ? stderr : "";
        if (!error) {
          resolve({
            ok: true,
            stdout: out,
            stderr: err,
            code: 0,
            notFound: false,
            message: ""
          });
          return;
        }
        const errObj = error as NodeJS.ErrnoException & { code?: number | string };
        resolve({
          ok: false,
          stdout: out,
          stderr: err,
          code: errObj.code ?? null,
          notFound: errObj.code === "ENOENT",
          message: errObj.message || String(error)
        });
      }
    );
  });
}

function mapBackendState(rawState: string | null): TailscaleState {
  switch (rawState) {
    case "Running":
      return "connected";
    case "NeedsLogin":
    case "NeedsMachineAuth":
      return "needs_login";
    case "Stopped":
    case "NoState":
    case "Starting":
      return "stopped";
    default:
      return "error";
  }
}

function firstIpv4(ips: unknown): string | null {
  if (!Array.isArray(ips)) return null;
  for (const item of ips) {
    if (typeof item === "string" && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(item.trim())) {
      return item.trim();
    }
  }
  return null;
}

export function parseTailscaleStatusJson(raw: string): Partial<TailscaleStatus> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const data = JSON.parse(trimmed) as Record<string, unknown>;
  const selfObj =
    data.Self && typeof data.Self === "object"
      ? (data.Self as Record<string, unknown>)
      : null;

  const backendState =
    typeof data.BackendState === "string" && data.BackendState.trim()
      ? data.BackendState.trim()
      : null;
  const version =
    typeof data.Version === "string" && data.Version.trim()
      ? data.Version.trim()
      : null;
  const rawDns =
    selfObj && typeof selfObj.DNSName === "string" ? selfObj.DNSName.trim() : "";
  const dnsName = rawDns ? rawDns.replace(/\.+$/, "") : null;
  const hostname =
    selfObj && typeof selfObj.HostName === "string" && selfObj.HostName.trim()
      ? selfObj.HostName.trim()
      : dnsName
        ? dnsName.split(".")[0] ?? null
        : null;
  const ipv4 = firstIpv4(data.TailscaleIPs) ?? firstIpv4(selfObj?.TailscaleIPs);
  const authUrl =
    typeof data.AuthURL === "string" && data.AuthURL.trim()
      ? data.AuthURL.trim()
      : null;

  return {
    installed: true,
    state: mapBackendState(backendState),
    backend_state: backendState,
    version,
    hostname,
    dns_name: dnsName,
    ipv4,
    auth_url: authUrl
  };
}

export function extractServedHostname(rawServeStatus: string): string | null {
  const match = /https:\/\/([^\s/:]+)/i.exec(rawServeStatus);
  return match?.[1] ? match[1].toLowerCase().replace(/\.+$/, "") : null;
}

export function detectServeEnabledForPort(
  rawServeStatus: string,
  port: number,
  expectedDnsName?: string | null
): boolean {
  if (!rawServeStatus.trim()) return false;
  const targetPatterns = [`127.0.0.1:${port}`, `localhost:${port}`];
  const portMatched = targetPatterns.some((pattern) => rawServeStatus.includes(pattern));
  if (!portMatched) return false;
  if (expectedDnsName) {
    const servedHost = extractServedHostname(rawServeStatus);
    if (servedHost && servedHost !== expectedDnsName.toLowerCase().replace(/\.+$/, "")) {
      return false;
    }
  }
  return true;
}

export function isAllowedRemoteAccessUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname);
}

function extractTailscaleAuthUrl(text: string): string | null {
  const match = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/.exec(text);
  return match ? match[0] : null;
}

function resolveDefaultMcpEntryPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "../../mcp-server/dist/index.js");
  return fs.existsSync(candidate) ? candidate : path.resolve("apps/mcp-server/dist/index.js");
}

function baseNotInstalledStatus(error: string | null = null): TailscaleStatus {
  return {
    installed: false,
    state: "not_installed",
    backend_state: null,
    version: null,
    hostname: os.hostname(),
    dns_name: null,
    ipv4: null,
    auth_url: null,
    serve_enabled: false,
    serve_url: null,
    download_url: TAILSCALE_DOWNLOAD_URL,
    install_command: TAILSCALE_INSTALL_COMMAND,
    error
  };
}

function needsPrivilegeEscalation(output: string): boolean {
  const lower = output.toLowerCase();
  return (
    lower.includes("access denied") ||
    lower.includes("permission denied") ||
    lower.includes("must be run as root") ||
    lower.includes("operation not permitted") ||
    lower.includes("--operator")
  );
}

function needsDaemonStart(output: string): boolean {
  const lower = output.toLowerCase();
  return (
    lower.includes("failed to connect to local tailscaled") ||
    lower.includes("tailscaled.sock: connect: no such file")
  );
}

async function runTailscalePrivileged(
  args: string[],
  timeoutMs: number
): Promise<ExecResult> {
  const direct = await execFileAsync("tailscale", args, timeoutMs);
  if (direct.ok || direct.notFound) {
    return direct;
  }
  const combined = `${direct.stdout}\n${direct.stderr}\n${direct.message}`;
  if (needsDaemonStart(combined) && args[0] === "up") {
    return execFileAsync(
      "pkexec",
      ["sh", "-c", "systemctl start tailscaled && tailscale up --timeout=12s"],
      30_000
    );
  }
  if (needsPrivilegeEscalation(combined)) {
    return execFileAsync("pkexec", ["tailscale", ...args], 30_000);
  }
  return direct;
}

export function createSystemRemoteAccessController(opts?: {
  mcpEntryPath?: string;
}): RemoteAccessController {
  const mcpEntryPath = opts?.mcpEntryPath ?? resolveDefaultMcpEntryPath();
  const username = os.userInfo().username;
  const nodePath = process.execPath;
  const startedAtMs = Date.now();

  function detectStaleBinaries(): string[] {
    const stale: string[] = [];
    const candidates: Array<{ label: string; filePath: string | undefined }> = [
      { label: "agent-server", filePath: process.argv[1] },
      { label: "danzz-runtime-linux", filePath: process.env.DANZZ_RUNTIME_BIN }
    ];
    for (const item of candidates) {
      if (!item.filePath) continue;
      try {
        const stat = fs.statSync(item.filePath);
        // Allow a 2s startup skew so freshly launched binaries are not flagged.
        if (stat.mtimeMs > startedAtMs + 2000) {
          stale.push(item.label);
        }
      } catch {
        // Ignore missing or unreadable paths.
      }
    }
    return stale;
  }

  async function getStatus(port: number): Promise<RemoteAccessInfo> {
    const localUrl = `http://127.0.0.1:${port}`;
    const staleBinaries = detectStaleBinaries();
    const res = await execFileAsync("tailscale", ["status", "--json"], 4_000);

    if (res.notFound) {
      return {
        local_url: localUrl,
        port,
        username,
        mcp_entry_path: mcpEntryPath,
        node_path: nodePath,
        stale_binaries: staleBinaries,
        tailscale: baseNotInstalledStatus(null)
      };
    }

    let parsed: Partial<TailscaleStatus> | null = null;
    if (res.stdout.trim().startsWith("{")) {
      try {
        parsed = parseTailscaleStatusJson(res.stdout);
      } catch {
        parsed = null;
      }
    }

    if (!parsed) {
      const combined = `${res.stderr}\n${res.message}`.trim();
      const stoppedBecauseDaemonOff = needsDaemonStart(combined);
      return {
        local_url: localUrl,
        port,
        username,
        mcp_entry_path: mcpEntryPath,
        node_path: nodePath,
        stale_binaries: staleBinaries,
        tailscale: {
          ...baseNotInstalledStatus(stoppedBecauseDaemonOff ? "tailscaled daemon is stopped." : combined || "Unable to read Tailscale status."),
          installed: true,
          state: stoppedBecauseDaemonOff ? "stopped" : "error",
          backend_state: stoppedBecauseDaemonOff ? "Stopped" : null
        }
      };
    }

    let serveEnabled = false;
    let serveUrl: string | null = null;
    let serveError: string | null = null;
    if (parsed.state === "connected") {
      const serveRes = await execFileAsync("tailscale", ["serve", "status"], 3_000);
      serveEnabled = detectServeEnabledForPort(serveRes.stdout, port, parsed.dns_name);
      if (serveEnabled && parsed.dns_name) {
        serveUrl = `https://${parsed.dns_name}`;
      } else if (
        !serveEnabled &&
        parsed.dns_name &&
        detectServeEnabledForPort(serveRes.stdout, port)
      ) {
        const staleHost = extractServedHostname(serveRes.stdout);
        serveError = `Tailscale Serve is bound to stale host (${staleHost ?? "unknown"}) instead of ${parsed.dns_name}. Re-enable HTTPS Proxy to rebind.`;
      }
    }

    return {
      local_url: localUrl,
      port,
      username,
      mcp_entry_path: mcpEntryPath,
      node_path: nodePath,
      stale_binaries: staleBinaries,
      tailscale: {
        installed: true,
        state: parsed.state ?? "error",
        backend_state: parsed.backend_state ?? null,
        version: parsed.version ?? null,
        hostname: parsed.hostname ?? os.hostname(),
        dns_name: parsed.dns_name ?? null,
        ipv4: parsed.ipv4 ?? null,
        auth_url: parsed.auth_url ?? null,
        serve_enabled: serveEnabled,
        serve_url: serveUrl,
        download_url: TAILSCALE_DOWNLOAD_URL,
        install_command: TAILSCALE_INSTALL_COMMAND,
        error: serveError
      }
    };
  }

  async function connectTailscale(port: number): Promise<RemoteAccessActionResult> {
    const res = await runTailscalePrivileged(["up", "--timeout=10s"], 12_000);
    if (res.notFound) {
      throw new Error("Tailscale CLI is not installed on this machine.");
    }
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    const detectedAuthUrl = extractTailscaleAuthUrl(combined);
    const updated = await getStatus(port);
    const authUrl = detectedAuthUrl ?? updated.tailscale.auth_url;

    if (!res.ok && !authUrl && updated.tailscale.state !== "connected") {
      throw new Error(combined || res.message || "Failed to connect Tailscale.");
    }

    const actionMessage =
      updated.tailscale.state === "connected"
        ? `Tailscale connected (${updated.tailscale.dns_name ?? updated.tailscale.ipv4 ?? "active"}).`
        : authUrl
          ? "Tailscale requires browser login to authorize this device."
          : "Tailscale connection updated.";

    return {
      remote_access: updated,
      action_message: actionMessage,
      auth_url: authUrl
    };
  }

  async function disconnectTailscale(port: number): Promise<RemoteAccessActionResult> {
    const res = await runTailscalePrivileged(["down"], 10_000);
    if (res.notFound) {
      throw new Error("Tailscale CLI is not installed on this machine.");
    }
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    if (!res.ok) {
      throw new Error(combined || res.message || "Failed to disconnect Tailscale.");
    }
    const updated = await getStatus(port);
    return {
      remote_access: updated,
      action_message: "Tailscale disconnected."
    };
  }

  async function setTailscaleServe(
    port: number,
    enabled: boolean
  ): Promise<RemoteAccessActionResult> {
    if (enabled) {
      // Clear stale host bindings (e.g. after DHCP hostname change) before enabling.
      const directReset = await execFileAsync("tailscale", ["serve", "reset"], 6_000);
      if (!directReset.ok && !directReset.notFound) {
        const resetCombined = `${directReset.stdout}\n${directReset.stderr}\n${directReset.message}`;
        if (needsPrivilegeEscalation(resetCombined)) {
          const pkRes = await execFileAsync(
            "pkexec",
            ["sh", "-c", `tailscale serve reset && tailscale serve --bg http://127.0.0.1:${port}`],
            30_000
          );
          if (!pkRes.ok) {
            throw new Error(
              `${pkRes.stdout}\n${pkRes.stderr}`.trim() || pkRes.message || "Failed to update Tailscale Serve."
            );
          }
          const updated = await getStatus(port);
          return {
            remote_access: updated,
            action_message: `Private Tailnet HTTPS proxy enabled${updated.tailscale.serve_url ? ` at ${updated.tailscale.serve_url}` : ""}.`
          };
        }
      }
    }
    const args = enabled
      ? ["serve", "--bg", `http://127.0.0.1:${port}`]
      : ["serve", "--https=443", "off"];
    const res = await runTailscalePrivileged(args, 10_000);
    if (res.notFound) {
      throw new Error("Tailscale CLI is not installed on this machine.");
    }
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    if (!res.ok) {
      throw new Error(combined || res.message || "Failed to update Tailscale Serve.");
    }
    const updated = await getStatus(port);
    return {
      remote_access: updated,
      action_message: enabled
        ? `Private Tailnet HTTPS proxy enabled${updated.tailscale.serve_url ? ` at ${updated.tailscale.serve_url}` : ""}.`
        : "Private Tailnet HTTPS proxy disabled."
    };
  }

  async function openExternalUrl(url: string): Promise<void> {
    if (!isAllowedRemoteAccessUrl(url)) {
      throw new Error("Only https://tailscale.com and https://login.tailscale.com URLs are allowed.");
    }
    const child = spawn("xdg-open", [url.trim()], {
      detached: true,
      stdio: "ignore"
    });
    child.unref();
  }

  return {
    getStatus,
    connectTailscale,
    disconnectTailscale,
    setTailscaleServe,
    openExternalUrl
  };
}
