import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveFlintHome } from "../config.js";
import type { ModelSpec } from "../types.js";

/**
 * Empirically learned model context window store & provider fault classifiers.
 *
 * Principle: "A real provider rejection or acceptance outranks a static catalog claim."
 * - Scoped by `provider` + optional custom `baseUrl` host:port + `model`, so one proxy's
 *   smaller window never clamps the official endpoint (or another proxy) for the same model id.
 * - Parses exact limits when reported by the provider, otherwise clamps at `rejectedAt * 0.85`,
 *   floored by the largest request the endpoint has actually accepted (`acceptedAt`).
 * - Self-heals if an endpoint later increases its window and accepts `>= rejectedAt`.
 */

export const CONTEXT_REJECTION_SAFETY = 0.85;
export const IMPLAUSIBLE_CONTEXT_WINDOW = 16_000_000;
export const MIN_EFFECTIVE_CONTEXT_WINDOW = 8_000;
export const DEFAULT_FALLBACK_CONTEXT_WINDOW = 1_000_000;

export interface ObservedContextLimit {
  /** Exact context window limit explicitly stated by the provider in an error message, if parsed. */
  exactLimit?: number;
  /** Smallest prompt token count rejected by the provider. */
  rejectedAt?: number;
  /** Largest prompt token count accepted by the provider. */
  acceptedAt?: number;
  updatedAt: number;
}

interface PersistedContextLimitsFile {
  version: 1;
  limits: Record<string, ObservedContextLimit>;
}

const NON_OVERFLOW_ERROR_RE =
  /\b(rate.?limit|too many requests|throttling|quota exceeded|insufficient.?quota|billing|payment required|unauthorized|forbidden)\b|^(?:Throttling error|Service unavailable):/i;

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /prompt is too long/i,
  /request_too_large/i,
  /input is too long for requested model/i,
  /exceeds the context window/i,
  /input token count.*exceeds the maximum/i,
  /maximum prompt length is \d+/i,
  /reduce the length of the messages/i,
  /maximum context length is \d+ tokens/i,
  /exceeds (?:the )?(?:maximum )?(?:context|token) (?:length|limit|window)/i,
  /exceeds the limit of \d+/i,
  /exceeds the available context size/i,
  /greater than the context length/i,
  /context window exceeds limit/i,
  /exceeded model token limit/i,
  /too large for model with \d+ maximum context length/i,
  /model_context_window_exceeded/i,
  /context[_ ]length[_ ]exceeded/i,
  /too many tokens/i,
  /token limit exceeded/i,
  /prompt too long/i,
  /已超过该模型/,
  /超过(?:最大)?上下文/,
  /上下文(?:长度)?超限/,
  /输入(?:过长|超过.*?(?:上限|限制))/,
];

/**
 * Narrow classifier for transient provider serving-stack generation faults that arrive as HTTP 400
 * (so Pi SDK's built-in 429/5xx retry skips them). NEVER matches generic 400 / invalid_request_error.
 */
const TRANSIENT_GENERATION_FAULT_PATTERNS: readonly RegExp[] = [
  /floating point nan\b.*detected in generation/i,
  /\bnan\b.*detected in generation/i,
  /probability tensor contains (?:either )?[`'"]?(?:inf|nan)[`'"]?/i,
  /cuda error.*device-side assert/i,
];

let cachedPath: string | null = null;
let cachedMtimeMs = 0;
let cachedLimits: Record<string, ObservedContextLimit> = {};

export function getContextLimitsFilePath(baseDir = resolveFlintHome()): string {
  return path.join(baseDir, "context-limits.json");
}

export function clearContextLimitsCache(): void {
  cachedPath = null;
  cachedMtimeMs = 0;
  cachedLimits = {};
}

/**
 * Builds a collision-free, secret-free key: `provider[:model]` or `provider@host[:port]:model`.
 * Only hostname and port from `baseUrl` are included (never paths, query strings, or credentials).
 */
export function buildContextLimitKey(
  spec: Pick<ModelSpec, "provider" | "model" | "baseUrl">,
): string {
  const provider = spec.provider.trim().toLowerCase() || "unknown";
  const model = spec.model.trim();
  const rawBaseUrl = spec.baseUrl?.trim();
  if (rawBaseUrl) {
    try {
      const parsed = new URL(rawBaseUrl);
      if (parsed.host) {
        return `${provider}@${parsed.host.toLowerCase()}:${model}`;
      }
    } catch {
      // Unparseable custom baseUrl — fall back to provider:model
    }
  }
  return `${provider}:${model}`;
}

export function isContextWindowOverflowError(message: string | undefined): boolean {
  if (!message) return false;
  if (NON_OVERFLOW_ERROR_RE.test(message)) return false;
  return CONTEXT_OVERFLOW_PATTERNS.some((re) => re.test(message));
}

export function isTransientProviderGenerationFault(message: string | undefined): boolean {
  if (!message) return false;
  if (isContextWindowOverflowError(message)) return false;
  return TRANSIENT_GENERATION_FAULT_PATTERNS.some((re) => re.test(message));
}

function parseTokenCount(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.replace(/,/g, ""));
  if (!Number.isFinite(n) || n < 1_000 || n > IMPLAUSIBLE_CONTEXT_WINDOW) return undefined;
  return Math.floor(n);
}

/**
 * Extracts explicit provider context limit and/or rejected request token count from an overflow error.
 */
export function parseContextOverflowBounds(message: string | undefined): {
  exactLimit?: number;
  rejectedTokens?: number;
} {
  if (!message) return {};

  const exactPatterns: readonly RegExp[] = [
    /tokens?\s*>\s*([\d,]{4,})\s*(?:maximum|max|limit)/i,
    /maximum (?:context length|prompt length|number of tokens allowed)\s*(?:is|:|\()?[\s(]*([\d,]{4,})/i,
    /exceeds (?:the )?(?:maximum )?(?:context|token )?limit(?: of)?[:\s(]+([\d,]{4,})/i,
    /model token limit[:\s]+([\d,]{4,})/i,
    /model with\s+([\d,]{4,})\s+maximum context length/i,
    /最大上下文(?:长度)?(?:为|是|:|：)?\s*([\d,]{4,})/i,
    /(?:上限|限制)(?:为|是|:|：)?\s*([\d,]{4,})\s*tokens?/i,
  ];

  const rejectedPatterns: readonly RegExp[] = [
    /prompt is too long[:\s]+([\d,]{4,})\s*tokens?/i,
    /input token count\s*\(([\d,]{4,})\)/i,
    /input\s+([\d,]{4,})\s+tokens?/i,
    /(?:requested(?: about)?|resulted in|contains)\s+([\d,]{4,})\s+tokens?/i,
    /requested[:\s]+([\d,]{4,})\b/i,
    /([\d,]{4,})\s+tokens?\s*(?:>|exceeds?|is greater than)/i,
    /(?:上下文约|当前(?:输入)?约?|已使用|请求)\s*([\d,]{4,})\s*tokens?/i,
  ];

  let exactLimit: number | undefined;
  for (const re of exactPatterns) {
    const m = message.match(re);
    const parsed = parseTokenCount(m?.[1]);
    if (parsed !== undefined) {
      exactLimit = parsed;
      break;
    }
  }

  let rejectedTokens: number | undefined;
  for (const re of rejectedPatterns) {
    const m = message.match(re);
    const parsed = parseTokenCount(m?.[1]);
    if (parsed !== undefined) {
      rejectedTokens = parsed;
      break;
    }
  }

  return { exactLimit, rejectedTokens };
}

function loadLimitsSync(baseDir = resolveFlintHome()): Record<string, ObservedContextLimit> {
  const filePath = getContextLimitsFilePath(baseDir);
  try {
    const stat = fs.statSync(filePath);
    if (cachedPath === filePath && cachedMtimeMs === stat.mtimeMs) {
      return cachedLimits;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as PersistedContextLimitsFile;
    if (parsed?.version === 1 && parsed.limits && typeof parsed.limits === "object") {
      cachedLimits = parsed.limits;
      cachedPath = filePath;
      cachedMtimeMs = stat.mtimeMs;
      return cachedLimits;
    }
  } catch {
    // Missing or unreadable file — treat as empty map
  }
  if (cachedPath !== filePath) {
    cachedPath = filePath;
    cachedMtimeMs = 0;
    cachedLimits = {};
  }
  return cachedLimits;
}

function persistLimitsSync(
  limits: Record<string, ObservedContextLimit>,
  baseDir = resolveFlintHome(),
): void {
  const filePath = getContextLimitsFilePath(baseDir);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload: PersistedContextLimitsFile = { version: 1, limits };
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    const stat = fs.statSync(filePath);
    cachedPath = filePath;
    cachedMtimeMs = stat.mtimeMs;
    cachedLimits = limits;
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
  }
}

export function getObservedContextLimit(
  key: string,
  baseDir = resolveFlintHome(),
): ObservedContextLimit | undefined {
  if (!key) return undefined;
  return loadLimitsSync(baseDir)[key];
}

/**
 * Records a prompt size cleanly accepted by the provider.
 * Self-heals stale rejections if an upstream provider later increases the model's context window.
 */
export function recordAcceptedContext(
  key: string,
  acceptedTokens: number,
  baseDir = resolveFlintHome(),
): ObservedContextLimit | undefined {
  if (!key || !Number.isFinite(acceptedTokens) || acceptedTokens < 1_000 || acceptedTokens > IMPLAUSIBLE_CONTEXT_WINDOW) {
    return undefined;
  }
  const tokens = Math.floor(acceptedTokens);
  const limits = { ...loadLimitsSync(baseDir) };
  const existing = limits[key];
  if (existing && (existing.acceptedAt ?? 0) >= tokens) {
    return existing;
  }

  const next: ObservedContextLimit = {
    ...existing,
    acceptedAt: tokens,
    updatedAt: Date.now(),
  };
  // If provider now accepts >= a previous rejection/limit, clear the stale upper bound.
  if (next.rejectedAt !== undefined && tokens >= next.rejectedAt) {
    delete next.rejectedAt;
  }
  if (next.exactLimit !== undefined && tokens > next.exactLimit) {
    delete next.exactLimit;
  }

  limits[key] = next;
  persistLimitsSync(limits, baseDir);
  return next;
}

/**
 * Records a provider context-window rejection. Keeps the tightest upper bound observed.
 */
export function recordRejectedContext(
  key: string,
  bounds: { rejectedTokens?: number; exactLimit?: number },
  baseDir = resolveFlintHome(),
): ObservedContextLimit | undefined {
  if (!key) return undefined;
  const rejectedTokens =
    bounds.rejectedTokens !== undefined &&
    Number.isFinite(bounds.rejectedTokens) &&
    bounds.rejectedTokens >= 1_000 &&
    bounds.rejectedTokens <= IMPLAUSIBLE_CONTEXT_WINDOW
      ? Math.floor(bounds.rejectedTokens)
      : undefined;
  const exactLimit =
    bounds.exactLimit !== undefined &&
    Number.isFinite(bounds.exactLimit) &&
    bounds.exactLimit >= MIN_EFFECTIVE_CONTEXT_WINDOW &&
    bounds.exactLimit <= IMPLAUSIBLE_CONTEXT_WINDOW
      ? Math.floor(bounds.exactLimit)
      : undefined;

  if (rejectedTokens === undefined && exactLimit === undefined) return undefined;

  const limits = { ...loadLimitsSync(baseDir) };
  const existing = limits[key];
  let changed = false;
  const next: ObservedContextLimit = {
    ...existing,
    updatedAt: Date.now(),
  };

  if (rejectedTokens !== undefined && (existing?.rejectedAt === undefined || rejectedTokens < existing.rejectedAt)) {
    next.rejectedAt = rejectedTokens;
    changed = true;
  }
  if (exactLimit !== undefined && (existing?.exactLimit === undefined || exactLimit < existing.exactLimit)) {
    next.exactLimit = exactLimit;
    changed = true;
  }

  if (!changed && existing) return existing;

  limits[key] = next;
  persistLimitsSync(limits, baseDir);
  return next;
}

function isPlausibleWindow(v: number | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= MIN_EFFECTIVE_CONTEXT_WINDOW && v <= IMPLAUSIBLE_CONTEXT_WINDOW;
}

/**
 * Computes the effective context window combining declared metadata with empirical measurements.
 */
export function resolveEffectiveContextWindow(input: {
  key: string;
  userExplicit?: number;
  catalogWindow?: number;
  fallback?: number;
  baseDir?: string;
}): { contextWindow: number; guessed: boolean } {
  const fallback = isPlausibleWindow(input.fallback) ? input.fallback : DEFAULT_FALLBACK_CONTEXT_WINDOW;
  const declared = isPlausibleWindow(input.userExplicit)
    ? input.userExplicit
    : isPlausibleWindow(input.catalogWindow)
      ? input.catalogWindow
      : undefined;

  const guessed = declared === undefined;
  let window = declared ?? fallback;

  const observed = getObservedContextLimit(input.key, input.baseDir);
  if (observed) {
    const floor = observed.acceptedAt ?? 0;

    if (isPlausibleWindow(observed.exactLimit)) {
      window = Math.min(window, Math.max(observed.exactLimit, floor));
    } else if (typeof observed.rejectedAt === "number" && observed.rejectedAt >= MIN_EFFECTIVE_CONTEXT_WINDOW) {
      const clamped = Math.floor(observed.rejectedAt * CONTEXT_REJECTION_SAFETY);
      window = Math.min(window, Math.max(clamped, floor));
    }

    if (guessed && floor > window) {
      window = floor;
    }
  }

  return {
    contextWindow: Math.max(MIN_EFFECTIVE_CONTEXT_WINDOW, Math.floor(window)),
    guessed,
  };
}
