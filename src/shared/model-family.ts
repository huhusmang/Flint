export interface ModelFamilyInput {
  provider: string;
  model: string;
  family?: string;
}

const GENERIC_GATEWAY_FAMILIES = new Set([
  "openai",
  "openai-compatible",
  "openrouter",
  "custom",
  "unknown",
]);

/**
 * Pure, zero-dependency single source of truth for model family inference shared
 * by backend (`src/config.ts`) and web frontend (`web/src/lib/family.ts`) —
 * the minimal seed for V2 `packages/protocol`.
 *
 * Precedence:
 * 1. Explicit model identifier inside `spec.model` (so gateway models like
 *    `openai-compatible/deepseek-r1` or `openrouter/anthropic/claude-opus-4`
 *    always resolve to their true model family even if a gateway-level `family`
 *    like `"openai"` was attached).
 * 2. Non-generic explicit `spec.family`.
 * 3. Provider identity fallback (excluding generic `openai-compatible`).
 */
export function inferModelFamilyFromModelName(modelRaw: string): string | undefined {
  const model = modelRaw.toLowerCase();
  if (model.includes("claude") || model.includes("anthropic")) return "anthropic";
  if (model.includes("deepseek")) return "deepseek";
  if (model.includes("qwen")) return "qwen";
  if (model.includes("glm")) return "glm";
  if (model.includes("kimi")) return "kimi";
  if (model.includes("minimax")) return "minimax";
  if (model.includes("gemini")) return "google";
  if (model.includes("llama")) return "llama";
  if (model.includes("mistral") || model.includes("codestral")) return "mistral";
  if (model.includes("grok")) return "xai";
  if (model.includes("step-") || model.includes("stepfun")) return "stepfun";
  if (model.includes("gpt") || model.includes("codex") || /(?:^|[/:_-])o[134](?:$|[-._])/.test(model)) {
    return "openai";
  }
  return undefined;
}

export function inferModelFamily(spec: ModelFamilyInput): string {
  const fromModel = inferModelFamilyFromModelName(spec.model || "");
  const explicit = spec.family?.trim().toLowerCase();

  // If the model name unambiguously identifies a non-generic model family, honor it over
  // generic gateway labels (e.g. `provider="openai-compatible", family="openai", model="step-5"` -> "stepfun").
  if (fromModel) {
    if (!explicit || GENERIC_GATEWAY_FAMILIES.has(explicit) || explicit === fromModel) {
      return fromModel;
    }
    return explicit;
  }

  if (explicit) return explicit;

  const provider = (spec.provider || "").toLowerCase();
  if (provider.includes("anthropic")) return "anthropic";
  if (provider === "openai") return "openai";
  if (provider.includes("google") || provider.includes("gemini")) return "google";
  if (provider.includes("deepseek")) return "deepseek";
  if (provider.includes("qwen") || provider.includes("dashscope")) return "qwen";
  if (provider.includes("zhipu") || provider.includes("glm")) return "glm";
  if (provider.includes("moonshot") || provider.includes("kimi")) return "kimi";
  if (provider.includes("minimax")) return "minimax";
  if (provider.includes("meta")) return "llama";
  if (provider.includes("mistral")) return "mistral";
  if (provider.includes("xai")) return "xai";
  return provider || "unknown";
}

export function isSameFamilyPair(a: ModelFamilyInput, b: ModelFamilyInput): boolean {
  return inferModelFamily(a) === inferModelFamily(b);
}
