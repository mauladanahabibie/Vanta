import { execFile, spawn } from "node:child_process";
import type { ScreenCapture } from "@danzz/contracts";

function execFileBuffer(
  cmd: string,
  args: string[],
  stdinBuf: Buffer | null,
  timeoutMs = 5_000
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: [stdinBuf !== null ? "pipe" : "ignore", "pipe", "pipe"]
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    child.once("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(Buffer.concat(err).toString("utf8").trim() || `${cmd} exited ${code}`));
        return;
      }
      resolve(Buffer.concat(out));
    });
    if (stdinBuf !== null && child.stdin) {
      child.stdin.end(stdinBuf);
    }
  });
}

function execFileText(cmd: string, args: string[], timeoutMs = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
        return;
      }
      resolve(stdout);
    });
  });
}

export async function applyCoordinateGridOverlay(
  capture: ScreenCapture,
  step = 100
): Promise<{ capture: ScreenCapture; grid_applied: boolean; grid_step: number }> {
  const safeStep = Math.max(50, Math.min(400, Math.round(step)));
  const w = capture.width;
  const h = capture.height;
  if (w <= 0 || h <= 0) {
    return { capture, grid_applied: false, grid_step: safeStep };
  }

  const drawOps: string[] = [];
  for (let x = safeStep; x < w; x += safeStep) {
    drawOps.push(`stroke rgba(220,38,38,0.45) stroke-width 1 line ${x},0 ${x},${h}`);
    drawOps.push(`stroke none fill rgba(15,23,42,0.75) rectangle ${x + 2},2 ${x + 42},18`);
    drawOps.push(`fill white text ${x + 5},14 '${x}'`);
  }
  for (let y = safeStep; y < h; y += safeStep) {
    drawOps.push(`stroke rgba(220,38,38,0.45) stroke-width 1 line 0,${y} ${w},${y}`);
    drawOps.push(`stroke none fill rgba(15,23,42,0.75) rectangle 2,${y + 2} 42,${y + 18}`);
    drawOps.push(`fill white text 5,${y + 14} '${y}'`);
  }

  if (drawOps.length === 0) {
    return { capture, grid_applied: false, grid_step: safeStep };
  }

  const inputFormat = capture.mime_type === "image/png" ? "png:-" : "jpeg:-";
  const outputFormat = capture.mime_type === "image/png" ? "png:-" : "jpeg:-";
  const args = [inputFormat, "-pointsize", "11", "-draw", drawOps.join(" "), outputFormat];

  try {
    const raw = Buffer.from(capture.image_data, "base64");
    const out = await execFileBuffer("convert", args, raw, 8_000);
    return {
      capture: {
        ...capture,
        image_data: out.toString("base64")
      },
      grid_applied: true,
      grid_step: safeStep
    };
  } catch {
    return { capture, grid_applied: false, grid_step: safeStep };
  }
}

export async function readSystemClipboard(
  maxLength = 16_384
): Promise<{ text: string; truncated: boolean; untrusted: true }> {
  let text = "";
  if (process.platform === "win32") {
    text = await execFileText("powershell.exe", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], 4_000);
  } else if (process.platform === "darwin") {
    text = await execFileText("pbpaste", [], 3_000);
  } else {
    try {
      text = await execFileText("wl-paste", ["--no-newline"], 3_000);
    } catch {
      text = await execFileText("xclip", ["-o", "-selection", "clipboard"], 3_000);
    }
  }
  const truncated = text.length > maxLength;
  return {
    text: truncated ? text.slice(0, maxLength) : text,
    truncated,
    untrusted: true
  };
}

export async function writeSystemClipboard(text: string): Promise<{ completed: true; length: number }> {
  const buf = Buffer.from(text, "utf8");
  if (process.platform === "win32") {
    const encoded = Buffer.from(
      "$t = [Console]::In.ReadToEnd(); Set-Clipboard -Value $t",
      "utf16le"
    ).toString("base64");
    await execFileBuffer(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      buf,
      4_000
    );
  } else if (process.platform === "darwin") {
    await execFileBuffer("pbcopy", [], buf, 3_000);
  } else {
    try {
      await execFileBuffer("wl-copy", [], buf, 3_000);
    } catch {
      await execFileBuffer("xclip", ["-selection", "clipboard"], buf, 3_000);
    }
  }
  return { completed: true, length: text.length };
}

export interface ProcessListItem {
  pid: number;
  name: string;
  cpu_percent: number;
  mem_percent: number;
}

export async function listSystemProcesses(
  filter?: string,
  limit = 50
): Promise<{ processes: ProcessListItem[]; total_matched: number }> {
  const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
  const filterLower = filter?.trim().toLowerCase() || "";
  const items: ProcessListItem[] = [];

  if (process.platform === "win32") {
    const out = await execFileText(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "Get-Process | Select-Object Id,ProcessName,CPU,WS | ConvertTo-Json -Compress"
      ],
      6_000
    );
    const parsed = JSON.parse(out.trim() || "[]") as Array<{
      Id: number;
      ProcessName: string;
      CPU?: number;
      WS?: number;
    }>;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    for (const r of rows) {
      if (filterLower && !String(r.ProcessName).toLowerCase().includes(filterLower)) continue;
      items.push({
        pid: Number(r.Id) || 0,
        name: String(r.ProcessName || "unknown"),
        cpu_percent: Number(r.CPU ?? 0),
        mem_percent: Math.round(((Number(r.WS ?? 0) / (1024 * 1024)) * 10)) / 10
      });
    }
  } else {
    const out = await execFileText("ps", ["-eo", "pid=,comm=,pcpu=,pmem=", "--sort=-pcpu"], 4_000);
    for (const line of out.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)/.exec(line);
      if (!match) continue;
      const name = match[2]!;
      if (filterLower && !name.toLowerCase().includes(filterLower)) continue;
      items.push({
        pid: Number(match[1]),
        name,
        cpu_percent: Number(match[3]),
        mem_percent: Number(match[4])
      });
    }
  }

  return {
    processes: items.slice(0, safeLimit),
    total_matched: items.length
  };
}

export function killSystemProcess(
  pid: number,
  force = false
): { completed: true; pid: number; signal: string } {
  if (!Number.isInteger(pid) || pid < 2) {
    throw new Error(`Invalid PID '${pid}'`);
  }
  if (pid === process.pid) {
    throw new Error("Refusing to terminate the active Vanta gateway process");
  }
  const signal = force ? "SIGKILL" : "SIGTERM";
  process.kill(pid, signal);
  return { completed: true, pid, signal };
}

export async function sendDesktopNotification(
  title: string,
  body: string,
  urgency: "low" | "normal" | "critical" = "normal"
): Promise<{ delivered: boolean }> {
  try {
    if (process.platform === "win32") {
      const safeTitle = Buffer.from(title, "utf8").toString("base64");
      const safeBody = Buffer.from(body, "utf8").toString("base64");
      const script = `
Add-Type -AssemblyName System.Windows.Forms
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.Visible = $true
$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${safeTitle}'))
$b = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${safeBody}'))
$n.ShowBalloonTip(5000, $t, $b, [System.Windows.Forms.ToolTipIcon]::Info)
Start-Sleep -Milliseconds 200
$n.Dispose()
`;
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      await execFileText(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        4_000
      );
      return { delivered: true };
    }
    await execFileText(
      "notify-send",
      ["-a", "Vanta", "-u", urgency, "--", title, body],
      3_000
    );
    return { delivered: true };
  } catch {
    return { delivered: false };
  }
}
