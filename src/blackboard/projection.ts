import type { AgentAction, AgentTaskRecord, FlintEvent, TelemetrySnapshot } from "../types.js";
import { persistedEvents } from "./events.js";

export interface ProjectedLeadSummary {
  turns: number;
  costUsd: number;
  pricingKnown?: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  activeDurationSec: number;
  recentActions: AgentAction[];
  error?: string;
}

export interface RunEventProjection {
  /** All subagent records across all waves (excluding Lead). */
  agents: AgentTaskRecord[];
  /** Aggregated Lead statistics across all waves. */
  lead: ProjectedLeadSummary;
  /** Cumulative telemetry snapshot folded across all waves (null if no telemetry events exist). */
  telemetry: TelemetrySnapshot | null;
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  elapsedSec: number;
  touchedFilesCount: number;
  hasUnpricedUsage: boolean;
  runError?: string;
  firstEventTs?: string;
  lastEventTs?: string;
  totalEvents: number;
  lastEventSeq: number;
  waveCount: number;
}

interface WaveAccumulator {
  index: number;
  startType: "run_started" | "run_resumed" | "implicit";
  cumulativeTelemetry: boolean;
  startedAtTs?: string;
  lastTs?: string;
  lastTelemetry: TelemetrySnapshot | null;
  terminalCostUsd?: number;
  explicitLead: {
    costUsd?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    pricingKnown?: boolean;
    waveElapsedSec?: number;
  } | null;
  leadTurns: number;
  childrenCost: number;
  childrenInput: number;
  childrenOutput: number;
  childrenCacheRead: number;
  childrenCacheWrite: number;
}

function makeWave(
  index: number,
  startType: WaveAccumulator["startType"],
  cumulativeTelemetry: boolean,
  startedAtTs?: string,
): WaveAccumulator {
  return {
    index,
    startType,
    cumulativeTelemetry,
    startedAtTs,
    lastTs: startedAtTs,
    lastTelemetry: null,
    explicitLead: null,
    leadTurns: 0,
    childrenCost: 0,
    childrenInput: 0,
    childrenOutput: 0,
    childrenCacheRead: 0,
    childrenCacheWrite: 0,
  };
}

function durationBetweenSec(startIso?: string, endIso?: string): number {
  if (!startIso || !endIso) return 0;
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return 0;
  return Math.floor((end - start) / 1000);
}

/**
 * Single event-sourced read-model projection for Flint runs across 1..N waves
 * (`run_started` + `run_resumed` + `fresh-round`).
 *
 * Guarantees:
 * - Zero double-counting on new waves (`cumulativeTelemetry: true`), while seamlessly summing
 *   legacy multi-wave logs where tokens/elapsed/coverage reset after `run_resumed`.
 * - Accurate multi-wave Lead cost/tokens/turns/activeDurationSec even when an earlier wave ended
 *   in `run_failed` / `run_aborted` without explicit Lead usage fields.
 * - Full preservation of all subagent nodes across waves so the AgentTree and ExecutionMap stay intact.
 */
export function projectRunEvents(
  events: Iterable<FlintEvent>,
  opts: { initialTotalEvents?: number } = {},
): RunEventProjection {
  const agentsMap = new Map<string, AgentTaskRecord>();
  const finalizedChildren = new Set<string>();
  const leadActions: AgentAction[] = [];

  let totalEvents = opts.initialTotalEvents ?? 0;
  const countFromIterable = opts.initialTotalEvents === undefined;
  let lastEventSeq = 0;
  let firstEventTs: string | undefined;
  let lastEventTs: string | undefined;
  let runError: string | undefined;

  let cumCostUsd = 0;
  let cumInputTokens = 0;
  let cumOutputTokens = 0;
  let cumCacheReadTokens = 0;
  let cumCacheWriteTokens = 0;
  let cumElapsedSec = 0;
  let maxTouchedFiles = 0;
  let cumHasUnpriced = false;
  let latestTelemetryTemplate: TelemetrySnapshot | null = null;

  let leadTurns = 0;
  let leadCostUsd = 0;
  let leadInputTokens = 0;
  let leadOutputTokens = 0;
  let leadCacheReadTokens = 0;
  let leadCacheWriteTokens = 0;
  let leadHasKnownPricing = false;
  let leadHasUnpriced = false;
  let leadActiveDurationSec = 0;

  let currentWave: WaveAccumulator | null = null;
  let waveCount = 0;

  const closeWave = (wave: WaveAccumulator | null): void => {
    if (!wave) return;

    const prevCost = cumCostUsd;
    const prevInput = cumInputTokens;
    const prevOutput = cumOutputTokens;
    const prevCacheRead = cumCacheReadTokens;
    const prevCacheWrite = cumCacheWriteTokens;
    const prevElapsed = cumElapsedSec;

    const wt = wave.lastTelemetry;
    if (wt) {
      latestTelemetryTemplate = wt;
      if (wt.hasUnpricedUsage) cumHasUnpriced = true;
    }

    const waveReportedCost = Math.max(wt?.totalCostUsd ?? 0, wave.terminalCostUsd ?? 0);
    if (wave.index === 0) {
      cumCostUsd = waveReportedCost;
    } else if (wave.cumulativeTelemetry) {
      cumCostUsd = Math.max(prevCost, waveReportedCost);
    } else if (wave.startType === "run_started") {
      // Legacy fresh-round waves did not pass `initialCostUsd`, so their cost started at 0.
      cumCostUsd = prevCost + waveReportedCost;
    } else {
      // Legacy `run_resumed` waves did pass `initialCostUsd`, so their reported cost was already cumulative.
      cumCostUsd = Math.max(prevCost, waveReportedCost);
    }

    const wIn = Math.max(0, wt?.totalInputTokens ?? 0);
    const wOut = Math.max(0, wt?.totalOutputTokens ?? 0);
    const wCR = Math.max(0, wt?.totalCacheReadTokens ?? 0);
    const wCW = Math.max(0, wt?.totalCacheWriteTokens ?? 0);
    if (wave.index === 0 || wave.cumulativeTelemetry) {
      cumInputTokens = Math.max(prevInput, wIn);
      cumOutputTokens = Math.max(prevOutput, wOut);
      cumCacheReadTokens = Math.max(prevCacheRead, wCR);
      cumCacheWriteTokens = Math.max(prevCacheWrite, wCW);
    } else {
      // Legacy resumed / fresh-round waves reset TelemetryTracker token counters to 0.
      cumInputTokens = prevInput + wIn;
      cumOutputTokens = prevOutput + wOut;
      cumCacheReadTokens = prevCacheRead + wCR;
      cumCacheWriteTokens = prevCacheWrite + wCW;
    }

    const fallbackDuration =
      typeof wave.explicitLead?.waveElapsedSec === "number"
        ? Math.max(0, wave.explicitLead.waveElapsedSec)
        : durationBetweenSec(wave.startedAtTs, wave.lastTs);
    if (wave.index === 0 || wave.cumulativeTelemetry) {
      if (wt && typeof wt.elapsedSec === "number") {
        cumElapsedSec = Math.max(prevElapsed, wt.elapsedSec);
      } else {
        cumElapsedSec = prevElapsed + fallbackDuration;
      }
    } else {
      const waveElapsed = wt && typeof wt.elapsedSec === "number" ? wt.elapsedSec : fallbackDuration;
      cumElapsedSec = prevElapsed + Math.max(0, waveElapsed);
    }

    if (wt && typeof wt.touchedFilesCount === "number") {
      maxTouchedFiles = Math.max(maxTouchedFiles, wt.touchedFilesCount);
    }

    // Floor cumulative counters against explicit child + Lead usage in this wave so ultra-short
    // waves that finish before a `telemetry_updated` snapshot never drop cost or tokens.
    const exp = wave.explicitLead;
    cumCostUsd = Math.max(cumCostUsd, prevCost + wave.childrenCost + (exp?.costUsd ?? 0));
    cumInputTokens = Math.max(cumInputTokens, prevInput + wave.childrenInput + (exp?.inputTokens ?? 0));
    cumOutputTokens = Math.max(cumOutputTokens, prevOutput + wave.childrenOutput + (exp?.outputTokens ?? 0));
    cumCacheReadTokens = Math.max(
      cumCacheReadTokens,
      prevCacheRead + wave.childrenCacheRead + (exp?.cacheReadTokens ?? 0),
    );
    cumCacheWriteTokens = Math.max(
      cumCacheWriteTokens,
      prevCacheWrite + wave.childrenCacheWrite + (exp?.cacheWriteTokens ?? 0),
    );

    const waveDeltaCost = Math.max(0, cumCostUsd - prevCost);
    const waveDeltaIn = Math.max(0, cumInputTokens - prevInput);
    const waveDeltaOut = Math.max(0, cumOutputTokens - prevOutput);
    const waveDeltaCR = Math.max(0, cumCacheReadTokens - prevCacheRead);
    const waveDeltaCW = Math.max(0, cumCacheWriteTokens - prevCacheWrite);
    const waveActiveSec = Math.max(0, cumElapsedSec - prevElapsed);

    leadActiveDurationSec += waveActiveSec;

    const waveLeadCost =
      typeof exp?.costUsd === "number"
        ? Math.max(0, exp.costUsd)
        : Math.max(0, waveDeltaCost - wave.childrenCost);
    const waveLeadIn =
      typeof exp?.inputTokens === "number"
        ? Math.max(0, exp.inputTokens)
        : Math.max(0, waveDeltaIn - wave.childrenInput);
    const waveLeadOut =
      typeof exp?.outputTokens === "number"
        ? Math.max(0, exp.outputTokens)
        : Math.max(0, waveDeltaOut - wave.childrenOutput);
    const waveLeadCR =
      typeof exp?.cacheReadTokens === "number"
        ? Math.max(0, exp.cacheReadTokens)
        : Math.max(0, waveDeltaCR - wave.childrenCacheRead);
    const waveLeadCW =
      typeof exp?.cacheWriteTokens === "number"
        ? Math.max(0, exp.cacheWriteTokens)
        : Math.max(0, waveDeltaCW - wave.childrenCacheWrite);

    leadCostUsd += waveLeadCost;
    leadInputTokens += waveLeadIn;
    leadOutputTokens += waveLeadOut;
    leadCacheReadTokens += waveLeadCR;
    leadCacheWriteTokens += waveLeadCW;

    if (exp?.pricingKnown === false) {
      leadHasUnpriced = true;
    } else if (exp?.pricingKnown === true || waveLeadCost > 0) {
      leadHasKnownPricing = true;
    } else if (wave.leadTurns > 0 && waveLeadCost <= 0) {
      leadHasUnpriced = true;
    }
  };

  const ensureWave = (ts?: string): WaveAccumulator => {
    if (!currentWave) {
      currentWave = makeWave(waveCount, "implicit", false, ts);
      waveCount += 1;
    }
    return currentWave;
  };

  const recordChildUsage = (
    wave: WaveAccumulator,
    agentId: string,
    ev: {
      costUsd?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    },
  ): void => {
    if (finalizedChildren.has(agentId)) return;
    finalizedChildren.add(agentId);
    if (typeof ev.costUsd === "number") wave.childrenCost += Math.max(0, ev.costUsd);
    if (typeof ev.inputTokens === "number") wave.childrenInput += Math.max(0, ev.inputTokens);
    if (typeof ev.outputTokens === "number") wave.childrenOutput += Math.max(0, ev.outputTokens);
    if (typeof ev.cacheReadTokens === "number") wave.childrenCacheRead += Math.max(0, ev.cacheReadTokens);
    if (typeof ev.cacheWriteTokens === "number") wave.childrenCacheWrite += Math.max(0, ev.cacheWriteTokens);
  };

  for (const ev of events) {
    if (countFromIterable) totalEvents += 1;
    lastEventSeq = Math.max(lastEventSeq, ev.seq);
    if (!firstEventTs) firstEventTs = ev.ts;
    lastEventTs = ev.ts;

    if (ev.type === "run_started") {
      if (currentWave) {
        closeWave(currentWave);
      }
      currentWave = makeWave(waveCount, "run_started", Boolean(ev.cumulativeTelemetry), ev.ts);
      waveCount += 1;
      runError = undefined;
      continue;
    }

    if (ev.type === "run_resumed") {
      if (currentWave) {
        closeWave(currentWave);
      }
      currentWave = makeWave(waveCount, "run_resumed", Boolean(ev.cumulativeTelemetry), ev.ts);
      waveCount += 1;
      runError = undefined;
      continue;
    }

    const wave = ensureWave(ev.ts);
    wave.lastTs = ev.ts;

    if (ev.type === "telemetry_updated") {
      wave.lastTelemetry = ev.telemetry;
    } else if (ev.type === "run_completed") {
      runError = undefined;
      if (typeof ev.totalCostUsd === "number") {
        wave.terminalCostUsd = Math.max(wave.terminalCostUsd ?? 0, ev.totalCostUsd);
      }
      wave.explicitLead = {
        ...(wave.explicitLead ?? {}),
        ...(typeof ev.leadCostUsd === "number" ? { costUsd: ev.leadCostUsd } : {}),
        ...(typeof ev.leadInputTokens === "number" ? { inputTokens: ev.leadInputTokens } : {}),
        ...(typeof ev.leadOutputTokens === "number" ? { outputTokens: ev.leadOutputTokens } : {}),
        ...(typeof ev.leadCacheReadTokens === "number" ? { cacheReadTokens: ev.leadCacheReadTokens } : {}),
        ...(typeof ev.leadCacheWriteTokens === "number" ? { cacheWriteTokens: ev.leadCacheWriteTokens } : {}),
        ...(typeof ev.leadPricingKnown === "boolean" ? { pricingKnown: ev.leadPricingKnown } : {}),
        ...(typeof ev.waveElapsedSec === "number" ? { waveElapsedSec: ev.waveElapsedSec } : {}),
      };
    } else if (ev.type === "run_failed") {
      runError = ev.error;
      if (typeof ev.totalCostUsd === "number") {
        wave.terminalCostUsd = Math.max(wave.terminalCostUsd ?? 0, ev.totalCostUsd);
      }
      if (
        typeof ev.leadCostUsd === "number" ||
        typeof ev.leadInputTokens === "number" ||
        typeof ev.waveElapsedSec === "number"
      ) {
        wave.explicitLead = {
          ...(wave.explicitLead ?? {}),
          ...(typeof ev.leadCostUsd === "number" ? { costUsd: ev.leadCostUsd } : {}),
          ...(typeof ev.leadInputTokens === "number" ? { inputTokens: ev.leadInputTokens } : {}),
          ...(typeof ev.leadOutputTokens === "number" ? { outputTokens: ev.leadOutputTokens } : {}),
          ...(typeof ev.leadCacheReadTokens === "number" ? { cacheReadTokens: ev.leadCacheReadTokens } : {}),
          ...(typeof ev.leadCacheWriteTokens === "number" ? { cacheWriteTokens: ev.leadCacheWriteTokens } : {}),
          ...(typeof ev.leadPricingKnown === "boolean" ? { pricingKnown: ev.leadPricingKnown } : {}),
          ...(typeof ev.waveElapsedSec === "number" ? { waveElapsedSec: ev.waveElapsedSec } : {}),
        };
      }
    } else if (ev.type === "run_aborted") {
      runError = ev.reason;
      if (typeof ev.totalCostUsd === "number") {
        wave.terminalCostUsd = Math.max(wave.terminalCostUsd ?? 0, ev.totalCostUsd);
      }
      if (
        typeof ev.leadCostUsd === "number" ||
        typeof ev.leadInputTokens === "number" ||
        typeof ev.waveElapsedSec === "number"
      ) {
        wave.explicitLead = {
          ...(wave.explicitLead ?? {}),
          ...(typeof ev.leadCostUsd === "number" ? { costUsd: ev.leadCostUsd } : {}),
          ...(typeof ev.leadInputTokens === "number" ? { inputTokens: ev.leadInputTokens } : {}),
          ...(typeof ev.leadOutputTokens === "number" ? { outputTokens: ev.leadOutputTokens } : {}),
          ...(typeof ev.leadCacheReadTokens === "number" ? { cacheReadTokens: ev.leadCacheReadTokens } : {}),
          ...(typeof ev.leadCacheWriteTokens === "number" ? { cacheWriteTokens: ev.leadCacheWriteTokens } : {}),
          ...(typeof ev.leadPricingKnown === "boolean" ? { pricingKnown: ev.leadPricingKnown } : {}),
          ...(typeof ev.waveElapsedSec === "number" ? { waveElapsedSec: ev.waveElapsedSec } : {}),
        };
      }
    } else if (ev.type === "lead_state_changed") {
      if ((ev.workState === "failed" || ev.workState === "aborted") && ev.reason && !runError) {
        runError = ev.reason;
      }
    } else if (ev.type === "agent_queued") {
      agentsMap.set(ev.agent.agentId, {
        ...ev.agent,
        recentActions: [...(ev.agent.recentActions ?? [])],
      });
    } else if (ev.type === "agent_started") {
      const cur = agentsMap.get(ev.agentId);
      if (cur) {
        cur.status = "running";
        cur.startedAt = ev.ts;
      }
    } else if (ev.type === "agent_tool_start") {
      const cur = agentsMap.get(ev.agentId);
      if (cur) {
        cur.turns = (cur.turns ?? 0) + 1;
        cur.recentActions = [
          ...(cur.recentActions ?? []),
          { ts: ev.ts, kind: "tool_start" as const, detail: `${ev.toolName} ${ev.argsPreview}`.trim() },
        ].slice(-50);
      } else if (ev.agentId === "lead") {
        leadTurns += 1;
        wave.leadTurns += 1;
        leadActions.push({
          ts: ev.ts,
          kind: "tool_start",
          detail: `${ev.toolName} ${ev.argsPreview}`.trim(),
        });
        if (leadActions.length > 50) leadActions.shift();
      }
    } else if (ev.type === "agent_completed") {
      const cur = agentsMap.get(ev.agentId);
      if (cur) {
        cur.status = "completed";
        cur.summary = ev.summary;
        cur.costUsd = ev.costUsd;
        if (typeof ev.inputTokens === "number") cur.inputTokens = ev.inputTokens;
        if (typeof ev.outputTokens === "number") cur.outputTokens = ev.outputTokens;
        if (typeof ev.cacheReadTokens === "number") cur.cacheReadTokens = ev.cacheReadTokens;
        if (typeof ev.cacheWriteTokens === "number") cur.cacheWriteTokens = ev.cacheWriteTokens;
        if (typeof ev.pricingKnown === "boolean") cur.pricingKnown = ev.pricingKnown;
        if (typeof ev.turns === "number" && ev.turns > 0) cur.turns = ev.turns;
        cur.finishedAt = ev.ts;
      }
      recordChildUsage(wave, ev.agentId, ev);
    } else if (ev.type === "agent_failed") {
      const cur = agentsMap.get(ev.agentId);
      if (cur) {
        cur.status = "failed";
        cur.error = ev.error;
        if (typeof ev.costUsd === "number") cur.costUsd = ev.costUsd;
        if (typeof ev.inputTokens === "number") cur.inputTokens = ev.inputTokens;
        if (typeof ev.outputTokens === "number") cur.outputTokens = ev.outputTokens;
        if (typeof ev.cacheReadTokens === "number") cur.cacheReadTokens = ev.cacheReadTokens;
        if (typeof ev.cacheWriteTokens === "number") cur.cacheWriteTokens = ev.cacheWriteTokens;
        if (typeof ev.pricingKnown === "boolean") cur.pricingKnown = ev.pricingKnown;
        if (typeof ev.turns === "number" && ev.turns > 0) cur.turns = ev.turns;
        cur.finishedAt = ev.ts;
      }
      recordChildUsage(wave, ev.agentId, ev);
    } else if (ev.type === "agent_cancelled") {
      const cur = agentsMap.get(ev.agentId);
      if (cur) {
        cur.status = "cancelled";
        cur.error = ev.reason;
        if (typeof ev.costUsd === "number") cur.costUsd = ev.costUsd;
        if (typeof ev.inputTokens === "number") cur.inputTokens = ev.inputTokens;
        if (typeof ev.outputTokens === "number") cur.outputTokens = ev.outputTokens;
        if (typeof ev.cacheReadTokens === "number") cur.cacheReadTokens = ev.cacheReadTokens;
        if (typeof ev.cacheWriteTokens === "number") cur.cacheWriteTokens = ev.cacheWriteTokens;
        if (typeof ev.pricingKnown === "boolean") cur.pricingKnown = ev.pricingKnown;
        if (typeof ev.turns === "number" && ev.turns > 0) cur.turns = ev.turns;
        cur.finishedAt = ev.ts;
      }
      recordChildUsage(wave, ev.agentId, ev);
    }
  }

  closeWave(currentWave);

  // Normalize legacy agents' pricingKnown honestly (never render "$0.00" for unpriced models)
  let detectedUnpriced = cumHasUnpriced;
  for (const agent of agentsMap.values()) {
    if (agent.pricingKnown === undefined) {
      if ((agent.turns > 0 || agent.inputTokens + agent.outputTokens > 0) && agent.costUsd <= 0) {
        agent.pricingKnown = false;
        detectedUnpriced = true;
      } else if (agent.costUsd > 0) {
        agent.pricingKnown = true;
      }
    } else if (agent.pricingKnown === false) {
      detectedUnpriced = true;
    }
  }

  const leadPricingKnown = leadHasUnpriced
    ? false
    : leadHasKnownPricing
      ? true
      : leadTurns > 0 && leadCostUsd <= 0
        ? false
        : undefined;
  if (leadPricingKnown === false) {
    detectedUnpriced = true;
  }

  const template = latestTelemetryTemplate as TelemetrySnapshot | null;
  const cacheHitRate =
    cumInputTokens + cumCacheReadTokens > 0
      ? cumCacheReadTokens / (cumInputTokens + cumCacheReadTokens)
      : (template?.cacheHitRate ?? 0);

  const telemetry: TelemetrySnapshot | null = template
    ? {
        ...template,
        totalCostUsd: cumCostUsd,
        elapsedSec: cumElapsedSec,
        cacheHitRate,
        totalInputTokens: cumInputTokens,
        totalOutputTokens: cumOutputTokens,
        totalCacheReadTokens: cumCacheReadTokens,
        totalCacheWriteTokens: cumCacheWriteTokens,
        hasUnpricedUsage: detectedUnpriced,
        touchedFilesCount: maxTouchedFiles,
      }
    : null;

  return {
    agents: [...agentsMap.values()],
    lead: {
      turns: leadTurns,
      costUsd: leadCostUsd,
      pricingKnown: leadPricingKnown,
      inputTokens: leadInputTokens,
      outputTokens: leadOutputTokens,
      cacheReadTokens: leadCacheReadTokens,
      cacheWriteTokens: leadCacheWriteTokens,
      activeDurationSec: leadActiveDurationSec,
      recentActions: leadActions,
      error: runError,
    },
    telemetry,
    totalCostUsd: cumCostUsd,
    totalInputTokens: cumInputTokens,
    totalOutputTokens: cumOutputTokens,
    totalCacheReadTokens: cumCacheReadTokens,
    totalCacheWriteTokens: cumCacheWriteTokens,
    elapsedSec: cumElapsedSec,
    touchedFilesCount: maxTouchedFiles,
    hasUnpricedUsage: detectedUnpriced,
    runError,
    firstEventTs,
    lastEventTs,
    totalEvents,
    lastEventSeq,
    waveCount,
  };
}

/**
 * Fast file-backed projection over `events.jsonl` that pre-filters thinking/text deltas
 * before JSON.parse so 300MB+ logs project in <0.3s.
 */
export function projectRunEventsFile(eventsFilePath: string): RunEventProjection {
  let rawLines = 0;
  const projection = projectRunEvents(
    persistedEvents(eventsFilePath, {
      skipTypes: ["agent_thinking_delta", "agent_text_delta"],
      onRawLine: () => {
        rawLines += 1;
      },
    }),
    { initialTotalEvents: 0 },
  );
  return {
    ...projection,
    totalEvents: rawLines,
  };
}
