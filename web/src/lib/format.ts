/** Pure display formatters. No fake precision: telemetry numbers are shown as measured. */

import type { AgentTaskRecord } from "../types/domain";
import { intlLocale, t } from "./i18n";

const usdFormatter = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatUsd(value: number | undefined | null): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "$0.00";
  if (value > 0 && value < 0.01) return "<$0.01";
  return `$${usdFormatter.format(value)}`;
}

export function formatDuration(seconds: number | undefined | null): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "0s";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export function formatTokens(tokens: number | undefined | null): string {
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export function formatBytes(bytes: number | undefined | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function formatPercent(ratio: number | undefined | null, digits = 0): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return "0%";
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function formatDateTime(iso: string | undefined | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(intlLocale(), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatTime(iso: string | undefined | null): string {
  if (!iso) return "--:--:--";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString(intlLocale(), { hour12: false });
}

export function formatRelative(iso: string | undefined | null, now = Date.now()): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const diffSec = Math.round((now - date.getTime()) / 1000);
  if (diffSec < 5) return t("format.justNow");
  if (diffSec < 60) return t("format.secondsAgo", { n: diffSec });
  if (diffSec < 3600) return t("format.minutesAgo", { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t("format.hoursAgo", { n: Math.floor(diffSec / 3600) });
  return t("format.daysAgo", { n: Math.floor(diffSec / 86400) });
}

/** Last path segment, tolerant of trailing slashes. */
export function baseName(path: string | undefined | null): string {
  if (!path) return "—";
  const trimmed = path.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

export function shortId(id: string | undefined | null, length = 8): string {
  if (!id) return "—";
  return id.length <= length ? id : id.slice(0, length);
}

export function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function pluralize(count: number, unit: string): string {
  return `${count} ${unit}`;
}

/* ------------------------------ honest cost ------------------------------ */

export interface CostDisplay {
  text: string;
  /** True when part of the usage has no verified rate card — never render `$0.00` for it. */
  unpriced: boolean;
}

type AgentCostFields = Pick<AgentTaskRecord, "costUsd" | "pricingKnown" | "turns">;

/**
 * A model without a verified rate card reports `costUsd: 0`. Legacy records carry no
 * `pricingKnown` flag at all, so a zero-cost agent that already ran turns is treated
 * as unpriced rather than silently free.
 */
export function formatAgentCost(agent: AgentCostFields): CostDisplay {
  const unpriced =
    agent.pricingKnown === false ||
    (agent.pricingKnown !== true && agent.turns > 0 && agent.costUsd === 0);
  return unpriced ? { text: t("format.unpriced"), unpriced: true } : { text: formatUsd(agent.costUsd), unpriced: false };
}

export function formatRunCost(costUsd: number | undefined | null, hasUnpriced?: boolean): CostDisplay {
  if (hasUnpriced) {
    return {
      text: typeof costUsd === "number" && costUsd > 0 ? `${formatUsd(costUsd)}+` : t("format.unpriced"),
      unpriced: true,
    };
  }
  return { text: formatUsd(costUsd), unpriced: false };
}

type AgentTokenFields = Pick<
  AgentTaskRecord,
  "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens"
>;

export function agentTokenTotal(agent: AgentTokenFields): number {
  return (
    (agent.inputTokens || 0) +
    (agent.outputTokens || 0) +
    (agent.cacheReadTokens || 0) +
    (agent.cacheWriteTokens || 0)
  );
}

/* ----------------------------- agent runtime ----------------------------- */

type AgentRuntimeFields = Pick<
  AgentTaskRecord,
  "role" | "status" | "workState" | "startedAt" | "finishedAt" | "activeDurationSec" | "waveStartedAt"
>;

export function isAgentActive(agent: AgentRuntimeFields): boolean {
  if (agent.role === "lead") {
    return agent.workState === "working" || agent.workState === "waiting_for_children";
  }
  return agent.status === "running";
}

/** Active seconds the node ran; prefers cumulative `activeDurationSec` across resumed waves. */
export function agentRuntimeSeconds(agent: AgentRuntimeFields, nowMs: number): number | null {
  if (typeof agent.activeDurationSec === "number" && Number.isFinite(agent.activeDurationSec)) {
    const base = Math.max(0, agent.activeDurationSec);
    if (isAgentActive(agent) && agent.waveStartedAt) {
      const waveStart = Date.parse(agent.waveStartedAt);
      if (!Number.isNaN(waveStart)) {
        return base + Math.max(0, (nowMs - waveStart) / 1000);
      }
    }
    return base;
  }
  if (!agent.startedAt) return null;
  const start = Date.parse(agent.startedAt);
  if (Number.isNaN(start)) return null;
  if (agent.finishedAt) {
    const end = Date.parse(agent.finishedAt);
    if (!Number.isNaN(end)) return Math.max(0, (end - start) / 1000);
  }
  if (isAgentActive(agent)) return Math.max(0, (nowMs - start) / 1000);
  return null;
}

export function formatAgentRuntime(agent: AgentRuntimeFields, nowMs: number): string {
  const seconds = agentRuntimeSeconds(agent, nowMs);
  if (seconds !== null) return formatDuration(seconds);
  return agent.status === "queued" ? t("format.queued") : "—";
}
