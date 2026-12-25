import {
  clampThinkingLevel as piClampThinkingLevel,
  getModels,
  getProviders,
  getSupportedThinkingLevels,
  type Api,
  type Model,
} from "@mariozechner/pi-ai";
import type { ModelThinkingCapabilities } from "./api/contract.js";
import { resolveModelPricing } from "./pricing.js";
import type { ModelSpec, ThinkingLevel } from "./types.js";

export const ALL_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

const PI_PROVIDER_ALIASES: Record<string, string[]> = {
  anthropic: ["anthropic"],
  openai: ["openai"],
  google: ["google"],
  deepseek: ["deepseek"],
  openrouter: ["openrouter"],
  moonshot: ["moonshotai", "moonshotai-cn", "kimi-coding"],
  kimi: ["kimi-coding", "moonshotai", "moonshotai-cn"],
  zhipu: ["zai"],
  glm: ["zai"],
  minimax: ["minimax", "minimax-cn"],
  xai: ["xai"],
  mistral: ["mistral"],
  groq: ["groq"],
};

/**
 * Official canonical providers are searched BEFORE aggregator gateways (`github-copilot`,
 * `openrouter`, `azure-openai-responses`) when resolving custom proxy/relay model IDs,
 * so native per-model `thinkingLevelMap` & `compat` rules take precedence.
 */
const CANONICAL_PI_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "xai",
  "minimax",
  "moonshotai",
  "kimi-coding",
  "zai",
  "mistral",
  "groq",
  "openrouter",
];

function stripProviderPrefix(modelId: string): string {
  const idx = modelId.indexOf("/");
  return idx >= 0 ? modelId.slice(idx + 1) : modelId;
}

function findModelInPiProvider(piProvider: string, modelId: string): Model<Api> | undefined {
  let models: Model<Api>[];
  try {
    models = getModels(piProvider as Parameters<typeof getModels>[0]) as Model<Api>[];
  } catch {
    return undefined;
  }
  if (!models || models.length === 0) return undefined;

  const exact = models.find((m) => m.id === modelId);
  if (exact) return exact;

  const lower = modelId.toLowerCase();
  const bare = stripProviderPrefix(lower);

  const ci = models.find((m) => {
    const idLower = m.id.toLowerCase();
    return idLower === lower || idLower === bare || stripProviderPrefix(idLower) === bare;
  });
  if (ci) return ci;

  // Match dated snapshots (e.g. `claude-opus-4-6-20260101` -> `claude-opus-4-6`) only against exact base IDs
  const undate = bare.replace(/-\d{4}-?\d{2}-?\d{2}$/, "");
  if (undate !== bare) {
    return models.find((m) => {
      const idBare = stripProviderPrefix(m.id.toLowerCase());
      return idBare === undate;
    });
  }

  return undefined;
}

/**
 * Resolves a canonical `@mariozechner/pi-ai` built-in model entry for both official providers
 * and custom OpenAI/Anthropic-compatible proxies (where `spec.provider` may be a user-defined ID).
 */
export function findPiBuiltinModel(provider: string, modelId: string): Model<Api> | undefined {
  const trimmedModel = modelId.trim();
  if (!trimmedModel) return undefined;
  const pLower = provider.trim().toLowerCase();
  const available = new Set<string>(getProviders() as string[]);

  // 1. Direct provider match (exact + aliases)
  const directCandidates = [pLower, ...(PI_PROVIDER_ALIASES[pLower] ?? [])];
  for (const candidate of directCandidates) {
    if (!available.has(candidate)) continue;
    const hit = findModelInPiProvider(candidate, trimmedModel);
    if (hit) return hit;
  }

  // 2. Explicit vendor prefix inside model ID (e.g. `anthropic/claude-opus-4-6` on a custom relay)
  if (trimmedModel.includes("/")) {
    const [prefix] = trimmedModel.toLowerCase().split("/");
    for (const candidate of [prefix, ...(PI_PROVIDER_ALIASES[prefix] ?? [])]) {
      if (!available.has(candidate)) continue;
      const hit = findModelInPiProvider(candidate, trimmedModel);
      if (hit) return hit;
    }
  }

  // 3. Canonical official providers first (preserves native thinkingLevelMap & compat on custom relays)
  for (const candidate of CANONICAL_PI_PROVIDERS) {
    if (!available.has(candidate)) continue;
    const hit = findModelInPiProvider(candidate, trimmedModel);
    if (hit) return hit;
  }

  return undefined;
}

export interface ResolvedModelCapabilities extends ModelThinkingCapabilities {
  builtin?: Model<Api>;
  thinkingLevelMap?: Model<Api>["thinkingLevelMap"];
  compat?: Model<Api>["compat"];
}

/**
 * Three-tier model thinking capability resolver (zero hardcoded UI guesses):
 * 1. `@mariozechner/pi-ai` native `getSupportedThinkingLevels(model)` (969 models across 31 providers)
 * 2. Synced `models.dev` catalog `reasoning: boolean` fallback
 * 3. Honest unknown (`reasoning: "unknown"`, full 6 levels passthrough so unlisted custom/proxy models are never castrated)
 */
export function resolveModelCapabilities(
  spec: Pick<ModelSpec, "provider" | "model">,
  baseDir?: string,
): ResolvedModelCapabilities {
  const builtin = findPiBuiltinModel(spec.provider, spec.model);
  if (builtin) {
    const levels = getSupportedThinkingLevels(builtin) as ThinkingLevel[];
    return {
      reasoning: builtin.reasoning,
      thinkingLevels: levels.length > 0 ? levels : ["off"],
      source: "pi",
      builtin,
      thinkingLevelMap: builtin.thinkingLevelMap,
      compat: builtin.compat,
    };
  }

  const pricing = resolveModelPricing(
    { provider: spec.provider, model: spec.model },
    undefined,
    new Date(),
    baseDir,
  );
  if (typeof pricing.reasoning === "boolean") {
    return {
      reasoning: pricing.reasoning,
      thinkingLevels: pricing.reasoning ? [...ALL_THINKING_LEVELS] : ["off"],
      source: "models.dev",
    };
  }

  return {
    reasoning: "unknown",
    thinkingLevels: [...ALL_THINKING_LEVELS],
    source: "unknown",
  };
}

/**
 * Clamps a requested thinking level to the nearest supported level using Pi SDK's exact preference order:
 * if unsupported, prefers nearest higher supported level, then nearest lower supported level.
 */
export function clampThinkingLevelToSupported(
  supported: readonly ThinkingLevel[],
  level: ThinkingLevel,
): ThinkingLevel {
  if (supported.length === 0) return "off";
  if (supported.includes(level)) return level;
  const idx = ALL_THINKING_LEVELS.indexOf(level);
  if (idx < 0) return supported[0] ?? "off";
  for (let i = idx; i < ALL_THINKING_LEVELS.length; i += 1) {
    const candidate = ALL_THINKING_LEVELS[i];
    if (supported.includes(candidate)) return candidate;
  }
  for (let i = idx - 1; i >= 0; i -= 1) {
    const candidate = ALL_THINKING_LEVELS[i];
    if (supported.includes(candidate)) return candidate;
  }
  return supported[0] ?? "off";
}

export { piClampThinkingLevel };
