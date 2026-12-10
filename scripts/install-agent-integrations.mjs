#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const mcpEntry = path.join(repoRoot, "apps", "mcp-server", "dist", "index.js");
const skillSourceDir = path.join(repoRoot, "skills", "vanta");
const nodeBin = process.execPath;

let gatewayUrl = "http://127.0.0.1:17890";
let scopes = "observe,interact,execute";
let dryRun = false;

for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--gateway" && process.argv[i + 1]) {
    gatewayUrl = process.argv[++i];
  } else if (arg === "--scopes" && process.argv[i + 1]) {
    scopes = process.argv[++i];
  } else if (arg === "--dry-run") {
    dryRun = true;
  } else if (arg === "--help" || arg === "-h") {
    console.log(
      [
        "Usage: node scripts/install-agent-integrations.mjs [options]",
        "",
        "Installs the Vanta MCP server (--gateway mode) and Vanta skill into",
        "detected local coding agents (Antigravity, Gemini CLI, Hermes, OpenCode,",
        "OpenCode-Hop, OMP, Claude Code, Codex, Cursor, and OpenBot).",
        "",
        "Options:",
        "  --gateway <url>   Vanta gateway URL (default: http://127.0.0.1:17890)",
        "  --scopes <list>   MCP scopes (default: observe,interact,execute)",
        "  --dry-run         Show planned changes without modifying files"
      ].join("\n")
    );
    process.exit(0);
  }
}

if (!fs.existsSync(mcpEntry)) {
  console.error(
    `Missing built MCP entrypoint: ${mcpEntry}\nRun 'pnpm -r build' first.`
  );
  process.exit(1);
}
if (!fs.existsSync(path.join(skillSourceDir, "SKILL.md"))) {
  console.error(`Missing Vanta skill at: ${skillSourceDir}`);
  process.exit(1);
}

const home = os.homedir();
const mcpArgs = [
  mcpEntry,
  "--transport",
  "stdio",
  "--gateway",
  gatewayUrl,
  "--scopes",
  scopes
];

const results = [];

function record(kind, target, status, detail) {
  results.push({ kind, target, status, detail });
}

function updateJsonMcp(filePath, label, applyEntry) {
  if (!fs.existsSync(filePath)) {
    record("mcp", label, "skipped", `${filePath} not found`);
    return;
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  applyEntry(parsed);
  if (!dryRun) {
    fs.writeFileSync(filePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }
  record("mcp", label, dryRun ? "dry-run" : "installed", filePath);
}

function updateCodexToml(filePath) {
  if (!fs.existsSync(filePath)) {
    record("mcp", "Codex", "skipped", `${filePath} not found`);
    return;
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const argsToml = mcpArgs.map((a) => JSON.stringify(a)).join(", ");
  const block = [
    "[mcp_servers.vanta]",
    `command = ${JSON.stringify(nodeBin)}`,
    `args = [${argsToml}]`,
    "startup_timeout_sec = 30"
  ].join("\n");

  const sectionRe = /\[mcp_servers\.vanta\][\s\S]*?(?=\n\[|$)/m;
  const next = sectionRe.test(raw)
    ? raw.replace(sectionRe, block)
    : `${raw.trimEnd()}\n\n${block}\n`;

  if (!dryRun) {
    fs.writeFileSync(filePath, next, "utf8");
  }
  record("mcp", "Codex", dryRun ? "dry-run" : "installed", filePath);
}

function updateHermesYaml(filePath) {
  if (!fs.existsSync(filePath)) {
    record("mcp", "Hermes", "skipped", `${filePath} not found`);
    return;
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split("\n");
  const headerIdx = lines.findIndex((l) => /^mcp_servers:\s*$/.test(l));
  if (headerIdx === -1) {
    record("mcp", "Hermes", "skipped", "No top-level mcp_servers: block found");
    return;
  }

  let blockEnd = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("#")) {
      blockEnd = i;
      break;
    }
  }

  // Remove existing `  vanta:` entry inside mcp_servers if present.
  let vantaStart = -1;
  let vantaEnd = -1;
  for (let i = headerIdx + 1; i < blockEnd; i++) {
    if (/^  vanta:\s*$/.test(lines[i])) {
      vantaStart = i;
      vantaEnd = blockEnd;
      for (let j = i + 1; j < blockEnd; j++) {
        if (/^  [^\s#]/.test(lines[j])) {
          vantaEnd = j;
          break;
        }
      }
      break;
    }
  }

  const vantaBlock = [
    "  vanta:",
    `    command: ${nodeBin}`,
    "    args:",
    ...mcpArgs.map((a) => `      - ${a}`),
    "    enabled: true"
  ];

  const updatedLines = [...lines];
  if (vantaStart !== -1) {
    updatedLines.splice(vantaStart, vantaEnd - vantaStart, ...vantaBlock);
  } else {
    let insertAt = blockEnd;
    while (insertAt > headerIdx + 1 && updatedLines[insertAt - 1].trim() === "") {
      insertAt--;
    }
    updatedLines.splice(insertAt, 0, ...vantaBlock);
  }

  if (!dryRun) {
    fs.writeFileSync(filePath, updatedLines.join("\n"), "utf8");
  }
  record("mcp", "Hermes", dryRun ? "dry-run" : "installed", filePath);
}

function installSkillLink(skillsRoot, label) {
  if (!fs.existsSync(skillsRoot)) {
    record("skill", label, "skipped", `${skillsRoot} not found`);
    return;
  }
  const dest = path.join(skillsRoot, "vanta");
  if (!dryRun) {
    try {
      const st = fs.lstatSync(dest);
      if (st.isSymbolicLink() || st.isFile()) {
        fs.unlinkSync(dest);
      } else if (st.isDirectory()) {
        fs.rmSync(dest, { recursive: true, force: true });
      }
    } catch {
      // Destination does not exist yet.
    }
    fs.symlinkSync(skillSourceDir, dest, "dir");
  }
  record("skill", label, dryRun ? "dry-run" : "installed", dest);
}

// 1. Register MCP server across detected agents
updateJsonMcp(
  path.join(home, ".gemini", "antigravity", "mcp_config.json"),
  "Antigravity",
  (cfg) => {
    cfg.mcpServers ??= {};
    cfg.mcpServers.vanta = { command: nodeBin, args: mcpArgs };
  }
);

updateJsonMcp(
  path.join(home, ".gemini", "settings.json"),
  "Gemini CLI",
  (cfg) => {
    cfg.mcpServers ??= {};
    cfg.mcpServers.vanta = { command: nodeBin, args: mcpArgs };
  }
);

updateHermesYaml(path.join(home, ".hermes", "config.yaml"));

updateJsonMcp(
  path.join(home, ".config", "opencode", "opencode.json"),
  "OpenCode / OpenCode-Hop",
  (cfg) => {
    cfg.mcp ??= {};
    cfg.mcp.servers ??= {};
    cfg.mcp.servers.vanta = { type: "local", command: [nodeBin, ...mcpArgs] };
  }
);

updateJsonMcp(
  path.join(home, ".omp", "agent", "mcp.json"),
  "OMP",
  (cfg) => {
    cfg.mcpServers ??= {};
    cfg.mcpServers.vanta = { type: "stdio", command: nodeBin, args: mcpArgs };
  }
);

updateJsonMcp(
  path.join(home, ".claude.json"),
  "Claude Code",
  (cfg) => {
    cfg.mcpServers ??= {};
    cfg.mcpServers.vanta = { type: "stdio", command: nodeBin, args: mcpArgs, env: {} };
  }
);

updateCodexToml(path.join(home, ".codex", "config.toml"));

updateJsonMcp(
  path.join(home, ".cursor", "mcp.json"),
  "Cursor",
  (cfg) => {
    cfg.mcpServers ??= {};
    cfg.mcpServers.vanta = { command: nodeBin, args: mcpArgs };
  }
);

// 2. Install Vanta skill symlinks across detected skill directories
const skillTargets = [
  [path.join(home, ".agents", "skills"), "Shared (.agents/skills)"],
  [path.join(home, ".gemini", "config", "skills"), "Antigravity / Gemini"],
  [path.join(home, ".hermes", "skills"), "Hermes"],
  [path.join(home, ".omp", "agent", "skills"), "OMP"],
  [path.join(home, ".config", "opencode", "skills"), "OpenCode / OpenCode-Hop"],
  [path.join(home, ".claude", "skills"), "Claude Code"],
  [path.join(home, ".codex", "skills"), "Codex"],
  [path.join(home, ".cursor", "skills"), "Cursor"]
];

for (const [dir, label] of skillTargets) {
  installSkillLink(dir, label);
}

// OpenBot per-agent workspaces (~/OpenBot/Agents/*/.agents/skills & .claude/skills)
const openBotAgentsDir = path.join(home, "OpenBot", "Agents");
if (fs.existsSync(openBotAgentsDir)) {
  for (const entry of fs.readdirSync(openBotAgentsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const base = path.join(openBotAgentsDir, entry.name);
    for (const sub of [".agents", ".claude"]) {
      const skillsDir = path.join(base, sub, "skills");
      if (fs.existsSync(skillsDir)) {
        installSkillLink(skillsDir, `OpenBot (${entry.name}/${sub})`);
      }
    }
  }
}

for (const r of results) {
  console.log(`[${r.kind}] ${r.status.padEnd(9)} ${r.target} -> ${r.detail}`);
}
