import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { resolveFlintHome } from "./config.js";
import type { ModelSpec } from "./types.js";

/**
 * Dynamic LLM Token Pricing & Catalog Engine
 * Modeled after `yetone/magpie` + `models.dev/api.json` + `LobeHub/New-API`:
 * 1. Explicit user override (`ModelSpec.costPer1M*`) always wins.
 * 2. Synced `models.dev` catalog cached locally at `~/.flint/models-catalog.json` (24h TTL, manual sync API).
 *    Supports 330+ providers, cache_read/cache_write, `context_over_200k` long-context tiers,
 *    and provider-aware DeepSeek Peak/Off-Peak UTC time-of-day billing (2x during Mon–Fri 01–04 / 06–10 UTC).
 * 3. `@mariozechner/pi-ai` built-in cost fallback + minimal offline seed before first sync.
 * 4. Honest unknown (`known: false`) — NEVER fabricates rates or silently prints "$0.00".
 */

export const MODELS_DEV_API_URL = "https://models.dev/api.json";
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

export interface RateCard {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  contextOver200k?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: boolean;
}

export interface PersistedModelsCatalog {
  version: 1;
  sourceUrl: string;
  syncedAt: string;
  providerCount: number;
  modelCount: number;
  /** providerId -> modelId -> RateCard */
  providers: Record<string, Record<string, RateCard>>;
}

export interface ModelUnitPricing {
  /** USD per 1,000,000 uncached input tokens. */
  input: number;
  /** USD per 1,000,000 output tokens (including reasoning tokens). */
  output: number;
  /** USD per 1,000,000 cached input read tokens. */
  cacheRead: number;
  /** USD per 1,000,000 cache creation write tokens. */
  cacheWrite: number;
  contextOver200k?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  /** False when no verified pricing exists (UI must display "未定价", never "$0.00"). */
  known: boolean;
  source: "user" | "models.dev" | "pi" | "seed" | "unknown";
  tier?: "peak" | "off-peak";
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: boolean;
}

export interface PricingCatalogStatus {
  cached: boolean;
  syncedAt: string | null;
  providerCount: number;
  modelCount: number;
  sourceUrl: string;
  stale: boolean;
}

/** Provider alias mapping between Flint config names and `models.dev` provider keys. */
const PROVIDER_ALIASES: Record<string, string[]> = {
  deepseek: ["deepseek"],
  anthropic: ["anthropic"],
  openai: ["openai"],
  google: ["google"],
  openrouter: ["openrouter"],
  moonshot: ["moonshotai", "moonshotai-cn", "kimi-for-coding"],
  kimi: ["moonshotai", "moonshotai-cn", "kimi-for-coding"],
  zhipu: ["zhipuai", "zai", "zhipuai-coding-plan"],
  glm: ["zhipuai", "zai"],
  qwen: ["alibaba", "alibaba-cn"],
  dashscope: ["alibaba", "alibaba-cn"],
  minimax: ["minimax", "minimax-cn"],
  xai: ["xai"],
  mistral: ["mistral"],
  groq: ["groq"],
};

/**
 * Minimal offline seed strictly for cold air-gapped startups BEFORE `~/.flint/models-catalog.json`
 * has ever been synced from `models.dev`. Matches `models.dev` off-peak base rates.
 */
const OFFLINE_SEED_RATES: Array<{ match: RegExp; rate: RateCard }> = [
  { match: /^deepseek-(?:v4(?:\.\d+)?-)?flash(?:-|$)/i, rate: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 } },
  { match: /^deepseek-(?:v4(?:\.\d+)?-)?pro(?:-|$)/i, rate: { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0 } },
  { match: /^deepseek-(?:chat|v3(?:\.\d+)?)(?:-|$)/i, rate: { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 } },
  { match: /^deepseek-(?:reasoner|r1)(?:-|$)/i, rate: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 } },
];

/**
 * DeepSeek direct API peak hours: Mon–Fri 01:00–04:00 & 06:00–10:00 UTC (2x off-peak base rate).
 * `models.dev` stores DeepSeek's off-peak base rate ($0.15/$0.60/$0.003 and $0.66/$1.98/$0.022).
 */
export function isDeepSeekPeakUtc(now: Date = new Date()): boolean {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = now.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

function isDeepSeekDirectV4(provider: string, modelId: string): boolean {
  const p = provider.toLowerCase();
  if (p !== "deepseek" && !p.startsWith("deepseek")) return false;
  const m = stripProviderPrefix(modelId).toLowerCase();
  return /^deepseek-(?:v4(?:\.\d+)?-)?(?:flash|pro)(?:-|$)/.test(m);
}

function stripProviderPrefix(modelId: string): string {
  const trimmed = modelId.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function getCatalogFilePath(baseDir = resolveFlintHome()): string {
  return path.join(baseDir, "models-catalog.json");
}

let cachedCatalog: PersistedModelsCatalog | null = null;
let cachedCatalogPath: string | null = null;
let cachedCatalogMtimeMs = 0;
let inflightSync: Promise<PricingCatalogStatus> | null = null;

function loadCatalogSync(baseDir = resolveFlintHome()): PersistedModelsCatalog | null {
  const filePath = getCatalogFilePath(baseDir);
  try {
    const stat = fs.statSync(filePath);
    if (
      cachedCatalog &&
      cachedCatalogPath === filePath &&
      cachedCatalogMtimeMs === stat.mtimeMs
    ) {
      return cachedCatalog;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as PersistedModelsCatalog;
    if (parsed?.version === 1 && parsed.providers && typeof parsed.providers === "object") {
      cachedCatalog = parsed;
      cachedCatalogPath = filePath;
      cachedCatalogMtimeMs = stat.mtimeMs;
      return parsed;
    }
  } catch {
    // Missing or unreadable cache — degrade gracefully
  }
  return null;
}

export function clearPricingCatalogCache(): void {
  cachedCatalog = null;
  cachedCatalogPath = null;
  cachedCatalogMtimeMs = 0;
}

export function getPricingCatalogStatus(baseDir = resolveFlintHome()): PricingCatalogStatus {
  const cat = loadCatalogSync(baseDir);
  if (!cat) {
    return {
      cached: false,
      syncedAt: null,
      providerCount: 0,
      modelCount: 0,
      sourceUrl: MODELS_DEV_API_URL,
      stale: true,
    };
  }
  const ageMs = Date.now() - (Date.parse(cat.syncedAt) || 0);
  return {
    cached: true,
    syncedAt: cat.syncedAt,
    providerCount: cat.providerCount,
    modelCount: cat.modelCount,
    sourceUrl: cat.sourceUrl || MODELS_DEV_API_URL,
    stale: ageMs > CATALOG_TTL_MS,
  };
}

/**
 * Triggers a non-blocking background sync if the local `models.dev` cache is missing or >24h old.
 * Never throws or blocks audit startup (respects offline environments).
 */
export function ensureModelsCatalogFreshInBackground(baseDir = resolveFlintHome()): void {
  const status = getPricingCatalogStatus(baseDir);
  if (!status.stale || inflightSync) return;
  void syncModelsCatalog({ baseDir }).catch(() => {
    // Offline or network restricted — silently keep existing cache / fallbacks
  });
}

function parseRateCard(rawModel: unknown): RateCard | null {
  if (!rawModel || typeof rawModel !== "object") return null;
  const m = rawModel as Record<string, unknown>;
  const cost = m.cost as Record<string, unknown> | undefined;
  if (!cost || typeof cost !== "object") return null;

  const input = Number(cost.input ?? 0);
  const output = Number(cost.output ?? 0);
  if (!Number.isFinite(input) || !Number.isFinite(output) || (input <= 0 && output <= 0)) {
    return null;
  }
  const cacheRead = Math.max(0, Number(cost.cache_read ?? 0) || 0);
  const cacheWrite = Math.max(0, Number(cost.cache_write ?? 0) || 0);

  const card: RateCard = { input, output, cacheRead, cacheWrite };
  const over200 = cost.context_over_200k as Record<string, unknown> | undefined;
  if (over200 && typeof over200 === "object") {
    const oi = Number(over200.input ?? 0);
    const oo = Number(over200.output ?? 0);
    if (Number.isFinite(oi) && Number.isFinite(oo) && (oi > 0 || oo > 0)) {
      card.contextOver200k = {
        input: oi,
        output: oo,
        cacheRead: Math.max(0, Number(over200.cache_read ?? cacheRead) || 0),
        cacheWrite: Math.max(0, Number(over200.cache_write ?? cacheWrite) || 0),
      };
    }
  }
  const limit = m.limit as Record<string, unknown> | undefined;
  if (limit && typeof limit === "object") {
    if (typeof limit.context === "number" && limit.context > 0) card.contextWindow = limit.context;
    if (typeof limit.output === "number" && limit.output > 0) card.maxOutput = limit.output;
  }
  if (typeof m.reasoning === "boolean") {
    card.reasoning = m.reasoning;
  }
  return card;
}

/**
 * Downloads `https://models.dev/api.json`, compacts its pricing cards, and atomically writes
 * `~/.flint/models-catalog.json`. Deduplicates concurrent sync calls.
 */
export async function syncModelsCatalog(opts: {
  baseDir?: string;
  url?: string;
  timeoutMs?: number;
} = {}): Promise<PricingCatalogStatus> {
  if (inflightSync) return inflightSync;

  const run = (async (): Promise<PricingCatalogStatus> => {
    const baseDir = opts.baseDir ?? resolveFlintHome();
    const url = opts.url ?? MODELS_DEV_API_URL;
    const timeoutMs = opts.timeoutMs ?? 12_000;

    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "flint-audit/0.1.0" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`models.dev sync HTTP ${res.status} ${res.statusText}`);
    }
    const raw = (await res.json()) as Record<string, { models?: Record<string, unknown> }>;
    const providers: Record<string, Record<string, RateCard>> = {};
    let providerCount = 0;
    let modelCount = 0;

    for (const [providerId, pObj] of Object.entries(raw)) {
      if (!pObj || typeof pObj !== "object" || !pObj.models || typeof pObj.models !== "object") {
        continue;
      }
      const modelsMap: Record<string, RateCard> = {};
      for (const [modelId, mObj] of Object.entries(pObj.models)) {
        const card = parseRateCard(mObj);
        if (card) {
          modelsMap[modelId] = card;
          modelCount += 1;
        }
      }
      if (Object.keys(modelsMap).length > 0) {
        providers[providerId.toLowerCase()] = modelsMap;
        providerCount += 1;
      }
    }

    const catalog: PersistedModelsCatalog = {
      version: 1,
      sourceUrl: url,
      syncedAt: new Date().toISOString(),
      providerCount,
      modelCount,
      providers,
    };

    const filePath = getCatalogFilePath(baseDir);
    await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    await fsPromises.writeFile(tmpPath, JSON.stringify(catalog), "utf8");
    await fsPromises.rename(tmpPath, filePath);

    clearPricingCatalogCache();
    loadCatalogSync(baseDir);

    return {
      cached: true,
      syncedAt: catalog.syncedAt,
      providerCount,
      modelCount,
      sourceUrl: url,
      stale: false,
    };
  })();

  inflightSync = run.finally(() => {
    inflightSync = null;
  });
  return inflightSync;
}

function lookupInModelsMap(models: Record<string, RateCard>, rawModel: string): RateCard | undefined {
  if (models[rawModel]) return models[rawModel];
  const lower = rawModel.toLowerCase();
  const bare = stripProviderPrefix(lower);

  for (const [id, card] of Object.entries(models)) {
    const idLower = id.toLowerCase();
    if (idLower === lower || idLower === bare || stripProviderPrefix(idLower) === bare) {
      return card;
    }
  }

  // Strip trailing dated version suffix like `-20250514` or `-2025-05-14`
  const undate = bare.replace(/-\d{4}-?\d{2}-?\d{2}$/, "");
  if (undate !== bare) {
    for (const [id, card] of Object.entries(models)) {
      const idBare = stripProviderPrefix(id.toLowerCase());
      if (idBare === undate || idBare.replace(/-\d{4}-?\d{2}-?\d{2}$/, "") === undate) {
        return card;
      }
    }
  }

  return undefined;
}

function lookupInCatalog(
  catalog: PersistedModelsCatalog,
  provider: string,
  modelId: string,
): RateCard | undefined {
  const pLower = provider.toLowerCase();
  const candidates = [pLower, ...(PROVIDER_ALIASES[pLower] ?? [])];

  // 1. Direct provider match (exact + aliases)
  for (const key of candidates) {
    const models = catalog.providers[key];
    if (!models) continue;
    const found = lookupInModelsMap(models, modelId);
    if (found) return found;
  }

  // 2. If model includes an explicit provider prefix (e.g. OpenRouter `anthropic/claude-sonnet-4`)
  if (modelId.includes("/")) {
    const [prefix] = modelId.toLowerCase().split("/");
    const prefixCandidates = [prefix, ...(PROVIDER_ALIASES[prefix] ?? [])];
    for (const key of prefixCandidates) {
      const models = catalog.providers[key];
      if (!models) continue;
      const found = lookupInModelsMap(models, modelId);
      if (found) return found;
    }
  }

  // 3. Cross-provider fallback for `openai-compatible` / New-API / custom gateway IDs
  const preferredOrder = [
    "deepseek",
    "anthropic",
    "openai",
    "google",
    "moonshotai",
    "zhipuai",
    "alibaba",
    "minimax",
    "openrouter",
  ];
  for (const key of preferredOrder) {
    const models = catalog.providers[key];
    if (!models) continue;
    const found = lookupInModelsMap(models, modelId);
    if (found) return found;
  }

  return undefined;
}

function applyDeepSeekTodIfNeeded(
  provider: string,
  modelId: string,
  card: RateCard,
  source: ModelUnitPricing["source"],
  now: Date,
): ModelUnitPricing {
  if (isDeepSeekDirectV4(provider, modelId)) {
    const peak = isDeepSeekPeakUtc(now);
    const mult = peak ? 2 : 1;
    return {
      input: card.input * mult,
      output: card.output * mult,
      cacheRead: card.cacheRead * mult,
      cacheWrite: card.cacheWrite * mult,
      known: true,
      source,
      tier: peak ? "peak" : "off-peak",
      contextWindow: card.contextWindow,
      maxOutput: card.maxOutput,
      reasoning: card.reasoning,
    };
  }
  return {
    input: card.input,
    output: card.output,
    cacheRead: card.cacheRead,
    cacheWrite: card.cacheWrite,
    contextOver200k: card.contextOver200k,
    known: true,
    source,
    contextWindow: card.contextWindow,
    maxOutput: card.maxOutput,
    reasoning: card.reasoning,
  };
}

/**
 * Resolves per-1M-token USD pricing with 4-layer precedence:
 * 1. User explicit override (`spec.costPer1M*`).
 * 2. Synced `models.dev` local catalog (`~/.flint/models-catalog.json`).
 * 3. Offline seed (for DeepSeek V4/V3 before first sync) → `@mariozechner/pi-ai` built-in registry cost.
 * 4. Honest unknown (`known: false`) — never fabricates or shows `$0.00`.
 */
export function resolveModelPricing(
  spec: Pick<ModelSpec, "provider" | "model" | "costPer1MInput" | "costPer1MOutput" | "costPer1MCacheRead">,
  builtinCost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number },
  now: Date = new Date(),
  baseDir: string = resolveFlintHome(),
): ModelUnitPricing {
  if (
    typeof spec.costPer1MInput === "number" ||
    typeof spec.costPer1MOutput === "number" ||
    typeof spec.costPer1MCacheRead === "number"
  ) {
    return {
      input: Math.max(0, spec.costPer1MInput ?? 0),
      output: Math.max(0, spec.costPer1MOutput ?? 0),
      cacheRead: Math.max(0, spec.costPer1MCacheRead ?? 0),
      cacheWrite: 0,
      known: true,
      source: "user",
    };
  }

  // Trigger non-blocking refresh if missing/stale (no-op in offline/unit-test environments)
  const catalog = loadCatalogSync(baseDir);
  if (catalog) {
    const found = lookupInCatalog(catalog, spec.provider, spec.model);
    if (found) {
      return applyDeepSeekTodIfNeeded(spec.provider, spec.model, found, "models.dev", now);
    }
  }

  // Offline seed covers DeepSeek V4/V3 aliases even before first models.dev sync
  const bare = stripProviderPrefix(spec.model);
  for (const entry of OFFLINE_SEED_RATES) {
    if (entry.match.test(bare)) {
      return applyDeepSeekTodIfNeeded(spec.provider, spec.model, entry.rate, "seed", now);
    }
  }

  if (
    builtinCost &&
    ((builtinCost.input ?? 0) > 0 || (builtinCost.output ?? 0) > 0)
  ) {
    return {
      input: Math.max(0, builtinCost.input ?? 0),
      output: Math.max(0, builtinCost.output ?? 0),
      cacheRead: Math.max(0, builtinCost.cacheRead ?? 0),
      cacheWrite: Math.max(0, builtinCost.cacheWrite ?? 0),
      known: true,
      source: "pi",
    };
  }

  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    known: false,
    source: "unknown",
  };
}

export function calculateUsageCostUsd(
  pricing: ModelUnitPricing,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  },
): number {
  if (!pricing.known) return 0;
  const promptTotal =
    Math.max(0, usage.inputTokens) +
    Math.max(0, usage.cacheReadTokens) +
    Math.max(0, usage.cacheWriteTokens);
  const rates =
    pricing.contextOver200k && promptTotal > 200_000
      ? pricing.contextOver200k
      : pricing;

  return (
    (rates.input / 1_000_000) * Math.max(0, usage.inputTokens) +
    (rates.output / 1_000_000) * Math.max(0, usage.outputTokens) +
    (rates.cacheRead / 1_000_000) * Math.max(0, usage.cacheReadTokens) +
    (rates.cacheWrite / 1_000_000) * Math.max(0, usage.cacheWriteTokens)
  );
}
