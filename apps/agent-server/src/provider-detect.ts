import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  OPENCODE_HOP_BASE_URL,
  listOpenCodeHopModels,
  pickDefaultOpenCodeHopModel,
  resolveOpenCodeHopBinary
} from "@danzz/agent";

export interface DetectedProvider {
  id: string;
  name: string;
  source: string;
  base_url: string;
  default_model: string | null;
  has_api_key: boolean;
  reachable: boolean;
  models_count: number;
  note: string | null;
}

export interface ResolvedLocalProvider {
  provider: DetectedProvider;
  api_key: string | null;
}

export interface LocalProviderDetector {
  detect(): Promise<DetectedProvider[]>;
  resolve(providerId: string): Promise<ResolvedLocalProvider | null>;
}

interface RawCandidate {
  id: string;
  name: string;
  source: string;
  base_url: string;
  default_model: string | null;
  api_key: string | null;
  note: string | null;
  onlyIfReachable?: boolean;
}

export interface CreateLocalProviderDetectorOptions {
  homeDir?: string;
  fetchFn?: typeof fetch;
  probeTimeoutMs?: number;
  openCodeHopBinaryPath?: string | null;
  listOpenCodeHopModelsFn?: (binaryPath: string) => Promise<string[]>;
}

const STANDALONE_LOCAL_ENDPOINTS: Array<{
  id: string;
  name: string;
  base_url: string;
}> = [
  { id: "local:vansrouter", name: "VansRouter (Local)", base_url: "http://127.0.0.1:20128/v1" },
  { id: "local:ollama", name: "Ollama (Local)", base_url: "http://127.0.0.1:11434/v1" },
  { id: "local:lmstudio", name: "LM Studio (Local)", base_url: "http://127.0.0.1:1234/v1" },
  { id: "local:litellm", name: "LiteLLM (Local)", base_url: "http://127.0.0.1:4000/v1" },
  { id: "local:cliproxy", name: "CLIProxyAPI (Local)", base_url: "http://127.0.0.1:8317/v1" }
];

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "default";
}

function normalizeUrlKey(rawUrl: string): string {
  return rawUrl
    .trim()
    .replace(/\/+$/, "")
    .replace("://localhost:", "://127.0.0.1:")
    .toLowerCase();
}

function stripYamlScalar(raw: string): string {
  let val = raw.trim();
  if (
    (val.startsWith("\"") && val.endsWith("\"")) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1);
  } else {
    const commentIdx = val.indexOf(" #");
    if (commentIdx >= 0) {
      val = val.slice(0, commentIdx).trim();
    }
  }
  return val.trim();
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return /^https?:\/\/.+/i.test(trimmed);
}

function parseOpenCodeJson(filePath: string, idPrefix: string, labelPrefix: string): RawCandidate[] {
  if (!fs.existsSync(filePath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const root = parsed as Record<string, unknown>;
  const providers = root.provider;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return [];

  const globalModel = typeof root.model === "string" ? root.model.trim() : "";
  const results: RawCandidate[] = [];

  for (const [providerKey, rawEntry] of Object.entries(providers as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const opts =
      entry.options && typeof entry.options === "object" && !Array.isArray(entry.options)
        ? (entry.options as Record<string, unknown>)
        : {};
    const baseUrl = isHttpUrl(opts.baseURL)
      ? opts.baseURL.trim()
      : isHttpUrl(opts.baseUrl)
        ? opts.baseUrl.trim()
        : isHttpUrl(entry.baseURL)
          ? entry.baseURL.trim()
          : null;
    if (!baseUrl) continue;

    const apiKey =
      typeof opts.apiKey === "string" && opts.apiKey.trim().length > 0
        ? opts.apiKey.trim()
        : typeof entry.apiKey === "string" && entry.apiKey.trim().length > 0
          ? entry.apiKey.trim()
          : null;

    let defaultModel: string | null = null;
    if (globalModel.startsWith(`${providerKey}/`)) {
      defaultModel = globalModel.slice(providerKey.length + 1).trim() || null;
    }
    if (!defaultModel && entry.models && typeof entry.models === "object" && !Array.isArray(entry.models)) {
      const firstModel = Object.keys(entry.models as Record<string, unknown>)[0];
      if (firstModel) defaultModel = firstModel;
    }

    const displayName =
      typeof entry.name === "string" && entry.name.trim().length > 0
        ? entry.name.trim()
        : providerKey;

    results.push({
      id: `${idPrefix}:${slugify(providerKey)}`,
      name: `${labelPrefix} (${displayName})`,
      source: filePath,
      base_url: baseUrl.replace(/\/+$/, ""),
      default_model: defaultModel,
      api_key: apiKey,
      note: null
    });
  }

  return results;
}

// Lightweight parser for ~/.hermes/config.yaml top-level `model:` block (avoids adding a YAML dep).
function parseHermesConfig(filePath: string): RawCandidate[] {
  if (!fs.existsSync(filePath)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  let inModelBlock = false;
  let baseUrl: string | null = null;
  let defaultModel: string | null = null;
  let apiKey: string | null = null;
  let providerLabel = "custom";

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inModelBlock = /^model\s*:\s*$/.test(line.trim());
      continue;
    }
    if (!inModelBlock || indent > 4) continue;
    const match = /^\s*([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const val = stripYamlScalar(match[2]!);
    if (!val) continue;
    if (key === "base_url" && isHttpUrl(val)) baseUrl = val;
    else if (key === "default") defaultModel = val;
    else if (key === "api_key") apiKey = val;
    else if (key === "provider") providerLabel = val;
  }

  if (!baseUrl) return [];
  return [
    {
      id: "hermes:default",
      name: `Hermes (${providerLabel})`,
      source: filePath,
      base_url: baseUrl.replace(/\/+$/, ""),
      default_model: defaultModel,
      api_key: apiKey,
      note: null
    }
  ];
}

// Lightweight parser for ~/.omp/agent/models.yml `providers:` map.
function parseOmpModels(filePath: string): RawCandidate[] {
  if (!fs.existsSync(filePath)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  interface OmpEntry {
    key: string;
    baseUrl: string | null;
    apiKey: string | null;
    api: string | null;
    firstModel: string | null;
  }

  const entries: OmpEntry[] = [];
  let inProviders = false;
  let current: OmpEntry | null = null;
  let inModels = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;

    if (indent === 0) {
      inProviders = /^providers\s*:\s*$/.test(trimmed);
      current = null;
      inModels = false;
      continue;
    }
    if (!inProviders) continue;

    if (indent === 2 && /^[a-zA-Z0-9_.-]+\s*:\s*$/.test(trimmed)) {
      const key = trimmed.slice(0, -1).trim();
      current = { key, baseUrl: null, apiKey: null, api: null, firstModel: null };
      entries.push(current);
      inModels = false;
      continue;
    }

    if (!current) continue;

    if (indent === 4) {
      if (/^models\s*:\s*$/.test(trimmed)) {
        inModels = true;
        continue;
      }
      inModels = false;
      const match = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!match) continue;
      const key = match[1]!;
      const val = stripYamlScalar(match[2]!);
      if (!val) continue;
      if ((key === "baseUrl" || key === "base_url") && isHttpUrl(val)) current.baseUrl = val;
      else if (key === "apiKey" || key === "api_key") current.apiKey = val;
      else if (key === "api") current.api = val;
      continue;
    }

    if (inModels && !current.firstModel) {
      const idMatch = /^-\s*id\s*:\s*(.+)$/.exec(trimmed);
      if (idMatch) {
        current.firstModel = stripYamlScalar(idMatch[1]!) || null;
      }
    }
  }

  const results: RawCandidate[] = [];
  for (const entry of entries) {
    if (!entry.baseUrl) continue;
    if (entry.api && !entry.api.toLowerCase().includes("openai")) continue;
    results.push({
      id: `omp:${slugify(entry.key)}`,
      name: `OMP (${entry.key})`,
      source: filePath,
      base_url: entry.baseUrl.replace(/\/+$/, ""),
      default_model: entry.firstModel,
      api_key: entry.apiKey,
      note: null
    });
  }
  return results;
}

async function probeEndpoint(
  candidate: RawCandidate,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<{
  reachable: boolean;
  modelsCount: number;
  firstModelId: string | null;
  note: string | null;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (candidate.api_key) {
      headers.Authorization = `Bearer ${candidate.api_key}`;
    }
    const res = await fetchFn(`${candidate.base_url.replace(/\/+$/, "")}/models`, {
      method: "GET",
      headers,
      signal: controller.signal
    });
    if (res.ok) {
      try {
        const json = (await res.json()) as { data?: Array<{ id?: unknown }> };
        const items = Array.isArray(json.data) ? json.data : [];
        const firstId =
          items.find((item) => typeof item?.id === "string" && item.id.trim().length > 0)
            ?.id as string | undefined;
        return {
          reachable: true,
          modelsCount: items.length,
          firstModelId: firstId ?? null,
          note: candidate.note
        };
      } catch {
        return {
          reachable: true,
          modelsCount: 0,
          firstModelId: null,
          note: candidate.note
        };
      }
    }
    if (res.status === 401 || res.status === 403) {
      return {
        reachable: true,
        modelsCount: 0,
        firstModelId: null,
        note: "Endpoint reachable, check API key"
      };
    }
    return {
      reachable: false,
      modelsCount: 0,
      firstModelId: null,
      note: `HTTP ${res.status}`
    };
  } catch {
    return {
      reachable: false,
      modelsCount: 0,
      firstModelId: null,
      note: candidate.note
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createLocalProviderDetector(
  options?: CreateLocalProviderDetectorOptions
): LocalProviderDetector {
  const homeDir = options?.homeDir ?? os.homedir();
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const probeTimeoutMs = options?.probeTimeoutMs ?? 1200;

  function collectCandidates(): RawCandidate[] {
    const candidates: RawCandidate[] = [
      ...parseOpenCodeJson(
        path.join(homeDir, ".config", "opencode", "opencode.json"),
        "opencode",
        "OpenCode"
      ),
      ...parseOpenCodeJson(
        path.join(homeDir, ".config", "opencode", "opencode-hop.json"),
        "opencode-hop",
        "OpenCode-Hop"
      ),
      ...parseHermesConfig(path.join(homeDir, ".hermes", "config.yaml")),
      ...parseOmpModels(path.join(homeDir, ".omp", "agent", "models.yml"))
    ];

    const seenUrls = new Set(candidates.map((c) => normalizeUrlKey(c.base_url)));
    for (const local of STANDALONE_LOCAL_ENDPOINTS) {
      if (seenUrls.has(normalizeUrlKey(local.base_url))) continue;
      candidates.push({
        id: local.id,
        name: local.name,
        source: local.base_url,
        base_url: local.base_url,
        default_model: null,
        api_key: null,
        note: "Local OpenAI-compatible server",
        onlyIfReachable: true
      });
    }

    return candidates;
  }

  async function detectOpenCodeHopCli(): Promise<ResolvedLocalProvider | null> {
    if (options?.openCodeHopBinaryPath === null) return null;
    const bin =
      options?.openCodeHopBinaryPath ??
      (options?.homeDir
        ? [path.join(options.homeDir, ".local", "bin", "opencode-hop")].find((p) =>
            fs.existsSync(p)
          ) ?? null
        : resolveOpenCodeHopBinary());
    if (!bin) return null;

    let models: string[] = [];
    let note = "Direct CLI bridge (tokenharbor + opencode models)";
    try {
      models = options?.listOpenCodeHopModelsFn
        ? await options.listOpenCodeHopModelsFn(bin)
        : await listOpenCodeHopModels(bin, 4000);
    } catch (err) {
      note = `CLI check failed: ${err instanceof Error ? err.message : String(err)}`;
    }

    return {
      provider: {
        id: "opencode-hop:cli",
        name: "OpenCode-Hop (CLI)",
        source: bin,
        base_url: OPENCODE_HOP_BASE_URL,
        default_model: pickDefaultOpenCodeHopModel(models),
        has_api_key: true,
        reachable: models.length > 0,
        models_count: models.length,
        note
      },
      api_key: null
    };
  }

  async function evaluateAll(): Promise<ResolvedLocalProvider[]> {
    const candidates = collectCandidates();
    const [cliEntry, ...evaluated] = await Promise.all([
      detectOpenCodeHopCli(),
      ...candidates.map(async (candidate): Promise<ResolvedLocalProvider | null> => {
        const probe = await probeEndpoint(candidate, fetchFn, probeTimeoutMs);
        if (candidate.onlyIfReachable && !probe.reachable) {
          return null;
        }
        return {
          provider: {
            id: candidate.id,
            name: candidate.name,
            source: candidate.source,
            base_url: candidate.base_url,
            default_model: candidate.default_model ?? probe.firstModelId,
            has_api_key: Boolean(candidate.api_key && candidate.api_key.length > 0),
            reachable: probe.reachable,
            models_count: probe.modelsCount,
            note: probe.note
          },
          api_key: candidate.api_key
        };
      })
    ]);

    return [cliEntry, ...evaluated]
      .filter((item): item is ResolvedLocalProvider => item !== null)
      .sort((a, b) => {
        if (a.provider.reachable !== b.provider.reachable) {
          return a.provider.reachable ? -1 : 1;
        }
        if (a.provider.has_api_key !== b.provider.has_api_key) {
          return a.provider.has_api_key ? -1 : 1;
        }
        return a.provider.name.localeCompare(b.provider.name);
      });
  }

  return {
    async detect(): Promise<DetectedProvider[]> {
      const all = await evaluateAll();
      return all.map((entry) => entry.provider);
    },
    async resolve(providerId: string): Promise<ResolvedLocalProvider | null> {
      const target = providerId.trim();
      if (!target) return null;
      const all = await evaluateAll();
      return all.find((entry) => entry.provider.id === target) ?? null;
    }
  };
}
