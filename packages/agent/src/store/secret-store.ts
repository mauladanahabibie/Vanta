import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SecretStore {
  getSecret(name: string): Promise<string | null>;
  setSecret(name: string, value: string): Promise<void>;
  deleteSecret(name: string): Promise<void>;
}

export interface LibsecretStoreOptions {
  binaryPath?: string;
  serviceName?: string;
  timeoutMs?: number;
}

const DEFAULT_SECRET_TOOL_PATH = "/usr/bin/secret-tool";
const DEFAULT_SERVICE_NAME = "danzz-computer";
const DEFAULT_TIMEOUT_MS = 5_000;

interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runSecretTool(
  binaryPath: string,
  args: string[],
  stdinValue: string | null,
  timeoutMs: number
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      stdio: [stdinValue !== null ? "pipe" : "ignore", "pipe", "pipe"]
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`secret-tool timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8")
      });
    });

    if (stdinValue !== null && child.stdin) {
      // Pipe secret through stdin so it never appears in process argv or ps output.
      child.stdin.end(stdinValue, "utf8");
    }
  });
}

export class LibsecretStore implements SecretStore {
  private readonly binaryPath: string;
  private readonly serviceName: string;
  private readonly timeoutMs: number;

  constructor(options: LibsecretStoreOptions = {}) {
    this.binaryPath = options.binaryPath ?? DEFAULT_SECRET_TOOL_PATH;
    this.serviceName = options.serviceName ?? DEFAULT_SERVICE_NAME;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async getSecret(name: string): Promise<string | null> {
    if (!name) throw new Error("Secret name must not be empty");
    const res = await runSecretTool(
      this.binaryPath,
      ["lookup", "service", this.serviceName, "key", name],
      null,
      this.timeoutMs
    );
    if (res.code !== 0) {
      if (res.code === 1 && res.stderr.trim() === "") {
        return null;
      }
      throw new Error(
        `secret-tool lookup failed (exit ${res.code ?? "null"}): ${res.stderr.trim()}`
      );
    }
    return res.stdout.replace(/\r?\n$/, "");
  }

  async setSecret(name: string, value: string): Promise<void> {
    if (!name) throw new Error("Secret name must not be empty");
    const res = await runSecretTool(
      this.binaryPath,
      [
        "store",
        `--label=${this.serviceName}: ${name}`,
        "service",
        this.serviceName,
        "key",
        name
      ],
      value,
      this.timeoutMs
    );
    if (res.code !== 0) {
      throw new Error(
        `secret-tool store failed (exit ${res.code ?? "null"}): ${res.stderr.trim()}`
      );
    }
  }

  async deleteSecret(name: string): Promise<void> {
    if (!name) throw new Error("Secret name must not be empty");
    const res = await runSecretTool(
      this.binaryPath,
      ["clear", "service", this.serviceName, "key", name],
      null,
      this.timeoutMs
    );
    if (res.code !== 0) {
      throw new Error(
        `secret-tool clear failed (exit ${res.code ?? "null"}): ${res.stderr.trim()}`
      );
    }
  }
}

export class WindowsDpapiSecretStore implements SecretStore {
  private readonly dirPath: string;
  private readonly powershellBin: string;
  private readonly timeoutMs: number;

  constructor(options?: { dirPath?: string; powershellBin?: string; timeoutMs?: number }) {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
    this.dirPath = options?.dirPath ?? path.join(localAppData, "Vanta", "secrets");
    this.powershellBin = options?.powershellBin ?? "powershell.exe";
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private secretFile(name: string): string {
    const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(this.dirPath, `${safe}.dpapi`);
  }

  private runPs(script: string, stdinValue: string | null): Promise<SpawnResult> {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return runSecretTool(
      this.powershellBin,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      stdinValue,
      this.timeoutMs
    );
  }

  async getSecret(name: string): Promise<string | null> {
    if (!name) throw new Error("Secret name must not be empty");
    const filePath = this.secretFile(name);
    if (!fs.existsSync(filePath)) return null;
    const escapedPath = filePath.replace(/'/g, "''");
    const script = `
Add-Type -AssemblyName System.Security
$raw = [IO.File]::ReadAllBytes('${escapedPath}')
$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($dec))
`;
    const res = await this.runPs(script, null);
    if (res.code !== 0) {
      throw new Error(`Windows DPAPI decrypt failed: ${res.stderr.trim()}`);
    }
    return res.stdout;
  }

  async setSecret(name: string, value: string): Promise<void> {
    if (!name) throw new Error("Secret name must not be empty");
    fs.mkdirSync(this.dirPath, { recursive: true });
    const filePath = this.secretFile(name);
    const escapedPath = filePath.replace(/'/g, "''");
    const script = `
Add-Type -AssemblyName System.Security
$plain = [Console]::In.ReadToEnd()
$bytes = [System.Text.Encoding]::UTF8.GetBytes($plain)
$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[IO.File]::WriteAllBytes('${escapedPath}', $enc)
`;
    const res = await this.runPs(script, value);
    if (res.code !== 0) {
      throw new Error(`Windows DPAPI encrypt failed: ${res.stderr.trim()}`);
    }
  }

  async deleteSecret(name: string): Promise<void> {
    if (!name) throw new Error("Secret name must not be empty");
    const filePath = this.secretFile(name);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
}

export function createDefaultSecretStore(): SecretStore {
  if (process.platform === "win32") {
    return new WindowsDpapiSecretStore();
  }
  return new LibsecretStore();
}

export class InMemorySecretStore implements SecretStore {
  private readonly secrets = new Map<string, string>();

  async getSecret(name: string): Promise<string | null> {
    return this.secrets.get(name) ?? null;
  }

  async setSecret(name: string, value: string): Promise<void> {
    if (!name) throw new Error("Secret name must not be empty");
    this.secrets.set(name, value);
  }

  async deleteSecret(name: string): Promise<void> {
    this.secrets.delete(name);
  }
}
