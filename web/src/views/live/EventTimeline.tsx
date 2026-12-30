import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  Ban,
  CheckCircle2,
  FileText,
  FlaskConical,
  Gavel,
  MessageSquare,
  NotebookPen,
  Play,
  RotateCcw,
  Scale,
  ShieldCheck,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { AnchorList } from "../../components/AnchorList";
import { MarkdownView } from "../../components/MarkdownView";
import { EmptyState, Pill, cx, type Tone } from "../../components/ui/primitives";
import {
  ADVERSARY_VERDICT_LABELS,
  DELIVERY_LABELS,
  LEAD_STATE_LABELS,
  ROLE_LABELS,
  SEVERITY_LABELS,
  VERIFICATION_LABELS,
  VERIFICATION_TIER_LABELS,
  agentDisplayTitle,
} from "../../lib/derive";
import { scrubHostPaths } from "../../lib/errors";
import { formatTime, formatUsd } from "../../lib/format";
import { t, useI18n } from "../../lib/i18n";
import { compactHostPaths } from "../../lib/paths";
import { runProjectName } from "../../lib/projectDisplay";
import { useApp, type TimelineEntry } from "../../lib/store";
import type { ProjectRecord } from "../../types/contract";
import type { AgentTaskRecord, FlintEvent } from "../../types/domain";

type Category = "lifecycle" | "agents" | "blackboard" | "verdicts" | "steer" | "budget";

const CATEGORY_IDS: readonly (Category | "all")[] = [
  "all",
  "lifecycle",
  "agents",
  "blackboard",
  "verdicts",
  "steer",
  "budget",
];

interface Described {
  category: Category;
  icon: LucideIcon;
  tone: Tone;
  title: string;
  badge?: string;
  detail?: string;
  anchors?: string[];
  agentId?: string;
}

function describe(
  event: FlintEvent,
  projects: readonly ProjectRecord[],
  translate: typeof t = t,
): Described | null {
  switch (event.type) {
    case "run_started":
      return {
        category: "lifecycle",
        icon: Play,
        tone: "info",
        title: translate("live.event.runStarted", {
          project: runProjectName({ repoPath: event.repoPath }, projects),
        }),
        badge: event.freshRound ? translate("live.event.freshRound") : undefined,
        detail: event.sameFamilyWarning ? translate("live.event.sameFamilyWarning") : undefined,
      };
    case "run_resumed":
      return {
        category: "lifecycle",
        icon: RotateCcw,
        tone: "info",
        title: translate("live.event.runResumed"),
        detail: translate("live.event.runResumedDetail", {
          facts: event.existingFacts,
          claims: event.existingClaims,
        }),
      };
    case "run_completed":
      return {
        category: "lifecycle",
        icon: CheckCircle2,
        tone: "ok",
        title: translate("live.event.runCompleted"),
        badge: formatUsd(event.totalCostUsd),
        detail: event.summary,
      };
    case "run_failed":
      return {
        category: "lifecycle",
        icon: XCircle,
        tone: "danger",
        title: translate("live.event.runFailed"),
        detail: scrubHostPaths(event.error),
      };
    case "run_aborted":
      return {
        category: "lifecycle",
        icon: Ban,
        tone: "warn",
        title: translate("live.event.runAborted"),
        detail: scrubHostPaths(event.reason),
      };
    case "lead_state_changed":
      return {
        category: "lifecycle",
        icon: ShieldCheck,
        tone: "neutral",
        title: `${ROLE_LABELS.lead} → ${LEAD_STATE_LABELS[event.workState]}`,
        detail: event.reason,
      };
    case "agent_queued":
      return {
        category: "agents",
        icon: Play,
        tone: "neutral",
        title: translate("live.event.agentQueued", { role: ROLE_LABELS[event.agent.role] }),
        agentId: event.agent.agentId,
        detail: event.agent.brief || event.agent.title,
      };
    case "agent_started":
      return {
        category: "agents",
        icon: Play,
        tone: "info",
        title: translate("live.event.agentStarted", { role: ROLE_LABELS[event.role] }),
        badge: event.family,
        agentId: event.agentId,
        detail: event.model,
      };
    case "agent_completed":
      return {
        category: "agents",
        icon: CheckCircle2,
        tone: "ok",
        title: translate("live.event.agentCompleted", { role: ROLE_LABELS[event.role] }),
        badge: event.costUsd > 0 ? formatUsd(event.costUsd) : undefined,
        agentId: event.agentId,
        detail: event.summary,
      };
    case "agent_failed":
      return {
        category: "agents",
        icon: XCircle,
        tone: "danger",
        title: translate("live.event.agentFailed", { role: ROLE_LABELS[event.role] }),
        agentId: event.agentId,
        detail: scrubHostPaths(event.error),
      };
    case "agent_cancelled":
      return {
        category: "agents",
        icon: Ban,
        tone: "warn",
        title: translate("live.event.agentCancelled", { role: ROLE_LABELS[event.role] }),
        agentId: event.agentId,
        detail: scrubHostPaths(event.reason),
      };
    case "fact_written":
      return {
        category: "blackboard",
        icon: FileText,
        tone: "neutral",
        title: translate("live.event.factWritten", { title: event.fact.title }),
        agentId: event.fact.authorId,
        detail: event.fact.relPath,
        anchors: event.fact.anchors,
      };
    case "fact_superseded":
      return {
        category: "blackboard",
        icon: FileText,
        tone: "warn",
        title: translate("live.event.factSuperseded", { id: event.factId }),
        badge: translate("live.event.supersededBy", { id: event.supersededBy }),
        detail: event.reason,
      };
    case "watchdog_alert":
      return {
        category: "agents",
        icon: AlertTriangle,
        tone: "warn",
        title: translate("live.event.watchdogAlert", { role: ROLE_LABELS[event.role] }),
        agentId: event.agentId,
        detail: scrubHostPaths(event.detail),
      };
    case "claim_submitted":
      return {
        category: "blackboard",
        icon: Gavel,
        tone: "neutral",
        title: translate("live.event.claimSubmitted", { title: event.claim.title }),
        badge: SEVERITY_LABELS[event.claim.severity],
        agentId: event.claim.authorId,
        detail: event.claim.relPath,
        anchors: event.claim.anchors,
      };
    case "claim_duplicated":
      return {
        category: "blackboard",
        icon: Gavel,
        tone: "neutral",
        title: translate("live.event.claimDuplicated", { id: event.claimId }),
        badge: translate("claimStatus.mergedInto", { id: event.duplicateOf }),
        detail: event.reason,
      };
    case "note_written":
      return {
        category: "blackboard",
        icon: NotebookPen,
        tone: "neutral",
        title: translate("live.event.noteWritten"),
        agentId: event.agentId,
      };
    case "adversary_verdict":
      return {
        category: "verdicts",
        icon: Scale,
        tone:
          event.result.verdict === "PASS"
            ? "ok"
            : event.result.verdict === "REJECT"
              ? "danger"
              : "warn",
        title: translate("live.event.adversaryVerdict", {
          verdict: ADVERSARY_VERDICT_LABELS[event.result.verdict],
        }),
        badge: event.result.heterogeneous
          ? translate("live.event.heterogeneous")
          : translate("live.event.sameFamily"),
        agentId: event.result.agentId,
        detail: event.result.summary,
        anchors: event.result.counterEvidenceAnchors,
      };
    case "verification_result":
      return {
        category: "verdicts",
        icon: FlaskConical,
        tone:
          event.result.verdict === "CONFIRMED"
            ? "ok"
            : event.result.verdict === "REFUTED"
              ? "danger"
              : "warn",
        title: translate("live.event.verificationResult", {
          verdict: VERIFICATION_LABELS[event.result.verdict],
        }),
        badge: VERIFICATION_TIER_LABELS[event.result.tier],
        agentId: event.result.agentId,
        detail: event.result.summary,
      };
    case "replay_check":
      return {
        category: "verdicts",
        icon: ShieldCheck,
        tone: event.passed ? "ok" : "danger",
        title: event.passed ? translate("live.event.replayPassed") : translate("live.event.replayFailed"),
        badge: `exit_code: ${event.exitCode}`,
      };
    case "runtime_ready": {
      const ok = event.runtime.status === "ready" && event.runtime.bootVerifiedOffline;
      return {
        category: "agents",
        icon: FlaskConical,
        tone: ok ? "ok" : "warn",
        title: ok
          ? translate("live.event.runtimeReady", { profile: event.runtime.profile })
          : translate("live.event.runtimeBlocked", { profile: event.runtime.profile }),
        badge: ok ? translate("live.event.offlineBootVerified") : translate("live.event.buildBlocked"),
        agentId: event.runtime.agentId,
        detail: [event.runtime.image, event.runtime.serviceUrl, event.runtime.summary]
          .filter(Boolean)
          .join(" · "),
      };
    }
    case "coverage_review":
      return {
        category: "verdicts",
        icon: Scale,
        tone: event.hasGaps ? "warn" : "ok",
        title: event.hasGaps
          ? translate("live.event.coverageGaps")
          : translate("live.event.coverageSufficient"),
        badge: event.model,
        detail: event.opinion,
      };
    case "prompt_delivered":
      return {
        category: "steer",
        icon: MessageSquare,
        tone: "info",
        title:
          event.source === "human"
            ? translate("live.event.humanPromptDelivered")
            : translate("live.event.leadPromptDelivered"),
        badge: DELIVERY_LABELS[event.behavior],
        agentId: event.targetAgentId,
        detail: event.message,
      };
    case "budget_warning":
      return {
        category: "budget",
        icon: AlertTriangle,
        tone: "warn",
        title: translate("live.event.budgetWarning", {
          scope:
            event.scope === "global"
              ? translate("live.budgetScope.global")
              : translate("live.budgetScope.child"),
        }),
        badge: `${formatUsd(event.costUsd)} / ${formatUsd(event.limitUsd)}`,
        agentId: event.agentId,
      };
    case "ask_completed":
      return {
        category: "verdicts",
        icon: MessageSquare,
        tone: "info",
        title: translate("live.event.askCompleted", { role: ROLE_LABELS[event.entry.role] }),
        agentId: event.entry.agentId,
        detail: translate("live.event.askDetail", {
          question: event.entry.question,
          answer: event.entry.answer,
        }),
      };
    default:
      return null;
  }
}

const TONE_ICON: Record<Tone, string> = {
  neutral: "text-faint",
  ok: "text-ok",
  danger: "text-danger",
  warn: "text-warn",
  info: "text-info",
};

const DETAIL_CLAMP_LINES = 3;

/** Collapsed previews stay prose-clean: no raw `##` markers, emphasis or backticks. */
function plainify(text: string): string {
  return text
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^\s*[-*+]\s+/gm, "· ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function TimelineDetail({ text }: { text: string }) {
  const { t: translate } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const safe = useMemo(() => compactHostPaths(text), [text]);
  const preview = useMemo(() => plainify(safe), [safe]);
  const collapsible = preview.length > 200 || preview.split("\n").length > DETAIL_CLAMP_LINES;

  if (!preview) return null;

  return (
    <div className="mt-1">
      {expanded ? (
        <MarkdownView content={safe} className="flint-prose-compact" />
      ) : (
        <p
          className={cx(
            "text-[12px] leading-relaxed break-words whitespace-pre-wrap text-muted",
            collapsible && "line-clamp-3",
          )}
        >
          {preview}
        </p>
      )}
      {collapsible ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className="flint-focus mt-1 text-[11.5px] text-faint transition-colors duration-150 hover:text-ink"
        >
          {expanded ? translate("live.timeline.collapse") : translate("live.timeline.expand")}
        </button>
      ) : null}
    </div>
  );
}

export function EventTimeline({
  entries,
  agents,
  selectedAgentId = null,
}: {
  entries: TimelineEntry[];
  agents: AgentTaskRecord[];
  /** The single-node context currently selected in the workbench, if any. */
  selectedAgentId?: string | null;
}) {
  const { locale, t: translate } = useI18n();
  const [category, setCategory] = useState<Category | "all">("all");
  const [scope, setScope] = useState<"all" | "agent">("all");
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);

  const selectedAgent = useMemo(
    () => (selectedAgentId ? (agents.find((agent) => agent.agentId === selectedAgentId) ?? null) : null),
    [agents, selectedAgentId],
  );

  useEffect(() => {
    if (!selectedAgent) setScope("all");
  }, [selectedAgent]);

  const agentLabels = useMemo(() => {
    void locale;
    const map = new Map<string, string>();
    for (const agent of agents) map.set(agent.agentId, agentDisplayTitle(agent));
    return map;
  }, [agents, locale]);

  const { state } = useApp();
  const described = useMemo(
    () =>
      entries
        .map((entry) => ({
          key: entry.key,
          ts: entry.event.ts,
          item: describe(entry.event, state.projects, translate),
        }))
        .filter((row): row is { key: string; ts: string; item: Described } => row.item !== null),
    [entries, state.projects, translate],
  );

  const scoped = useMemo(
    () =>
      scope === "agent" && selectedAgent
        ? described.filter((row) => row.item.agentId === selectedAgent.agentId)
        : described,
    [described, scope, selectedAgent],
  );

  const counts = useMemo(() => {
    const map: Record<string, number> = { all: scoped.length };
    for (const row of scoped) map[row.item.category] = (map[row.item.category] ?? 0) + 1;
    return map;
  }, [scoped]);

  const filtered = useMemo(
    () => (category === "all" ? scoped : scoped.filter((row) => row.item.category === category)),
    [scoped, category],
  );

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !pinned) return;
    element.scrollTop = element.scrollHeight;
  }, [filtered.length, pinned]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    setPinned(distance < 48);
  };

  const jumpToLatest = () => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    setPinned(true);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b border-line px-4 py-2">
        <div className="flint-scrollbar-none flex min-w-0 items-center gap-1 overflow-x-auto">
          {CATEGORY_IDS.map((tabId) => {
            const active = tabId === category;
            return (
              <button
                key={tabId}
                type="button"
                aria-pressed={active}
                onClick={() => setCategory(tabId)}
                className={cx(
                  "flint-focus inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-[12px] whitespace-nowrap transition-[background-color,color] duration-150",
                  active ? "bg-active font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
                )}
              >
                {translate(`live.timeline.cat.${tabId}` as const)}
                <span className="font-mono text-[11px] tabular-nums text-faint">
                  {counts[tabId] ?? 0}
                </span>
              </button>
            );
          })}
        </div>

        {selectedAgent ? (
          <div
            role="group"
            aria-label={translate("live.timeline.scopeAria")}
            className="ml-auto flex shrink-0 items-center gap-1 rounded-full bg-subtle p-0.5"
          >
            <button
              type="button"
              aria-pressed={scope === "all"}
              onClick={() => setScope("all")}
              className={cx(
                "flint-focus h-6 rounded-full px-2 text-[12px] whitespace-nowrap transition-[background-color,color] duration-150",
                scope === "all" ? "bg-elevated font-medium text-ink ring-1 ring-line" : "text-muted hover:text-ink",
              )}
            >
              {translate("live.timeline.scopeAll")}
            </button>
            <button
              type="button"
              aria-pressed={scope === "agent"}
              onClick={() => setScope("agent")}
              className={cx(
                "flint-focus h-6 max-w-[180px] rounded-full px-2 text-[12px] whitespace-nowrap transition-[background-color,color] duration-150",
                scope === "agent" ? "bg-elevated font-medium text-ink ring-1 ring-line" : "text-muted hover:text-ink",
              )}
              title={translate("live.timeline.scopeOnly", { agent: agentDisplayTitle(selectedAgent) })}
            >
              <span className="block truncate">
                {translate("live.timeline.scopeOnly", { agent: agentDisplayTitle(selectedAgent) })}
              </span>
            </button>
          </div>
        ) : (
          <span className="ml-auto shrink-0 text-[11.5px] text-faint">
            {translate("live.timeline.scopeAll")}
          </span>
        )}
      </div>

      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-y-auto">
          {filtered.length === 0 ? (
            <EmptyState
              title={
                category === "all"
                  ? translate("live.timeline.emptyAll")
                  : translate("live.timeline.emptyCategory")
              }
            />
          ) : (
            <ol className="py-1">
              {filtered.map((row) => {
                const { item } = row;
                const Icon = item.icon;
                const agentLabel = item.agentId ? agentLabels.get(item.agentId) : undefined;
                return (
                  <li key={row.key} className="relative flex gap-3 px-4 py-2.5 hover:bg-hover/60">
                    <div className="relative flex w-5 shrink-0 justify-center">
                      <span
                        aria-hidden="true"
                        className="absolute top-0 bottom-0 left-1/2 w-px -translate-x-1/2 bg-line"
                      />
                      <span className="relative z-10 mt-0.5 flex size-5 items-center justify-center rounded-full bg-canvas">
                        <Icon className={cx("size-3.5", TONE_ICON[item.tone])} />
                      </span>
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-[13px] text-ink">{compactHostPaths(item.title)}</span>
                        {item.badge ? (
                          <Pill tone={item.tone} mono>
                            {item.badge}
                          </Pill>
                        ) : null}
                        {agentLabel ? <Pill tone="neutral">{agentLabel}</Pill> : null}
                        <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-faint">
                          {formatTime(row.ts)}
                        </span>
                      </div>
                      {item.detail ? <TimelineDetail text={item.detail} /> : null}
                      {item.anchors && item.anchors.length > 0 ? (
                        <div className="mt-1.5">
                          <AnchorList anchors={item.anchors} />
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </div>

        {!pinned && filtered.length > 0 ? (
          <button
            type="button"
            onClick={jumpToLatest}
            className="flint-focus absolute right-4 bottom-4 inline-flex items-center gap-1.5 rounded-full border border-line bg-elevated px-3 py-1.5 text-[12px] text-ink shadow-pop transition-colors duration-150 hover:bg-hover"
          >
            <ArrowDown className="size-3.5" />
            {translate("live.jumpToLatest")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
