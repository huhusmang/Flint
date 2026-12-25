import type { ModelThinkingCapabilities, ProviderProfileWithStatus } from "../types/contract";
import type { ThinkingLevel } from "../types/domain";

export const ALL_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

export const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
};

export interface ThinkingSupport {
  levels: ThinkingLevel[];
  reasoning: boolean | "unknown";
  source: ModelThinkingCapabilities["source"];
  /** True when the model is verified non-reasoning (only supports `off`). */
  unsupported: boolean;
}

function lookupCapabilityInMap(
  map: Record<string, ModelThinkingCapabilities> | undefined,
  modelId: string,
): ModelThinkingCapabilities | undefined {
  if (!map || !modelId) return undefined;
  if (map[modelId]) return map[modelId];
  const lower = modelId.toLowerCase();
  for (const [key, value] of Object.entries(map)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/**
 * Resolves the exact supported thinking levels for `(providerKey, modelId)` from backend
 * capability descriptors (`/api/providers`), with honest passthrough fallback for unknown models.
 */
export function resolveThinkingSupport(
  providers: readonly ProviderProfileWithStatus[],
  providerKey: string | undefined,
  modelId: string | undefined,
): ThinkingSupport {
  const cleanModel = modelId?.trim() ?? "";
  if (!cleanModel) {
    return {
      levels: [...ALL_THINKING_LEVELS],
      reasoning: "unknown",
      source: "unknown",
      unsupported: false,
    };
  }

  const pLower = providerKey?.trim().toLowerCase() ?? "";
  const matchedProfile = pLower
    ? (providers.find((p) => p.id.toLowerCase() === pLower) ??
        providers.find((p) => p.provider.toLowerCase() === pLower))
    : undefined;

  let cap = lookupCapabilityInMap(matchedProfile?.modelCapabilities, cleanModel);
  if (!cap) {
    for (const profile of providers) {
      cap = lookupCapabilityInMap(profile.modelCapabilities, cleanModel);
      if (cap) break;
    }
  }

  if (cap && cap.thinkingLevels.length > 0) {
    const levels = cap.thinkingLevels;
    return {
      levels,
      reasoning: cap.reasoning,
      source: cap.source,
      unsupported: levels.length === 1 && levels[0] === "off",
    };
  }

  return {
    levels: [...ALL_THINKING_LEVELS],
    reasoning: "unknown",
    source: "unknown",
    unsupported: false,
  };
}

/**
 * Mirrors Pi SDK's `clampThinkingLevel`: if the requested level isn't supported by the model,
 * picks the nearest higher supported level, then nearest lower supported level.
 */
export function clampThinkingLevel(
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
