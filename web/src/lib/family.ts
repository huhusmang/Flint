import type { ModelSpec } from "../types/domain";
import { inferModelFamily as sharedInferModelFamily } from "../../../src/shared/model-family.ts";

/**
 * Single source of truth for model family inference shared with backend (`src/shared/model-family.ts`)
 * so UI heterogeneity indicators and backend same-family warnings never drift.
 */
export function inferModelFamily(spec: Pick<ModelSpec, "provider" | "model" | "family">): string {
  return sharedInferModelFamily(spec);
}

export function isSameFamilyAdversary(investigator: ModelSpec, adversary: ModelSpec): boolean {
  return inferModelFamily(investigator) === inferModelFamily(adversary);
}
