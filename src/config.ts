import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import YAML from "yaml";
import type {
  AuditConfig,
  CoreRoleName,
  DoctorCheck,
  DoctorReport,
  ModelSpec,
  RoleConfig,
  RoleName,
  RolesConfigMap,
} from "./types.js";
import type {
  FlintSavedConfig,
  ModelThinkingCapabilities,
  ProviderCatalogItem,
  ProviderFetchModelsRequest,
  ProviderFetchModelsResponse,
  ProviderProfile,
  ProviderProfileWithStatus,
  ProviderTestRequest,
  ProviderTestResponse,
  SaveProviderProfileInput,
  StartRunRequest,
} from "./api/contract.js";
import { resolveModelCapabilities } from "./model-capabilities.js";
import { inferModelFamily } from "./shared/model-family.js";

export { inferModelFamily };

const execFileAsync = promisify(execFile);

export const FLINT_HOME = process.env.FLINT_HOME || path.join(os.homedir(), ".flint");
export const DEFAULT_CONFIG_PATH = path.join(FLINT_HOME, "config.yaml");
export const DEFAULT_RUNS_DIR = path.join(FLINT_HOME, "runs");

export function resolveFlintHome(): string {
  return process.env.FLINT_HOME || path.join(os.homedir(), ".flint");
}

const PROVIDER_DEFAULT_BASE_URLS: Record<string, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  moonshot: "https://api.moonshot.cn/v1",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  minimax: "https://api.minimax.chat/v1",
};

const PROVIDER_ENV_MAP: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  xai: "XAI_API_KEY",
  mistral: "MISTRAL_API_KEY",
  moonshot: "MOONSHOT_API_KEY",
  zhipu: "ZHIPU_API_KEY",
  qwen: "DASHSCOPE_API_KEY",
  minimax: "MINIMAX_API_KEY",
  "openai-compatible": "OPENAI_API_KEY",
};

const PROVIDER_SUGGESTED_MODELS: Record<string, string[]> = {
  anthropic: ["claude-sonnet-4-20250514", "claude-opus-4-20250514", "claude-3-7-sonnet-20250219"],
  openai: ["gpt-5", "gpt-4.1", "o3"],
  google: ["gemini-2.5-pro", "gemini-2.5-flash"],
  deepseek: ["deepseek-reasoner", "deepseek-chat"],
  openrouter: ["anthropic/claude-sonnet-4", "openai/gpt-5", "deepseek/deepseek-r1"],
  moonshot: ["kimi-k2-thinking", "kimi-k2-0905-preview"],
  zhipu: ["glm-4.5", "glm-4.5-air"],
  qwen: ["qwen3-coder-plus", "qwen-max"],
  minimax: ["MiniMax-M1"],
  "openai-compatible": ["custom-model"],
};

const PROVIDER_LABELS: Record<string, string> = {
  deepseek: "DeepSeek",
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google Gemini",
  openrouter: "OpenRouter",
  moonshot: "Moonshot (Kimi)",
  zhipu: "Zhipu GLM",
  qwen: "Qwen (DashScope)",
  minimax: "MiniMax",
  "openai-compatible": "Custom OpenAI-Compatible",
};

function getSecretsPath(configPath?: string): string {
  const baseDir = configPath ? path.dirname(path.resolve(configPath)) : resolveFlintHome();
  return path.join(baseDir, "secrets.json");
}

function readSecretsVaultSync(configPath?: string): Record<string, string> {
  try {
    const raw = fsSync.readFileSync(getSecretsPath(configPath), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) out[k] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

async function writeSecretsVault(vault: Record<string, string>, configPath?: string): Promise<void> {
  const filePath = getSecretsPath(configPath);
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(vault)) {
    if (typeof v === "string" && v.trim()) cleaned[k] = v.trim();
  }
  await fs.writeFile(filePath, JSON.stringify(cleaned, null, 2), { encoding: "utf8", mode: 0o600 });
  await fs.chmod(filePath, 0o600).catch(() => {});
}

export function listStoredSecretValues(configPath?: string): string[] {
  const vault = readSecretsVaultSync(configPath);
  return Object.values(vault).filter((v) => v.length >= 8);
}

export function maskApiKey(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 5)}••••${trimmed.slice(-4)}`;
}

export function resolveProviderKeyInfo(
  input: { id?: string; provider: string; apiKeyEnv?: string },
  configPath?: string,
): { key?: string; source: "vault" | "env" | "none"; masked?: string } {
  const vault = readSecretsVaultSync(configPath);
  const provLower = input.provider.toLowerCase();
  const vaultKey =
    (input.id && vault[input.id]) ||
    vault[provLower] ||
    (input.apiKeyEnv ? vault[input.apiKeyEnv] : undefined);
  if (vaultKey) {
    return { key: vaultKey, source: "vault", masked: maskApiKey(vaultKey) };
  }
  if (input.apiKeyEnv && process.env[input.apiKeyEnv]?.trim()) {
    const val = process.env[input.apiKeyEnv]!.trim();
    return { key: val, source: "env", masked: maskApiKey(val) };
  }
  const defaultEnv = PROVIDER_ENV_MAP[provLower];
  if (defaultEnv && process.env[defaultEnv]?.trim()) {
    const val = process.env[defaultEnv]!.trim();
    return { key: val, source: "env", masked: maskApiKey(val) };
  }
  if (provLower === "google" && process.env.GOOGLE_API_KEY?.trim()) {
    const val = process.env.GOOGLE_API_KEY.trim();
    return { key: val, source: "env", masked: maskApiKey(val) };
  }
  return { source: "none" };
}

export function resolveApiKeyForModel(spec: ModelSpec, configPath?: string): string | undefined {
  if (spec.apiKey && spec.apiKey.trim()) return spec.apiKey.trim();
  const info = resolveProviderKeyInfo(
    { provider: spec.provider, apiKeyEnv: spec.apiKeyEnv },
    configPath,
  );
  return info.key;
}

export function getProviderCatalog(): ProviderCatalogItem[] {
  return Object.entries(PROVIDER_SUGGESTED_MODELS).map(([provider, suggestedModels]) => {
    const defaultApiKeyEnv = PROVIDER_ENV_MAP[provider] ?? `${provider.toUpperCase()}_API_KEY`;
    const keyInfo = resolveProviderKeyInfo({ provider, apiKeyEnv: defaultApiKeyEnv });
    return {
      provider,
      family: inferModelFamily({ provider, model: suggestedModels[0] ?? provider }),
      defaultApiKeyEnv,
      hasApiKey: Boolean(keyInfo.key),
      suggestedModels,
      supportsBaseUrl: true,
    };
  });
}

export const CORE_ROLE_NAMES: CoreRoleName[] = ["lead", "investigator", "adversary", "verifier"];
export const ALL_ROLE_NAMES: RoleName[] = ["lead", "investigator", "adversary", "provisioner", "verifier"];

/**
 * Resolves a role's config cleanly, falling back to `verifier` for `provisioner`
 * when loading legacy 4-role `config.yaml` files or minimal test fixtures.
 */
export function resolveRoleConfig(roles: RolesConfigMap, role: RoleName): RoleConfig {
  if (role === "provisioner") {
    if (roles.provisioner) return roles.provisioner;
    return {
      role: "provisioner",
      model: { ...roles.verifier.model },
      skills: roles.verifier.skills ? [...roles.verifier.skills] : [],
    };
  }
  return roles[role];
}

export function createDefaultSavedConfig(): FlintSavedConfig {
  // Auto-pick sensible defaults based on which API keys are present in env,
  // preferring heterogeneous families across investigator vs adversary when >=2 exist.
  const catalog = getProviderCatalog();
  const configured = catalog.filter((c) => c.hasApiKey);

  const primaryProvider = configured[0]?.provider ?? "anthropic";
  const primaryModel = configured[0]?.suggestedModels[0] ?? "claude-sonnet-4-20250514";

  const secondary = configured.find((c) => c.family !== inferModelFamily({ provider: primaryProvider, model: primaryModel }));
  const advProvider = secondary?.provider ?? (primaryProvider === "anthropic" ? "openai" : "anthropic");
  const advModel = secondary?.suggestedModels[0] ?? (advProvider === "openai" ? "gpt-5" : "claude-sonnet-4-20250514");

  const makeSpec = (provider: string, model: string, thinkingLevel: ModelSpec["thinkingLevel"] = "high"): ModelSpec => ({
    provider,
    model,
    family: inferModelFamily({ provider, model }),
    apiKeyEnv: PROVIDER_ENV_MAP[provider],
    thinkingLevel,
  });

  return {
    budgetUsd: 0,
    wallClockMinutes: 0,
    maxConcurrentAgents: 6,
    childBudgetShare: 0,
    enableDynamicVerification: true,
    staticSandboxMode: "auto",
    skillsDirs: [],
    roles: {
      lead: {
        role: "lead",
        model: makeSpec(primaryProvider, primaryModel, "high"),
        skills: [],
      },
      investigator: {
        role: "investigator",
        model: makeSpec(primaryProvider, primaryModel, "medium"),
        skills: [],
      },
      adversary: {
        role: "adversary",
        model: makeSpec(advProvider, advModel, "high"),
        skills: [],
      },
      provisioner: {
        role: "provisioner",
        model: makeSpec(primaryProvider, primaryModel, "medium"),
        skills: [],
      },
      verifier: {
        role: "verifier",
        model: makeSpec(primaryProvider, primaryModel, "medium"),
        skills: [],
      },
    },
  };
}

export async function loadSavedConfig(configPath = DEFAULT_CONFIG_PATH): Promise<{
  configPath: string;
  config: FlintSavedConfig;
}> {
  const defaults = createDefaultSavedConfig();
  try {
    const raw = await fs.readFile(configPath, "utf8");
    const parsed = YAML.parse(raw) as Partial<FlintSavedConfig> | null;
    if (!parsed || typeof parsed !== "object") {
      return { configPath, config: defaults };
    }
    const verifierRole = mergeRoleConfig(defaults.roles.verifier, parsed.roles?.verifier);
    const provisionerBase: RoleConfig = {
      ...verifierRole,
      role: "provisioner",
      model: { ...verifierRole.model },
      skills: verifierRole.skills ? [...verifierRole.skills] : [],
      customPrompt: undefined,
    };
    const roles: RolesConfigMap = {
      lead: mergeRoleConfig(defaults.roles.lead, parsed.roles?.lead),
      investigator: mergeRoleConfig(defaults.roles.investigator, parsed.roles?.investigator),
      adversary: mergeRoleConfig(defaults.roles.adversary, parsed.roles?.adversary),
      provisioner: mergeRoleConfig(provisionerBase, parsed.roles?.provisioner),
      verifier: verifierRole,
    };
    return {
      configPath,
      config: {
        budgetUsd: typeof parsed.budgetUsd === "number" ? parsed.budgetUsd : defaults.budgetUsd,
        wallClockMinutes: typeof parsed.wallClockMinutes === "number" ? parsed.wallClockMinutes : defaults.wallClockMinutes,
        maxConcurrentAgents: typeof parsed.maxConcurrentAgents === "number" ? parsed.maxConcurrentAgents : defaults.maxConcurrentAgents,
        childBudgetShare: typeof parsed.childBudgetShare === "number" ? parsed.childBudgetShare : defaults.childBudgetShare,
        enableDynamicVerification:
          typeof parsed.enableDynamicVerification === "boolean"
            ? parsed.enableDynamicVerification
            : defaults.enableDynamicVerification,
        staticSandboxMode: parsed.staticSandboxMode ?? defaults.staticSandboxMode,
        skillsDirs: Array.isArray(parsed.skillsDirs) ? parsed.skillsDirs : defaults.skillsDirs,
        disabledSkills: Array.isArray(parsed.disabledSkills)
          ? parsed.disabledSkills.filter((v): v is string => typeof v === "string")
          : [],
        providers: Array.isArray(parsed.providers)
          ? parsed.providers.map(sanitizeProviderProfile)
          : undefined,
        roles,
      },
    };
  } catch {
    return { configPath, config: defaults };
  }
}

function sanitizeProviderProfile(raw: ProviderProfile): ProviderProfile {
  const { apiKey: _dropped, clearStoredApiKey: _dropped2, ...rest } = raw as SaveProviderProfileInput;
  const provider = (rest.provider || "openai-compatible").trim();
  const id = (rest.id || provider).trim();
  return {
    id,
    name: (rest.name || PROVIDER_LABELS[provider.toLowerCase()] || provider).trim(),
    provider,
    api: rest.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions",
    baseUrl: rest.baseUrl?.trim() || undefined,
    apiKeyEnv: (rest.apiKeyEnv ?? PROVIDER_ENV_MAP[provider.toLowerCase()] ?? "").trim(),
    models: Array.isArray(rest.models)
      ? [...new Set(rest.models.map((m) => String(m).trim()).filter(Boolean))]
      : [],
    family: rest.family?.trim() || inferModelFamily({ provider, model: rest.models?.[0] ?? provider }),
    enabled: rest.enabled !== false,
  };
}

export function resolveProviderProfiles(
  config: FlintSavedConfig,
  configPath?: string,
): ProviderProfileWithStatus[] {
  const map = new Map<string, ProviderProfile>();
  if (config.providers && config.providers.length > 0) {
    for (const p of config.providers) {
      const clean = sanitizeProviderProfile(p);
      map.set(clean.id, clean);
    }
  } else {
    // Seed from currently configured roles first, then core preset providers (Cherry Studio style)
    for (const roleCfg of Object.values(config.roles)) {
      if (!roleCfg) continue;
      const spec = roleCfg.model;
      const provKey = spec.provider.toLowerCase();
      const existing = map.get(provKey);
      if (existing) {
        if (spec.model && !existing.models.includes(spec.model)) {
          existing.models = [spec.model, ...existing.models];
        }
      } else {
        const defaults = PROVIDER_SUGGESTED_MODELS[provKey] ?? [];
        const models = [...new Set([spec.model, ...defaults].filter(Boolean))];
        map.set(provKey, {
          id: provKey,
          name: PROVIDER_LABELS[provKey] ?? spec.provider,
          provider: spec.provider,
          api:
            spec.api === "anthropic-messages"
              ? "anthropic-messages"
              : spec.api === "openai-completions"
                ? "openai-completions"
                : provKey === "anthropic"
                  ? "anthropic-messages"
                  : "openai-completions",
          baseUrl: spec.baseUrl ?? PROVIDER_DEFAULT_BASE_URLS[provKey],
          apiKeyEnv: spec.apiKeyEnv ?? PROVIDER_ENV_MAP[provKey] ?? "",
          models,
          family: inferModelFamily(spec),
          enabled: true,
        });
      }
    }
    for (const preset of ["deepseek", "anthropic", "openai", "google", "openrouter", "moonshot", "zhipu", "qwen"]) {
      if (map.has(preset)) continue;
      const keyInfo = resolveProviderKeyInfo({ provider: preset, apiKeyEnv: PROVIDER_ENV_MAP[preset] }, configPath);
      map.set(preset, {
        id: preset,
        name: PROVIDER_LABELS[preset] ?? preset,
        provider: preset,
        api: preset === "anthropic" ? "anthropic-messages" : "openai-completions",
        baseUrl: PROVIDER_DEFAULT_BASE_URLS[preset],
        apiKeyEnv: PROVIDER_ENV_MAP[preset] ?? "",
        models: [...(PROVIDER_SUGGESTED_MODELS[preset] ?? [])],
        family: inferModelFamily({ provider: preset, model: PROVIDER_SUGGESTED_MODELS[preset]?.[0] ?? preset }),
        enabled: Boolean(keyInfo.key),
      });
    }
  }

  const baseDir = configPath ? path.dirname(path.resolve(configPath)) : undefined;
  return [...map.values()].map((profile) => {
    const keyInfo = resolveProviderKeyInfo(profile, configPath);
    const modelIds = new Set(profile.models);
    for (const roleCfg of Object.values(config.roles)) {
      if (!roleCfg) continue;
      const rp = roleCfg.model.provider.toLowerCase();
      if (
        roleCfg.model.model &&
        (rp === profile.id.toLowerCase() || rp === profile.provider.toLowerCase())
      ) {
        modelIds.add(roleCfg.model.model);
      }
    }
    const modelCapabilities: Record<string, ModelThinkingCapabilities> = {};
    for (const modelId of modelIds) {
      const caps = resolveModelCapabilities(
        { provider: profile.provider, model: modelId },
        baseDir,
      );
      modelCapabilities[modelId] = {
        reasoning: caps.reasoning,
        thinkingLevels: caps.thinkingLevels,
        source: caps.source,
      };
    }
    return {
      ...profile,
      hasApiKey: Boolean(keyInfo.key),
      apiKeySource: keyInfo.source,
      apiKeyMasked: keyInfo.masked,
      modelCapabilities,
    };
  });
}

export async function saveProvidersWithSecrets(
  inputs: SaveProviderProfileInput[],
  configPath = DEFAULT_CONFIG_PATH,
  persistConfig?: (next: FlintSavedConfig) => Promise<FlintSavedConfig>,
  baseConfig?: FlintSavedConfig,
): Promise<ProviderProfileWithStatus[]> {
  const config = baseConfig ?? (await loadSavedConfig(configPath)).config;
  const vault = readSecretsVaultSync(configPath);
  let vaultDirty = false;
  const cleanedProfiles: ProviderProfile[] = [];

  for (const item of inputs) {
    const clean = sanitizeProviderProfile(item);
    cleanedProfiles.push(clean);
    if (item.clearStoredApiKey) {
      delete vault[clean.id];
      if (clean.id !== clean.provider.toLowerCase()) delete vault[clean.provider.toLowerCase()];
      vaultDirty = true;
    } else if (typeof item.apiKey === "string" && item.apiKey.trim()) {
      vault[clean.id] = item.apiKey.trim();
      vaultDirty = true;
    }
  }

  if (vaultDirty) {
    await writeSecretsVault(vault, configPath);
  }
  const nextConfig: FlintSavedConfig = { ...config, providers: cleanedProfiles };
  const saved = persistConfig
    ? await persistConfig(nextConfig)
    : await saveConfigToDisk(nextConfig, configPath);
  return resolveProviderProfiles(saved, configPath);
}

function normalizeProviderBaseUrl(provider: string, baseUrl?: string, api?: string): string {
  const trimmed = (baseUrl || "").trim().replace(/\/+$/, "");
  if (trimmed) return trimmed;
  const lower = provider.toLowerCase();
  if (api === "anthropic-messages" && lower === "anthropic") return "https://api.anthropic.com";
  return PROVIDER_DEFAULT_BASE_URLS[lower] ?? "https://api.openai.com/v1";
}

export async function fetchProviderModels(
  req: ProviderFetchModelsRequest,
  configPath = DEFAULT_CONFIG_PATH,
): Promise<ProviderFetchModelsResponse> {
  const key =
    req.apiKey?.trim() ||
    resolveProviderKeyInfo(
      { id: req.providerId, provider: req.provider, apiKeyEnv: req.apiKeyEnv },
      configPath,
    ).key;
  if (!key) {
    return {
      ok: false,
      models: [],
      detail: `未检测到可用密钥（请填写 API Key 或设置环境变量 ${req.apiKeyEnv || PROVIDER_ENV_MAP[req.provider.toLowerCase()] || "API_KEY"}）`,
    };
  }

  const base = normalizeProviderBaseUrl(req.provider, req.baseUrl, req.api);
  const isAnthropic = req.api === "anthropic-messages" || (req.provider.toLowerCase() === "anthropic" && !req.api);
  const candidateUrls = isAnthropic
    ? [`${base}/v1/models`, `${base}/models`]
    : base.endsWith("/v1")
      ? [`${base}/models`]
      : [`${base}/v1/models`, `${base}/models`];

  const headers: Record<string, string> = isAnthropic
    ? { "x-api-key": key, "anthropic-version": "2023-06-01", Accept: "application/json" }
    : { Authorization: `Bearer ${key}`, Accept: "application/json" };

  let lastDetail = "无法拉取模型列表";
  for (const endpoint of candidateUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const res = await fetch(endpoint, { method: "GET", headers, signal: controller.signal });
      const text = await res.text();
      if (!res.ok) {
        lastDetail = `HTTP ${res.status}: ${text.slice(0, 180)}`;
        continue;
      }
      const data = JSON.parse(text) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string; name?: string }> };
      const list = Array.isArray(data.data)
        ? data.data.map((m) => m.id).filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : Array.isArray(data.models)
          ? data.models.map((m) => m.id || m.name).filter((id): id is string => typeof id === "string" && id.trim().length > 0)
          : [];
      const unique = [...new Set(list)].sort();
      return { ok: true, models: unique, detail: `已拉取 ${unique.length} 个模型` };
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, models: [], detail: lastDetail };
}

export async function testProviderConnection(
  req: ProviderTestRequest,
  configPath = DEFAULT_CONFIG_PATH,
): Promise<ProviderTestResponse> {
  const started = Date.now();
  const key =
    req.apiKey?.trim() ||
    resolveProviderKeyInfo(
      { id: req.providerId, provider: req.provider, apiKeyEnv: req.apiKeyEnv },
      configPath,
    ).key;
  if (!key) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      detail: `未检测到 API Key（环境变量 ${req.apiKeyEnv || PROVIDER_ENV_MAP[req.provider.toLowerCase()] || "未设置"} 且本地密钥库未保存）`,
    };
  }
  const base = normalizeProviderBaseUrl(req.provider, req.baseUrl, req.api);
  const isAnthropic = req.api === "anthropic-messages" || (req.provider.toLowerCase() === "anthropic" && !req.api);
  const endpoint = isAnthropic
    ? base.endsWith("/v1")
      ? `${base}/messages`
      : `${base}/v1/messages`
    : base.endsWith("/v1")
      ? `${base}/chat/completions`
      : `${base}/chat/completions`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: isAnthropic
        ? {
            "Content-Type": "application/json",
            "x-api-key": key,
            "anthropic-version": "2023-06-01",
          }
        : {
            "Content-Type": "application/json",
            Authorization: `Bearer ${key}`,
          },
      body: JSON.stringify(
        isAnthropic
          ? {
              model: req.model,
              max_tokens: 32,
              messages: [{ role: "user", content: "ping" }],
            }
          : {
              model: req.model,
              messages: [{ role: "user", content: "ping" }],
            },
      ),
    });
    const latencyMs = Date.now() - started;
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        latencyMs,
        status: res.status,
        detail: `HTTP ${res.status} — ${text.slice(0, 200)}`,
      };
    }
    return {
      ok: true,
      latencyMs,
      status: res.status,
      detail: `连通正常（${req.model} · ${latencyMs}ms）`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function saveConfigToDisk(
  config: FlintSavedConfig,
  configPath = DEFAULT_CONFIG_PATH,
): Promise<FlintSavedConfig> {
  // Never persist plaintext apiKey in config.yaml (roles or providers)
  const sanitized: FlintSavedConfig = {
    ...config,
    disabledSkills: Array.isArray(config.disabledSkills) ? config.disabledSkills : [],
    providers: Array.isArray(config.providers) ? config.providers.map(sanitizeProviderProfile) : config.providers,
    roles: {
      lead: sanitizeRoleForDisk(config.roles.lead),
      investigator: sanitizeRoleForDisk(config.roles.investigator),
      adversary: sanitizeRoleForDisk(config.roles.adversary),
      provisioner: sanitizeRoleForDisk(resolveRoleConfig(config.roles, "provisioner")),
      verifier: sanitizeRoleForDisk(config.roles.verifier),
    },
  };
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, YAML.stringify(sanitized), "utf8");
  return sanitized;
}

export function stripSecretsFromRole(role: RoleConfig): RoleConfig {
  const { apiKey: _dropped, ...safeModel } = role.model;
  return {
    ...role,
    model: {
      ...safeModel,
      family: inferModelFamily(safeModel),
    },
  };
}

export function stripSecretsFromRoles(roles: RolesConfigMap): RolesConfigMap {
  return {
    lead: stripSecretsFromRole(roles.lead),
    investigator: stripSecretsFromRole(roles.investigator),
    adversary: stripSecretsFromRole(roles.adversary),
    provisioner: stripSecretsFromRole(resolveRoleConfig(roles, "provisioner")),
    verifier: stripSecretsFromRole(roles.verifier),
  };
}

function sanitizeRoleForDisk(role: RoleConfig): RoleConfig {
  return stripSecretsFromRole(role);
}

function mergeRoleConfig(base: RoleConfig, override?: Partial<RoleConfig>): RoleConfig {
  if (!override) return { ...base, model: { ...base.model, family: inferModelFamily(base.model) } };
  const overrideModel: Partial<ModelSpec> = override.model ?? {};
  const providerChanged =
    typeof overrideModel.provider === "string" &&
    overrideModel.provider.trim().toLowerCase() !== base.model.provider.trim().toLowerCase();
  const modelChanged =
    typeof overrideModel.model === "string" &&
    overrideModel.model.trim() !== base.model.model.trim();

  // P1-6 FIX: When provider changes, NEVER inherit stale apiKey / apiKeyEnv / baseUrl / api / family!
  const baseModelForMerge: ModelSpec = providerChanged
    ? {
        provider: overrideModel.provider!,
        model: overrideModel.model ?? base.model.model,
        thinkingLevel: base.model.thinkingLevel,
      }
    : { ...base.model };

  const mergedModel: ModelSpec = {
    ...baseModelForMerge,
    ...overrideModel,
  };
  if (modelChanged && !overrideModel.thinkingLevelMap) {
    delete mergedModel.thinkingLevelMap;
  }

  if (providerChanged && !overrideModel.apiKeyEnv) {
    mergedModel.apiKeyEnv = PROVIDER_ENV_MAP[mergedModel.provider.toLowerCase()];
  }

  // Always recompute family when provider or model changed unless override explicitly sets a custom family
  const explicitOverrideFamily = overrideModel.family && overrideModel.family.trim() ? overrideModel.family : undefined;
  mergedModel.family = inferModelFamily({
    provider: mergedModel.provider,
    model: mergedModel.model,
    family: providerChanged || modelChanged ? explicitOverrideFamily : mergedModel.family,
  });

  return {
    role: base.role,
    model: mergedModel,
    skills: override.skills ?? base.skills ?? [],
    customPrompt: override.customPrompt ?? base.customPrompt,
  };
}

export function isSameFamilyAdversary(roles: RolesConfigMap): boolean {
  const invFam = inferModelFamily(roles.investigator.model);
  const advFam = inferModelFamily(roles.adversary.model);
  return invFam === advFam;
}

function applyProviderProfileToRole(role: RoleConfig, providers?: ProviderProfile[]): RoleConfig {
  if (!providers || providers.length === 0) return role;
  const provKey = role.model.provider.toLowerCase();
  const matched =
    providers.find((p) => p.enabled && p.id.toLowerCase() === provKey) ??
    providers.find((p) => p.enabled && p.provider.toLowerCase() === provKey);
  if (!matched) return role;
  return {
    ...role,
    model: {
      ...role.model,
      api: role.model.api ?? matched.api,
      baseUrl: role.model.baseUrl || matched.baseUrl,
      apiKeyEnv: role.model.apiKeyEnv || matched.apiKeyEnv,
      family: inferModelFamily({
        provider: role.model.provider,
        model: role.model.model,
        family: role.model.family || matched.family,
      }),
    },
  };
}

export function buildAuditConfig(
  req: StartRunRequest,
  saved: FlintSavedConfig,
  runId: string,
): AuditConfig {
  const repoPath = path.resolve(req.repoPath);
  const auditDir = req.auditDir
    ? path.resolve(req.auditDir)
    : path.join(DEFAULT_RUNS_DIR, runId);

  const savedProvisioner = resolveRoleConfig(saved.roles, "provisioner");
  const roles: RolesConfigMap = {
    lead: applyProviderProfileToRole(mergeRoleConfig(saved.roles.lead, req.roles?.lead), saved.providers),
    investigator: applyProviderProfileToRole(mergeRoleConfig(saved.roles.investigator, req.roles?.investigator), saved.providers),
    adversary: applyProviderProfileToRole(mergeRoleConfig(saved.roles.adversary, req.roles?.adversary), saved.providers),
    provisioner: applyProviderProfileToRole(mergeRoleConfig(savedProvisioner, req.roles?.provisioner), saved.providers),
    verifier: applyProviderProfileToRole(mergeRoleConfig(saved.roles.verifier, req.roles?.verifier), saved.providers),
  };

  return {
    runId,
    repoPath,
    auditDir,
    budgetUsd: Math.max(0, req.budgetUsd ?? saved.budgetUsd),
    wallClockMinutes: Math.max(0, req.wallClockMinutes ?? saved.wallClockMinutes),
    maxConcurrentAgents: Math.max(1, req.maxConcurrentAgents ?? saved.maxConcurrentAgents),
    childBudgetShare: Math.min(1, Math.max(0, saved.childBudgetShare)),
    roles,
    businessContextPath: req.businessContextPath ? path.resolve(req.businessContextPath) : undefined,
    businessContextText: req.businessContextText,
    skillsDirs: req.skillsDirs ?? saved.skillsDirs,
    enableDynamicVerification: req.enableDynamicVerification ?? saved.enableDynamicVerification,
    freshRound: Boolean(req.freshRound),
    unsafeHostBash: Boolean(req.unsafeHostBash),
    staticSandboxMode: saved.staticSandboxMode,
    dockerPrepareNetwork: "bridge",
    verifyImage: req.verifyImage?.trim() || undefined,
    verifyNetwork: req.verifyNetwork?.trim() || undefined,
    verifyEnv: req.verifyEnv ? { ...req.verifyEnv } : undefined,
    verifyEnvFile: req.verifyEnvFile ? path.resolve(req.verifyEnvFile) : undefined,
    extraRoMounts: req.extraRoMounts?.map((m) => ({
      hostPath: path.resolve(m.hostPath),
      containerPath: m.containerPath,
    })),
    verifySeccompUnconfined: Boolean(req.verifySeccompUnconfined) || undefined,
    verifyMemory: req.verifyMemory?.trim() || undefined,
  };
}

async function checkBinary(cmd: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 5000 });
    return { ok: true, output: (stdout || stderr).trim() };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}

export async function runDoctor(configPath = DEFAULT_CONFIG_PATH): Promise<DoctorReport> {
  const { config } = await loadSavedConfig(configPath);
  const [bwrapVer, bwrapTest, dockerInfo, rgCheck, fdCheck, gitCheck] = await Promise.all([
    checkBinary("bwrap", ["--version"]),
    checkBinary("bwrap", ["--ro-bind", "/", "/", "--unshare-net", "--clearenv", "/bin/true"]),
    checkBinary("docker", ["info", "--format", "{{.ServerVersion}}"]),
    checkBinary("rg", ["--version"]),
    checkBinary("fd", ["--version"]),
    checkBinary("git", ["--version"]),
  ]);

  const bwrapAvailable = bwrapVer.ok && bwrapTest.ok;
  const dockerAvailable = dockerInfo.ok;
  const staticSandboxBackend: DoctorReport["staticSandboxBackend"] = bwrapAvailable
    ? "bwrap"
    : dockerAvailable
      ? "docker"
      : "none";

  let leftoverSnapshots: Array<{ ref: string; size: string }> = [];
  let leftoverCreatedContainers: string[] = [];
  let dockerRootDir = "";
  let dockerOnRotationalDisk = false;
  if (dockerAvailable) {
    const [snapCheck, envImgCheck, containerCheck, rootCheck] = await Promise.all([
      checkBinary("docker", [
        "images",
        "--format",
        "{{.Repository}}:{{.Tag}}\t{{.Size}}",
        "--filter",
        "reference=flint-snap-*",
      ]),
      checkBinary("docker", [
        "images",
        "--format",
        "{{.Repository}}:{{.Tag}}\t{{.Size}}",
        "--filter",
        "reference=flint-env-*",
      ]),
      checkBinary("docker", [
        "ps",
        "-a",
        "--filter",
        "status=created",
        "--filter",
        "name=flint-",
        "--format",
        "{{.Names}}",
      ]),
      checkBinary("docker", ["info", "--format", "{{.DockerRootDir}}"]),
    ]);
    const rawImgLines = [
      ...(snapCheck.ok && snapCheck.output ? snapCheck.output.split(/\r?\n/) : []),
      ...(envImgCheck.ok && envImgCheck.output ? envImgCheck.output.split(/\r?\n/) : []),
    ];
    if (rawImgLines.length > 0) {
      leftoverSnapshots = rawImgLines
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [ref, size] = line.split("\t");
          return { ref: ref ?? "", size: size ?? "" };
        })
        .filter((item) => item.ref && item.ref !== "<none>:<none>");
    }
    if (containerCheck.ok && containerCheck.output) {
      leftoverCreatedContainers = containerCheck.output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
    if (rootCheck.ok && rootCheck.output) {
      dockerRootDir = rootCheck.output.trim();
      const dfCheck = await checkBinary("df", ["--output=source", dockerRootDir]);
      const devPath = dfCheck.ok ? dfCheck.output.split(/\r?\n/)[1]?.trim() : undefined;
      if (devPath && devPath.startsWith("/dev/")) {
        const lsblkCheck = await checkBinary("lsblk", ["-ndo", "ROTA", devPath]);
        if (lsblkCheck.ok && lsblkCheck.output.trim() === "1") {
          dockerOnRotationalDisk = true;
        }
      }
    }
  }

  const hostProxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "";
  const hasLoopbackHostProxy = /^https?:\/\/(?:127(?:\.\d{1,3}){3}|localhost|\[::1\])(?:[:/]|$)/i.test(hostProxyUrl.trim());
  const hasPublicBuildMirror = Boolean(
    process.env.GOPROXY?.trim() || process.env.PIP_INDEX_URL?.trim() || process.env.NPM_CONFIG_REGISTRY?.trim(),
  );

  const configuredProviders = ALL_ROLE_NAMES.map((role) => {
    const spec = resolveRoleConfig(config.roles, role).model;
    return {
      role,
      provider: spec.provider,
      model: spec.model,
      family: inferModelFamily(spec),
      hasApiKey: Boolean(resolveApiKeyForModel(spec, configPath)),
    };
  });

  const invFam = inferModelFamily(config.roles.investigator.model);
  const advFam = inferModelFamily(config.roles.adversary.model);
  const heterogeneousReady = invFam !== advFam;

  const checks: DoctorCheck[] = [
    {
      name: "Static Sandbox (bwrap)",
      status: bwrapAvailable ? "ok" : dockerAvailable ? "warn" : "error",
      detail: bwrapAvailable
        ? `${bwrapVer.output} — userns + --unshare-net + --clearenv verified`
        : bwrapVer.ok
          ? `bwrap installed (${bwrapVer.output}) but user namespace probe failed; will fall back to Docker`
          : "bwrap not installed",
      remediation: bwrapAvailable
        ? undefined
        : "Install bubblewrap (`sudo apt install bubblewrap`) or ensure Docker daemon is accessible.",
    },
    {
      name: "Dynamic Verification Sandbox (Docker)",
      status: dockerAvailable ? "ok" : "warn",
      detail: dockerAvailable
        ? `Docker daemon ${dockerInfo.output} reachable`
        : "Docker daemon unavailable — Verifier dynamic PoC execution will be unavailable",
      remediation: dockerAvailable ? undefined : "Start Docker daemon and verify `docker info` succeeds.",
    },
    ...(dockerAvailable
      ? [
          {
            name: "Docker Snapshot & Container Hygiene",
            status:
              leftoverSnapshots.length > 0 || leftoverCreatedContainers.length > 0
                ? ("warn" as const)
                : ("ok" as const),
            detail: [
              leftoverSnapshots.length > 0
                ? `${leftoverSnapshots.length} flint-snap-* image(s) (${leftoverSnapshots
                    .slice(0, 3)
                    .map((s) => `${s.ref} ${s.size}`.trim())
                    .join(", ")}${leftoverSnapshots.length > 3 ? ", …" : ""})`
                : "0 leftover flint-snap-* images",
              leftoverCreatedContainers.length > 0
                ? `${leftoverCreatedContainers.length} orphaned Created flint-* container(s)`
                : "0 orphaned Created flint-* containers",
              ...(dockerRootDir
                ? [`data-root=${dockerRootDir}${dockerOnRotationalDisk ? " (HDD/ROTA=1 — host commit serializer active)" : ""}`]
                : []),
            ].join("; "),
            remediation:
              leftoverSnapshots.length > 0 || leftoverCreatedContainers.length > 0
                ? "When no audit is live, reclaim leftovers with: docker ps -aq --filter status=created --filter name=flint- | xargs -r docker rm -f && docker images -q --filter reference='flint-snap-*' | xargs -r docker rmi -f"
                : undefined,
          },
        ]
      : []),
    ...(dockerAvailable && hasLoopbackHostProxy && !hasPublicBuildMirror
      ? [
          {
            name: "Container Build Mirror / Proxy Reachability",
            status: "warn" as const,
            detail: `Host uses loopback proxy (${hostProxyUrl.trim()}) which is stripped inside \`--network bridge\` build containers for host isolation, and no public GOPROXY/PIP_INDEX_URL/NPM_CONFIG_REGISTRY mirror is configured.`,
            remediation:
              "For Go/Python/Node repos that cannot reach upstream registries directly, export public mirrors before starting Flint (e.g. `export GOPROXY=https://goproxy.cn,direct`).",
          },
        ]
      : []),
    {
      name: "Search & VCS Utilities (rg / fd / git)",
      status: rgCheck.ok && gitCheck.ok ? "ok" : "warn",
      detail: `rg=${rgCheck.ok ? "ok" : "missing"}, fd=${fdCheck.ok ? "ok" : "missing"}, git=${gitCheck.ok ? "ok" : "missing"}`,
      remediation: rgCheck.ok ? undefined : "Install ripgrep (`rg`) for optimal code search.",
    },
    {
      name: "Heterogeneous Adversary Routing",
      status: heterogeneousReady ? "ok" : "warn",
      detail: heterogeneousReady
        ? `Investigator (${invFam}) ≠ Adversary (${advFam}) — cross-family falsification active`
        : `Same-family falsification (${invFam} === ${advFam}) — will emit same-family warning`,
      remediation: heterogeneousReady
        ? undefined
        : "Configure a different model family for Adversary in Flint Config to eliminate shared blind spots.",
    },
    {
      name: "Model API Credentials",
      status: configuredProviders.every((p) => p.hasApiKey)
        ? "ok"
        : configuredProviders.some((p) => p.hasApiKey)
          ? "warn"
          : "error",
      detail: configuredProviders
        .map((p) => `${p.role}:${p.provider}/${p.model}(${p.hasApiKey ? "key ok" : "missing key"})`)
        .join(", "),
      remediation: configuredProviders.every((p) => p.hasApiKey)
        ? undefined
        : "Export the required provider API keys (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY) or set them in Settings.",
    },
  ];

  return {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    staticSandboxBackend,
    dockerAvailable,
    bwrapAvailable,
    rgAvailable: rgCheck.ok,
    fdAvailable: fdCheck.ok,
    gitAvailable: gitCheck.ok,
    heterogeneousReady,
    configuredProviders,
    checks,
  };
}
