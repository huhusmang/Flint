/**
 * Single source of truth for the workbench: run list, active run detail, the
 * milestone timeline and per-agent live streams — all reduced from the same
 * Action-as-Event stream the backend persists to `events.jsonl`.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type ReactNode,
} from "react";
import { api, mergeTelemetry, normalizeRunDetail, normalizeRuns } from "./api";
import { claimKey, findClaim, recomputeSummary } from "./derive";
import { errorMessage, isAbortError, scrubHostPaths } from "./errors";
import { buildRoute, parseRoute, routeTitle, type ParsedRoute } from "./router";
import { FlintSocket, type WsStatus } from "./ws";
import type {
  AdversaryVerdict,
  AgentTaskRecord,
  ClaimRecord,
  ClaimStatus,
  FactRecord,
  FlintEvent,
  FlintEventType,
  NoteRecord,
  RoleName,
  Severity,
  VerificationVerdict,
} from "../types/domain";
import type { ProjectRecord, RunDetail, RunSummary, WsServerMessage } from "../types/contract";
import type { InboxTab } from "./derive";

export type ViewId =
  | "overview"
  | "projects"
  | "chat"
  | "live"
  | "findings"
  | "providers"
  | "roles"
  | "skills"
  | "doctor";

export interface NewAuditPrefill {
  projectId?: string;
  branch?: string;
  businessContextText?: string;
  budgetUsd?: number;
  wallClockMinutes?: number;
  enableDynamicVerification?: boolean;
}

export interface ChatIntent {
  projectId?: string;
  runId?: string;
  /** Agent Profile the session must run as, e.g. `adversary` when digging into a rejected claim. */
  agentRole?: RoleName;
  /** Pre-filled composer text, e.g. a question about a specific claim. */
  draft?: string;
  nonce: number;
}

export type LiveCenterTab = "map" | "timeline" | "board" | "stream" | "report";

export type StreamItem =
  | { id: number; kind: "text"; text: string }
  | { id: number; kind: "thinking"; text: string }
  | {
      id: number;
      kind: "tool";
      toolName: string;
      argsPreview: string;
      resultPreview?: string;
      isError?: boolean;
      done: boolean;
      ts: string;
    };

export interface TimelineEntry {
  key: string;
  event: FlintEvent;
}

export type ToastTone = "ok" | "danger" | "warn" | "info";

export interface Toast {
  id: number;
  tone: ToastTone;
  title: string;
  description?: string;
}

export interface InboxFilter {
  tab: InboxTab;
  severity: Severity | "all";
  query: string;
  claimId: string | null;
}

export interface BudgetWarning {
  scope: "global" | "agent";
  agentId?: string;
  ratio: number;
  costUsd: number;
  limitUsd: number;
  ts: string;
}

export type UrlSyncMode = "initial" | "push" | "replace" | "pop";

export interface AppState {
  view: ViewId;
  urlSyncMode: UrlSyncMode;
  activeProjectId: string | null;
  activeChatId: string | null;
  activeProviderId: string | null;
  activeSkillSlug: string | null;
  connection: WsStatus;
  serverVersion: string | null;
  projects: ProjectRecord[];
  runs: RunSummary[];
  runsLoading: boolean;
  runsError: string | null;
  activeRunId: string | null;
  detail: RunDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  detailRequest: number;
  needsRefresh: boolean;
  timeline: TimelineEntry[];
  /** Highest event seq applied from the live WebSocket stream. */
  lastEventSeq: number;
  /** Highest event seq already covered by a persisted backfill. */
  backfilledSeq: number;
  streams: Record<string, StreamItem[]>;
  budgetWarning: BudgetWarning | null;
  inbox: InboxFilter;
  liveAgentId: string | null;
  liveCenterTab: LiveCenterTab;
  newAuditOpen: boolean;
  newAuditPrefill: NewAuditPrefill | null;
  chatIntent: ChatIntent | null;
  toasts: Toast[];
}

type Action =
  | { type: "navigate"; view: ViewId; replace?: boolean }
  | { type: "open_run"; runId: string; view: ViewId }
  | { type: "sync_route"; route: ParsedRoute }
  | { type: "select_project"; projectId: string | null; replace?: boolean }
  | { type: "select_chat"; chatId: string | null; replace?: boolean }
  | { type: "select_provider"; providerId: string | null; replace?: boolean }
  | { type: "select_skill"; skillSlug: string | null; replace?: boolean }
  | { type: "open_new_audit"; prefill: NewAuditPrefill | null }
  | { type: "close_new_audit" }
  | { type: "open_chat"; intent: ChatIntent }
  | { type: "connection"; status: WsStatus }
  | { type: "server_version"; version: string }
  | { type: "projects_loaded"; projects: ProjectRecord[] }
  | { type: "runs_loading" }
  | { type: "runs_loaded"; runs: RunSummary[] }
  | { type: "runs_failed"; message: string }
  | { type: "select_run"; runId: string | null; replace?: boolean }
  | { type: "refresh_detail" }
  | { type: "detail_loading"; runId: string }
  | { type: "detail_loaded"; runId: string; detail: RunDetail }
  | { type: "detail_failed"; runId: string; message: string }
  | { type: "snapshot"; runId: string; detail: RunDetail }
  | { type: "events_backfilled"; runId: string; events: FlintEvent[] }
  | { type: "event"; event: FlintEvent }
  | { type: "set_inbox"; patch: Partial<InboxFilter>; replace?: boolean }
  | { type: "set_live_agent"; agentId: string | null; replace?: boolean }
  | { type: "set_live_tab"; tab: LiveCenterTab; replace?: boolean }
  | { type: "toast_push"; toast: Toast }
  | { type: "toast_dismiss"; id: number };

const MAX_TIMELINE = 5000;
const MAX_STREAM_ITEMS = 2000;

const TIMELINE_SKIP = new Set<FlintEventType>([
  "agent_text_delta",
  "agent_thinking_delta",
  "agent_tool_start",
  "agent_tool_end",
  "telemetry_updated",
]);

let streamSeq = 0;
let toastSeq = 0;
let chatNonce = 0;

function createInitialState(): AppState {
  const initialRoute =
    typeof window !== "undefined"
      ? parseRoute(window.location.pathname, window.location.search)
      : { view: "overview" as ViewId };

  return {
    view: initialRoute.view,
    urlSyncMode: "initial",
    activeProjectId: initialRoute.projectId ?? null,
    activeChatId: initialRoute.chatId ?? null,
    activeProviderId: initialRoute.providerId ?? null,
    activeSkillSlug: initialRoute.skillSlug ?? null,
    connection: "closed",
    serverVersion: null,
    projects: [],
    runs: [],
    runsLoading: true,
    runsError: null,
    activeRunId: initialRoute.runId ?? null,
    detail: null,
    detailLoading: Boolean(initialRoute.runId),
    detailError: null,
    detailRequest: 0,
    needsRefresh: false,
    timeline: [],
    lastEventSeq: 0,
    backfilledSeq: 0,
    streams: {},
    budgetWarning: null,
    inbox: {
      tab: initialRoute.inboxTab ?? "high",
      severity: initialRoute.inboxSeverity ?? "all",
      query: initialRoute.inboxQuery ?? "",
      claimId: initialRoute.claimId ?? null,
    },
    liveAgentId: initialRoute.liveAgentId ?? null,
    liveCenterTab: initialRoute.liveCenterTab ?? "map",
    newAuditOpen: false,
    newAuditPrefill: null,
    chatIntent: null,
    toasts: [],
  };
}

function capStream(items: StreamItem[]): StreamItem[] {
  return items.length > MAX_STREAM_ITEMS ? items.slice(items.length - MAX_STREAM_ITEMS) : items;
}

function appendStreamText(
  streams: Record<string, StreamItem[]>,
  agentId: string,
  kind: "text" | "thinking",
  delta: string,
): Record<string, StreamItem[]> {
  if (!delta) return streams;
  const list = streams[agentId] ?? [];
  const last = list[list.length - 1];
  if (last && last.kind === kind) {
    const merged = [...list.slice(0, -1), { ...last, text: last.text + delta }];
    return { ...streams, [agentId]: capStream(merged) };
  }
  return {
    ...streams,
    [agentId]: capStream([...list, { id: ++streamSeq, kind, text: delta }]),
  };
}

function pushStreamTool(
  streams: Record<string, StreamItem[]>,
  agentId: string,
  toolName: string,
  argsPreview: string,
  ts: string,
): Record<string, StreamItem[]> {
  const list = streams[agentId] ?? [];
  const item: StreamItem = {
    id: ++streamSeq,
    kind: "tool",
    toolName,
    argsPreview,
    done: false,
    ts,
  };
  return { ...streams, [agentId]: capStream([...list, item]) };
}

function completeStreamTool(
  streams: Record<string, StreamItem[]>,
  agentId: string,
  toolName: string,
  isError: boolean,
  resultPreview: string,
): Record<string, StreamItem[]> {
  const list = streams[agentId] ?? [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index];
    if (item && item.kind === "tool" && item.toolName === toolName && !item.done) {
      const next = [...list];
      next[index] = { ...item, done: true, isError, resultPreview };
      return { ...streams, [agentId]: next };
    }
  }
  const fallback: StreamItem = {
    id: ++streamSeq,
    kind: "tool",
    toolName,
    argsPreview: "",
    resultPreview,
    isError,
    done: true,
    ts: new Date().toISOString(),
  };
  return { ...streams, [agentId]: capStream([...list, fallback]) };
}

function appendTimeline(timeline: TimelineEntry[], event: FlintEvent): TimelineEntry[] {
  const key = `${event.runId}:${event.seq}:${event.type}`;
  if (timeline.some((entry) => entry.key === key)) return timeline;
  const next = [...timeline, { key, event }];
  return next.length > MAX_TIMELINE ? next.slice(next.length - MAX_TIMELINE) : next;
}

function patchAgent(
  agents: AgentTaskRecord[],
  agentId: string,
  patch: Partial<AgentTaskRecord>,
): AgentTaskRecord[] {
  if (!agents.some((agent) => agent.agentId === agentId)) return agents;
  return agents.map((agent) => (agent.agentId === agentId ? { ...agent, ...patch } : agent));
}

function upsertAgent(agents: AgentTaskRecord[], agent: AgentTaskRecord): AgentTaskRecord[] {
  return agents.some((item) => item.agentId === agent.agentId)
    ? agents.map((item) => (item.agentId === agent.agentId ? agent : item))
    : [...agents, agent];
}

function upsertFact(facts: FactRecord[], fact: FactRecord): FactRecord[] {
  return facts.some((item) => item.id === fact.id)
    ? facts.map((item) => (item.id === fact.id ? fact : item))
    : [...facts, fact];
}

function upsertClaim(claims: ClaimRecord[], claim: ClaimRecord): ClaimRecord[] {
  const key = claimKey(claim);
  return claims.some((item) => claimKey(item) === key)
    ? claims.map((item) => (claimKey(item) === key ? claim : item))
    : [...claims, claim];
}

function upsertNote(notes: NoteRecord[], agentId: string, relPath: string, ts: string): NoteRecord[] {
  if (notes.some((note) => note.relPath === relPath)) {
    return notes.map((note) => (note.relPath === relPath ? { ...note, updatedAt: ts } : note));
  }
  return [...notes, { agentId, relPath, filePath: "", updatedAt: ts, sizeBytes: 0 }];
}

function patchClaim(
  claims: ClaimRecord[],
  claimId: string,
  version: number | undefined,
  update: (claim: ClaimRecord) => ClaimRecord,
): ClaimRecord[] {
  const target = findClaim(claims, claimId, version);
  if (!target) return claims;
  const key = claimKey(target);
  return claims.map((claim) => (claimKey(claim) === key ? update(claim) : claim));
}

function statusFromAdversary(verdict: AdversaryVerdict): ClaimStatus {
  if (verdict === "PASS") return "passed";
  if (verdict === "REJECT") return "rejected";
  return "need_evidence";
}

function statusFromVerification(verdict: VerificationVerdict): ClaimStatus {
  if (verdict === "CONFIRMED") return "confirmed";
  if (verdict === "REFUTED") return "refuted";
  return "env_blocked";
}

function reduceDetailEvent(detail: RunDetail, event: FlintEvent): RunDetail {
  const ts = event.ts;
  switch (event.type) {
    case "run_started":
      return {
        ...detail,
        summary: {
          ...detail.summary,
          repoPath: event.repoPath,
          auditDir: event.auditDir,
          freshRound: event.freshRound,
          sameFamilyWarning: event.sameFamilyWarning,
          status: "working",
          error: undefined,
          isLive: true,
          updatedAt: ts,
        },
        agents: detail.agents.map((agent) =>
          agent.role === "lead"
            ? { ...agent, status: "running", workState: "working", error: undefined }
            : agent,
        ),
      };
    case "run_resumed":
      return {
        ...detail,
        summary: {
          ...detail.summary,
          auditDir: event.auditDir,
          status: "working",
          error: undefined,
          isLive: true,
          updatedAt: ts,
        },
        agents: detail.agents.map((agent) =>
          agent.role === "lead"
            ? {
                ...agent,
                status: "running",
                workState: "working",
                error: undefined,
                finishedAt: undefined,
                waveStartedAt: ts,
                activeDurationSec: agent.activeDurationSec ?? detail.telemetry.elapsedSec ?? detail.summary.elapsedSec ?? 0,
              }
            : agent,
        ),
      };
    case "run_completed":
      return {
        ...detail,
        summary: {
          ...detail.summary,
          status: "completed",
          error: undefined,
          isLive: false,
          totalCostUsd: event.totalCostUsd,
          updatedAt: ts,
        },
        agents: detail.agents.map((agent) =>
          agent.role === "lead"
            ? {
                ...agent,
                status: "completed",
                workState: "completed",
                error: undefined,
                finishedAt: ts,
                waveStartedAt: undefined,
                ...(typeof event.waveElapsedSec === "number" && typeof agent.activeDurationSec === "number"
                  ? { activeDurationSec: agent.activeDurationSec + Math.max(0, event.waveElapsedSec) }
                  : {}),
              }
            : agent,
        ),
      };
    case "run_failed": {
      const cleaned = scrubHostPaths(event.error);
      return {
        ...detail,
        summary: {
          ...detail.summary,
          status: "failed",
          error: cleaned,
          isLive: false,
          updatedAt: ts,
        },
        agents: detail.agents.map((agent) =>
          agent.role === "lead"
            ? {
                ...agent,
                status: "failed",
                workState: "failed",
                error: cleaned,
                finishedAt: ts,
                waveStartedAt: undefined,
                ...(typeof event.waveElapsedSec === "number" && typeof agent.activeDurationSec === "number"
                  ? { activeDurationSec: agent.activeDurationSec + Math.max(0, event.waveElapsedSec) }
                  : {}),
              }
            : agent,
        ),
      };
    }
    case "run_aborted": {
      const cleaned = scrubHostPaths(event.reason);
      return {
        ...detail,
        summary: {
          ...detail.summary,
          status: "aborted",
          error: cleaned,
          isLive: false,
          updatedAt: ts,
        },
        agents: detail.agents.map((agent) =>
          agent.role === "lead"
            ? {
                ...agent,
                status: "cancelled",
                workState: "aborted",
                error: cleaned,
                finishedAt: ts,
                waveStartedAt: undefined,
                ...(typeof event.waveElapsedSec === "number" && typeof agent.activeDurationSec === "number"
                  ? { activeDurationSec: agent.activeDurationSec + Math.max(0, event.waveElapsedSec) }
                  : {}),
              }
            : agent,
        ),
      };
    }
    case "lead_state_changed":
      return {
        ...detail,
        summary: { ...detail.summary, status: event.workState, updatedAt: ts },
        agents: detail.agents.map((agent) =>
          agent.role === "lead" ? { ...agent, workState: event.workState } : agent,
        ),
      };
    case "agent_queued":
      return {
        ...detail,
        agents: upsertAgent(detail.agents, event.agent),
        summary: { ...detail.summary, updatedAt: ts },
      };
    case "agent_started":
      return {
        ...detail,
        agents: patchAgent(detail.agents, event.agentId, {
          status: "running",
          startedAt: ts,
          model: event.model,
          family: event.family,
        }),
      };
    case "agent_completed":
      return {
        ...detail,
        agents: patchAgent(detail.agents, event.agentId, {
          status: "completed",
          finishedAt: ts,
          summary: event.summary,
          costUsd: event.costUsd,
        }),
      };
    case "agent_failed":
      return {
        ...detail,
        agents: patchAgent(detail.agents, event.agentId, {
          status: "failed",
          finishedAt: ts,
          error: event.error,
        }),
      };
    case "agent_cancelled":
      return {
        ...detail,
        agents: patchAgent(detail.agents, event.agentId, {
          status: "cancelled",
          finishedAt: ts,
          error: event.reason,
        }),
      };
    case "fact_written":
      return { ...detail, facts: upsertFact(detail.facts, event.fact) };
    case "fact_superseded":
      return {
        ...detail,
        facts: detail.facts.map((fact) =>
          fact.id === event.factId
            ? {
                ...fact,
                status: "superseded",
                supersededBy: event.supersededBy,
                supersededReason: event.reason,
              }
            : fact,
        ),
      };
    case "claim_submitted":
      return { ...detail, claims: upsertClaim(detail.claims, event.claim) };
    case "claim_duplicated":
      return {
        ...detail,
        claims: patchClaim(detail.claims, event.claimId, undefined, (claim) => ({
          ...claim,
          status: "duplicate",
          duplicateOf: event.duplicateOf,
          duplicateReason: event.reason,
          updatedAt: ts,
        })),
      };
    case "note_written":
      return { ...detail, notes: upsertNote(detail.notes, event.agentId, event.relPath, ts) };
    case "adversary_verdict":
      return {
        ...detail,
        claims: patchClaim(detail.claims, event.result.claimId, event.result.claimVersion, (claim) => ({
          ...claim,
          adversaryVerdict: event.result,
          status: statusFromAdversary(event.result.verdict),
          updatedAt: ts,
        })),
      };
    case "verification_result":
      return {
        ...detail,
        claims: patchClaim(detail.claims, event.result.claimId, undefined, (claim) => ({
          ...claim,
          verification: event.result,
          status: statusFromVerification(event.result.verdict),
          updatedAt: ts,
        })),
      };
    case "replay_check":
      return {
        ...detail,
        claims: patchClaim(detail.claims, event.claimId, undefined, (claim) =>
          claim.verification
            ? {
                ...claim,
                verification: {
                  ...claim.verification,
                  replayPassed: event.passed,
                  replayExitCode: event.exitCode,
                  replayLogPath: event.logPath,
                },
                updatedAt: ts,
              }
            : claim,
        ),
      };
    case "telemetry_updated": {
      const telemetry = mergeTelemetry(event.telemetry);
      const totalTokens =
        (telemetry.totalInputTokens ?? 0) +
        (telemetry.totalOutputTokens ?? 0) +
        (telemetry.totalCacheReadTokens ?? 0) +
        (telemetry.totalCacheWriteTokens ?? 0);
      return {
        ...detail,
        telemetry,
        summary: {
          ...detail.summary,
          totalCostUsd: telemetry.totalCostUsd,
          budgetUsd: telemetry.budgetUsd,
          ...(totalTokens > 0
            ? {
                totalTokens,
                totalInputTokens: telemetry.totalInputTokens,
                totalOutputTokens: telemetry.totalOutputTokens,
                totalCacheReadTokens: telemetry.totalCacheReadTokens,
                totalCacheWriteTokens: telemetry.totalCacheWriteTokens,
              }
            : {}),
          ...(telemetry.elapsedSec > 0 ? { elapsedSec: telemetry.elapsedSec } : {}),
          hasUnpricedUsage: telemetry.hasUnpricedUsage ?? detail.summary.hasUnpricedUsage,
          sameFamilyWarning: telemetry.sameFamilyWarning,
          updatedAt: ts,
        },
      };
    }
    case "ask_completed":
      return {
        ...detail,
        claims: patchClaim(detail.claims, event.claimId, undefined, (claim) => ({
          ...claim,
          askHistory: claim.askHistory.some((entry) => entry.id === event.entry.id)
            ? claim.askHistory
            : [...claim.askHistory, event.entry],
          updatedAt: ts,
        })),
      };
    case "prompt_delivered":
    case "budget_warning":
      return { ...detail, summary: { ...detail.summary, updatedAt: ts } };
    default:
      return detail;
  }
}

function withDetail(state: AppState, update: (detail: RunDetail) => RunDetail): AppState {
  if (!state.detail) return state;
  const updated = update(state.detail);
  return { ...state, detail: { ...updated, summary: recomputeSummary(updated) } };
}

function applyEvent(state: AppState, event: FlintEvent): AppState {
  if (!state.detail || event.runId !== state.activeRunId) return state;
  // Already covered by a persisted backfill: applying it twice would duplicate stream items.
  if (event.seq <= state.backfilledSeq) return state;

  const lastEventSeq = Math.max(state.lastEventSeq, event.seq);

  switch (event.type) {
    case "agent_text_delta":
      return {
        ...state,
        lastEventSeq,
        streams: appendStreamText(state.streams, event.agentId, "text", event.delta),
      };
    case "agent_thinking_delta":
      return {
        ...state,
        lastEventSeq,
        streams: appendStreamText(state.streams, event.agentId, "thinking", event.delta),
      };
    case "agent_tool_start":
      return {
        ...state,
        lastEventSeq,
        streams: pushStreamTool(state.streams, event.agentId, event.toolName, event.argsPreview, event.ts),
      };
    case "agent_tool_end":
      return {
        ...state,
        lastEventSeq,
        streams: completeStreamTool(
          state.streams,
          event.agentId,
          event.toolName,
          event.isError,
          event.resultPreview,
        ),
      };
    default:
      break;
  }

  const next = withDetail(state, (detail) => reduceDetailEvent(detail, event));
  const extra: Partial<AppState> = { lastEventSeq };

  if (!TIMELINE_SKIP.has(event.type)) extra.timeline = appendTimeline(state.timeline, event);

  switch (event.type) {
    case "budget_warning":
      extra.budgetWarning = {
        scope: event.scope,
        agentId: event.agentId,
        ratio: event.ratio,
        costUsd: event.costUsd,
        limitUsd: event.limitUsd,
        ts: event.ts,
      };
      break;
    case "run_failed":
    case "run_completed":
    case "run_aborted":
      extra.needsRefresh = true;
      break;
    default:
      break;
  }

  return { ...next, ...extra };
}

function applyRunSelection(state: AppState, runId: string | null): AppState {
  if (runId === state.activeRunId) return state;
  return {
    ...state,
    activeRunId: runId,
    detail: null,
    detailLoading: runId !== null,
    detailError: null,
    detailRequest: state.detailRequest + 1,
    timeline: [],
    lastEventSeq: 0,
    backfilledSeq: 0,
    streams: {},
    budgetWarning: null,
    liveAgentId: null,
    liveCenterTab: "map",
  };
}

function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "navigate":
      return { ...state, view: action.view, urlSyncMode: action.replace ? "replace" : "push" };
    case "open_run": {
      const withRun = applyRunSelection(state, action.runId);
      return {
        ...withRun,
        view: action.view,
        urlSyncMode: "push",
      };
    }
    case "sync_route": {
      const r = action.route;
      let next = state;
      if ((r.view === "live" || r.view === "findings") && r.runId !== undefined) {
        next = applyRunSelection(next, r.runId);
      }
      return {
        ...next,
        view: r.view,
        urlSyncMode: "pop",
        activeProjectId: r.view === "projects" ? (r.projectId ?? null) : next.activeProjectId,
        activeChatId: r.view === "chat" ? (r.chatId ?? null) : next.activeChatId,
        activeProviderId: r.view === "providers" ? (r.providerId ?? null) : next.activeProviderId,
        activeSkillSlug: r.view === "skills" ? (r.skillSlug ?? null) : next.activeSkillSlug,
        liveCenterTab: r.view === "live" ? (r.liveCenterTab ?? "map") : next.liveCenterTab,
        liveAgentId: r.view === "live" ? (r.liveAgentId ?? null) : next.liveAgentId,
        inbox:
          r.view === "findings"
            ? {
                tab: r.inboxTab ?? "high",
                severity: r.inboxSeverity ?? "all",
                query: r.inboxQuery ?? "",
                claimId: r.claimId ?? null,
              }
            : next.inbox,
      };
    }
    case "select_project":
      if (action.projectId === state.activeProjectId) return state;
      return {
        ...state,
        activeProjectId: action.projectId,
        urlSyncMode: action.replace ? "replace" : "push",
      };
    case "select_chat":
      if (action.chatId === state.activeChatId) return state;
      return {
        ...state,
        activeChatId: action.chatId,
        urlSyncMode: action.replace ? "replace" : "push",
      };
    case "select_provider":
      if (action.providerId === state.activeProviderId) return state;
      return {
        ...state,
        activeProviderId: action.providerId,
        urlSyncMode: action.replace ? "replace" : "push",
      };
    case "select_skill":
      if (action.skillSlug === state.activeSkillSlug) return state;
      return {
        ...state,
        activeSkillSlug: action.skillSlug,
        urlSyncMode: action.replace ? "replace" : "push",
      };
    case "open_new_audit":
      return { ...state, newAuditOpen: true, newAuditPrefill: action.prefill };
    case "close_new_audit":
      return { ...state, newAuditOpen: false };
    case "open_chat":
      return { ...state, view: "chat", chatIntent: action.intent, urlSyncMode: "push" };
    case "connection":
      return { ...state, connection: action.status };
    case "server_version":
      return { ...state, serverVersion: action.version };
    case "projects_loaded":
      return { ...state, projects: action.projects };
    case "runs_loading":
      return { ...state, runsLoading: true, runsError: null };
    case "runs_loaded":
      return { ...state, runs: action.runs, runsLoading: false, runsError: null };
    case "runs_failed":
      return { ...state, runsLoading: false, runsError: action.message };
    case "select_run": {
      if (action.runId === state.activeRunId) return state;
      return {
        ...applyRunSelection(state, action.runId),
        urlSyncMode: action.replace ? "replace" : "push",
      };
    }
    case "refresh_detail":
      return { ...state, detailRequest: state.detailRequest + 1 };
    case "detail_loading":
      return action.runId === state.activeRunId
        ? { ...state, detailLoading: true, detailError: null }
        : state;
    case "detail_loaded":
      return action.runId === state.activeRunId
        ? { ...state, detail: action.detail, detailLoading: false, detailError: null, needsRefresh: false }
        : state;
    case "detail_failed":
      return action.runId === state.activeRunId
        ? { ...state, detailLoading: false, detailError: action.message }
        : state;
    case "snapshot":
      return action.runId === state.activeRunId
        ? { ...state, detail: action.detail, detailLoading: false, detailError: null, needsRefresh: false }
        : state;
    case "events_backfilled": {
      if (action.runId !== state.activeRunId) return state;
      // Everything at or below the floor was already applied, either from the live
      // WebSocket stream or from an earlier backfill page — never hydrate it twice.
      const floor = Math.max(state.lastEventSeq, state.backfilledSeq);
      let nextTimeline = [...state.timeline];
      let nextStreams = { ...state.streams };
      let maxSeq = state.backfilledSeq;
      for (const ev of action.events) {
        maxSeq = Math.max(maxSeq, ev.seq);
        if (ev.seq <= floor) continue;
        switch (ev.type) {
          case "agent_text_delta":
            nextStreams = appendStreamText(nextStreams, ev.agentId, "text", ev.delta);
            break;
          case "agent_thinking_delta":
            nextStreams = appendStreamText(nextStreams, ev.agentId, "thinking", ev.delta);
            break;
          case "agent_tool_start":
            nextStreams = pushStreamTool(nextStreams, ev.agentId, ev.toolName, ev.argsPreview, ev.ts);
            break;
          case "agent_tool_end":
            nextStreams = completeStreamTool(nextStreams, ev.agentId, ev.toolName, ev.isError, ev.resultPreview);
            break;
          default:
            break;
        }
        if (!TIMELINE_SKIP.has(ev.type)) {
          nextTimeline.push({ key: `${ev.runId}:${ev.seq}:${ev.type}`, event: ev });
        }
      }
      nextTimeline.sort((a, b) => a.event.seq - b.event.seq);
      if (nextTimeline.length > MAX_TIMELINE) {
        nextTimeline = nextTimeline.slice(nextTimeline.length - MAX_TIMELINE);
      }
      return { ...state, timeline: nextTimeline, streams: nextStreams, backfilledSeq: maxSeq };
    }
    case "event":
      return applyEvent(state, action.event);
    case "set_inbox":
      return {
        ...state,
        inbox: { ...state.inbox, ...action.patch },
        urlSyncMode: action.replace ? "replace" : "push",
      };
    case "set_live_agent":
      return {
        ...state,
        liveAgentId: action.agentId,
        urlSyncMode: action.replace ? "replace" : "push",
      };
    case "set_live_tab":
      return {
        ...state,
        liveCenterTab: action.tab,
        urlSyncMode: action.replace ? "replace" : "push",
      };
    case "toast_push":
      return { ...state, toasts: [...state.toasts, action.toast].slice(-4) };
    case "toast_dismiss":
      return { ...state, toasts: state.toasts.filter((toast) => toast.id !== action.id) };
    default:
      return state;
  }
}

export interface RouteNavOptions {
  replace?: boolean;
}

export interface AppActions {
  navigate(view: ViewId, options?: RouteNavOptions): void;
  selectProject(projectId: string | null, options?: RouteNavOptions): void;
  selectChat(chatId: string | null, options?: RouteNavOptions): void;
  selectProvider(providerId: string | null, options?: RouteNavOptions): void;
  selectSkill(skillSlug: string | null, options?: RouteNavOptions): void;
  openNewAudit(prefill?: NewAuditPrefill | null): void;
  closeNewAudit(): void;
  openChat(intent?: { projectId?: string; runId?: string; agentRole?: RoleName; draft?: string }): void;
  selectRun(runId: string | null, options?: RouteNavOptions): void;
  openRun(runId: string, view?: ViewId): void;
  refreshProjects(): Promise<void>;
  refreshRuns(): Promise<void>;
  refreshDetail(): void;
  setInbox(patch: Partial<InboxFilter>, options?: RouteNavOptions): void;
  setLiveAgent(agentId: string | null, options?: RouteNavOptions): void;
  setLiveTab(tab: LiveCenterTab, options?: RouteNavOptions): void;
  notify(tone: ToastTone, title: string, description?: string): void;
  dismissToast(id: number): void;
}

interface AppContextValue {
  state: AppState;
  actions: AppActions;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, undefined, createInitialState);
  const socketRef = useRef<FlintSocket | null>(null);

  useEffect(() => {
    const onPopState = () => {
      dispatch({
        type: "sync_route",
        route: parseRoute(window.location.pathname, window.location.search),
      });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const routeUrl = buildRoute(state);

  useEffect(() => {
    document.title = routeTitle(state.view);
    if (state.urlSyncMode === "pop") return;
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (routeUrl === currentUrl) return;
    if (state.urlSyncMode === "push") {
      window.history.pushState(null, "", routeUrl);
    } else {
      window.history.replaceState(null, "", routeUrl);
    }
  }, [routeUrl, state.view, state.urlSyncMode]);

  const notify = useCallback((tone: ToastTone, title: string, description?: string) => {
    dispatch({ type: "toast_push", toast: { id: ++toastSeq, tone, title, description } });
  }, []);

  const handleMessage = useCallback(
    (message: WsServerMessage) => {
      switch (message.type) {
        case "hello":
          dispatch({ type: "server_version", version: message.version });
          break;
        case "pong":
          break;
        case "snapshot":
          dispatch({
            type: "snapshot",
            runId: message.runId,
            detail: normalizeRunDetail(message.detail, "ws:snapshot"),
          });
          break;
        case "event":
          dispatch({ type: "event", event: message.event });
          break;
        case "runs_updated":
          dispatch({ type: "runs_loaded", runs: normalizeRuns(message.runs) });
          break;
        case "error":
          notify("danger", "事件流错误", errorMessage(message.message));
          break;
        default:
          break;
      }
    },
    [notify],
  );

  useEffect(() => {
    const socket = new FlintSocket({
      onMessage: handleMessage,
      onStatus: (status) => dispatch({ type: "connection", status }),
    });
    socketRef.current = socket;
    socket.connect();

    const controller = new AbortController();
    api
      .listProjects(controller.signal)
      .then((projects) => dispatch({ type: "projects_loaded", projects }))
      .catch(() => {
        // Non-fatal: ProjectsView surfaces its own error state if needed
      });
    api
      .listRuns(controller.signal)
      .then((runs) => dispatch({ type: "runs_loaded", runs }))
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        dispatch({ type: "runs_failed", message: errorMessage(error) });
      });

    return () => {
      controller.abort();
      socket.dispose();
      socketRef.current = null;
    };
  }, [handleMessage]);

  const activeRunId = state.activeRunId;
  const detailRequest = state.detailRequest;
  const connectionStatus = state.connection;

  useEffect(() => {
    const socket = socketRef.current;
    if (!activeRunId) return;
    socket?.subscribe(activeRunId);
    return () => {
      socket?.unsubscribe(activeRunId);
    };
  }, [activeRunId]);

  useEffect(() => {
    if (!activeRunId) return;
    const controller = new AbortController();
    dispatch({ type: "detail_loading", runId: activeRunId });
    api
      .getRun(activeRunId, controller.signal)
      .then((detail) => dispatch({ type: "detail_loaded", runId: activeRunId, detail }))
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        dispatch({ type: "detail_failed", runId: activeRunId, message: errorMessage(error) });
      });

    // Backfill persisted events.jsonl on run select / reconnect so the timeline and the
    // per-agent tool streams survive reloads. Text + thinking deltas are excluded: they
    // are the bulk of the file and the UI only needs milestones and tool calls here.
    void (async () => {
      try {
        let offset = 0;
        const collected: FlintEvent[] = [];
        for (let page = 0; page < 10; page += 1) {
          const batch = await api.getRunEvents(activeRunId, offset, 1000, controller.signal, {
            excludeDeltas: true,
            excludeTelemetry: true,
          });
          collected.push(...batch.events);
          if (batch.nextOffset >= batch.total || batch.events.length === 0) break;
          offset = batch.nextOffset;
        }
        if (!controller.signal.aborted && collected.length > 0) {
          dispatch({ type: "events_backfilled", runId: activeRunId, events: collected });
        }
      } catch {
        // Ignore abort / offline errors during backfill
      }
    })();

    return () => controller.abort();
  }, [activeRunId, detailRequest, connectionStatus === "open"]);

  const needsRefresh = state.needsRefresh;
  useEffect(() => {
    if (!needsRefresh || !activeRunId) return;
    let cancelled = false;
    api
      .getRun(activeRunId)
      .then((detail) => {
        if (!cancelled) dispatch({ type: "detail_loaded", runId: activeRunId, detail });
      })
      .catch(() => {
        /* the run is already terminal; a failed silent refresh must not raise noise */
      });
    return () => {
      cancelled = true;
    };
  }, [needsRefresh, activeRunId]);

  const actions = useMemo<AppActions>(
    () => ({
      navigate: (view, options) => dispatch({ type: "navigate", view, replace: options?.replace }),
      selectProject: (projectId, options) =>
        dispatch({ type: "select_project", projectId, replace: options?.replace }),
      selectChat: (chatId, options) =>
        dispatch({ type: "select_chat", chatId, replace: options?.replace }),
      selectProvider: (providerId, options) =>
        dispatch({ type: "select_provider", providerId, replace: options?.replace }),
      selectSkill: (skillSlug, options) =>
        dispatch({ type: "select_skill", skillSlug, replace: options?.replace }),
      openNewAudit: (prefill = null) => dispatch({ type: "open_new_audit", prefill }),
      closeNewAudit: () => dispatch({ type: "close_new_audit" }),
      openChat: (intent = {}) =>
        dispatch({ type: "open_chat", intent: { ...intent, nonce: ++chatNonce } }),
      selectRun: (runId, options) => dispatch({ type: "select_run", runId, replace: options?.replace }),
      openRun: (runId, view = "live") => dispatch({ type: "open_run", runId, view }),
      refreshProjects: async () => {
        try {
          dispatch({ type: "projects_loaded", projects: await api.listProjects() });
        } catch {
          // Views with useProjects surface errors locally
        }
      },
      refreshRuns: async () => {
        dispatch({ type: "runs_loading" });
        try {
          dispatch({ type: "runs_loaded", runs: await api.listRuns() });
        } catch (error) {
          dispatch({ type: "runs_failed", message: errorMessage(error) });
        }
      },
      refreshDetail: () => dispatch({ type: "refresh_detail" }),
      setInbox: (patch, options) => dispatch({ type: "set_inbox", patch, replace: options?.replace }),
      setLiveAgent: (agentId, options) =>
        dispatch({ type: "set_live_agent", agentId, replace: options?.replace }),
      setLiveTab: (tab, options) => dispatch({ type: "set_live_tab", tab, replace: options?.replace }),
      notify,
      dismissToast: (id) => dispatch({ type: "toast_dismiss", id }),
    }),
    [notify],
  );

  const value = useMemo<AppContextValue>(() => ({ state, actions }), [state, actions]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const context = useContext(AppContext);
  if (!context) throw new Error("useApp must be used inside <AppProvider>");
  return context;
}
