import type { ModelSpec } from "../types/domain";

/**
 * Client mirror of the backend `inferModelFamily` heuristic
 * (`src/config.ts`) so the UI can show heterogeneity before saving.
 */
export function inferModelFamily(spec: Pick<ModelSpec, "provider" | "model" | "family">): string {
  if (spec.family && spec.family.trim()) return spec.family.trim().toLowerCase();
  const combined = `${spec.provider}/${spec.model}`.toLowerCase();
  if (combined.includes("claude") || combined.includes("anthropic")) return "anthropic";
  if (
    combined.includes("gpt") ||
    combined.includes("codex") ||
    combined.includes("o1") ||
    combined.includes("o3") ||
    combined.includes("o4") ||
    combined.includes("openai")
  ) {
    return "openai";
  }
  if (combined.includes("gemini") || combined.includes("google")) return "google";
  if (combined.includes("deepseek")) return "deepseek";
  if (combined.includes("qwen") || combined.includes("dashscope")) return "qwen";
  if (combined.includes("glm") || combined.includes("zhipu")) return "glm";
  if (combined.includes("kimi") || combined.includes("moonshot")) return "kimi";
  if (combined.includes("minimax")) return "minimax";
  if (combined.includes("llama") || combined.includes("meta")) return "llama";
  if (combined.includes("mistral") || combined.includes("codestral")) return "mistral";
  if (combined.includes("grok") || combined.includes("xai")) return "xai";
  return spec.provider.toLowerCase();
}

export function isSameFamilyAdversary(investigator: ModelSpec, adversary: ModelSpec): boolean {
  return inferModelFamily(investigator) === inferModelFamily(adversary);
}
