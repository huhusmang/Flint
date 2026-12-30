import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  Box,
  Compass,
  FlaskConical,
  MessageSquare,
  RefreshCw,
  Scale,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import { AgentTree } from "./live/AgentTree";
import { BlackboardPane, countBoardArtifacts } from "./live/BlackboardPane";
import { EventTimeline } from "./live/EventTimeline";
import { ExecutionMap } from "./live/ExecutionMap";
import { LiveStream } from "./live/LiveStream";
import { ReportPanel } from "./live/ReportPanel";
import { RunStatusBar } from "./live/RunStatusBar";
import { SteerComposer } from "./live/SteerComposer";
import { SideChatDrawer } from "../components/SideChatDrawer";
import { PageHeader } from "../components/ui/PageHeader";
import { Button, EmptyState, ErrorNotice, Skeleton, Tabs, cx } from "../components/ui/primitives";
import { agentDisplayTitle, isRunLive, leadNode } from "../lib/derive";
import { useI18n } from "../lib/i18n";
import { useApp, type LiveCenterTab } from "../lib/store";
import { useMediaQuery } from "../lib/useMediaQuery";
import type { AgentTaskRecord, RoleName } from "../types/domain";

type NarrowPane = "agents" | "center";

/** Global-scope tabs only: a single node never masquerades as a global view. */
const GLOBAL_TAB_IDS = ["map", "timeline", "board", "report"] as const satisfies readonly LiveCenterTab[];

const NARROW_TAB_IDS: readonly NarrowPane[] = ["agents", "center"];

const ROLE_ICON: Record<RoleName, LucideIcon> = {
  lead: Compass,
  investigator: Search,
  adversary: Scale,
  provisioner: Box,
  verifier: FlaskConical,
};

/** The header every non-detail state shares, so the live view never loses its 52px grammar. */
function IdleHeader() {
  const { state, actions } = useApp();
  const { t } = useI18n();
  return (
    <PageHeader
      title={t("nav.live")}
      actions={
        <>
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw className="size-3.5" />}
            loading={state.runsLoading}
            onClick={() => void actions.refreshRuns()}
          >
            {t("action.refresh")}
          </Button>
          <Button size="sm" variant="primary" onClick={() => actions.openNewAudit()}>
            {t("action.newAudit")}
          </Button>
        </>
      }
    />
  );
}

export function LiveView() {
  const { state, actions } = useApp();
  const { locale, t } = useI18n();
  const wide = useMediaQuery("(min-width: 1200px)");
  const [pane, setPane] = useState<NarrowPane>("center");
  const [sideChatOpen, setSideChatOpen] = useState(false);
  const [sideChatAgent, setSideChatAgent] = useState<AgentTaskRecord | null>(null);

  useEffect(() => {
    if (state.activeRunId || state.runs.length === 0) return;
    const latest = [...state.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    if (latest) actions.selectRun(latest.runId, { replace: true });
  }, [state.activeRunId, state.runs, actions]);

  const detail = state.detail;

  useEffect(() => {
    setSideChatOpen(false);
    setSideChatAgent(null);
  }, [detail?.summary.runId]);

  const selectedAgent = useMemo(() => {
    void locale;
    if (!detail || state.liveAgentId === null) return null;
    return detail.agents.find((agent) => agent.agentId === state.liveAgentId) ?? leadNode(detail);
  }, [detail, state.liveAgentId, locale]);

  const globalTabs = useMemo(
    () => GLOBAL_TAB_IDS.map((id) => ({ id, label: t(`live.tab.${id}` as const) })),
    [t],
  );

  const narrowTabs = useMemo(
    () => NARROW_TAB_IDS.map((id) => ({ id, label: t(`live.narrow.${id}` as const) })),
    [t],
  );

  if (state.detailError) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <IdleHeader />
        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          <ErrorNotice message={state.detailError} onRetry={actions.refreshDetail} />
        </div>
      </div>
    );
  }

  if (!detail) {
    if (!state.runsLoading && state.runs.length === 0) {
      return (
        <div className="flex h-full min-h-0 flex-col">
          <IdleHeader />
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <EmptyState icon={<Activity className="size-6" />} title={t("live.empty.noRuns")} />
          </div>
        </div>
      );
    }
    return (
      <div className="flex h-full min-h-0 flex-col">
        <IdleHeader />
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
          <Skeleton className="h-16 w-full" />
          <div className="grid gap-3 lg:grid-cols-3">
            <Skeleton className="h-64" />
            <Skeleton className="h-64" />
            <Skeleton className="h-64" />
          </div>
        </div>
      </div>
    );
  }

  const live = isRunLive(detail.summary);
  const agent = selectedAgent ?? leadNode(detail);
  const contextAgent = selectedAgent ?? (state.liveCenterTab === "stream" ? agent : null);
  const ContextIcon = contextAgent ? ROLE_ICON[contextAgent.role] : null;

  const selectAgent = (agentId: string | null) => {
    actions.setLiveAgent(agentId);
    actions.setLiveTab(agentId === null ? "timeline" : "stream");
    if (!wide) setPane("center");
  };

  const clearSelection = () => {
    actions.setLiveAgent(null);
    if (state.liveCenterTab === "stream") actions.setLiveTab("map");
  };

  const openClaim = (claimId: string) => {
    actions.openRun(detail.summary.runId, "findings");
    actions.setInbox({ claimId, tab: "high", severity: "all", query: "" });
  };

  const artifactsCount = countBoardArtifacts(detail);

  const center = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-line px-4">
        <Tabs
          compact
          items={globalTabs.map((tab) =>
            tab.id === "timeline"
              ? { ...tab, count: state.timeline.length }
              : tab.id === "board"
                ? { ...tab, count: artifactsCount }
                : tab,
          )}
          value={state.liveCenterTab}
          onChange={actions.setLiveTab}
        />

        {contextAgent && ContextIcon ? (
          <>
            <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-line" />
            <div
              className={cx(
                "relative flex h-9 min-w-0 shrink items-center gap-1 border-b-2 transition-colors duration-150",
                state.liveCenterTab === "stream"
                  ? "border-ink text-ink"
                  : "border-transparent text-muted hover:text-ink",
              )}
            >
              <button
                type="button"
                aria-pressed={state.liveCenterTab === "stream"}
                onClick={() => actions.setLiveTab("stream")}
                className="flint-focus flex min-w-0 items-center gap-1.5 text-[12px] whitespace-nowrap"
              >
                <ContextIcon className="size-3.5 shrink-0 text-faint" />
                <span className="max-w-[180px] truncate">{agentDisplayTitle(contextAgent)}</span>
              </button>
              <button
                type="button"
                aria-label={t("live.context.sideChatAria")}
                title={t("live.context.sideChatAria")}
                onClick={() => {
                  setSideChatAgent(contextAgent);
                  setSideChatOpen(true);
                }}
                className="flint-focus flex size-4 shrink-0 items-center justify-center rounded text-faint transition-colors duration-150 hover:bg-hover hover:text-ink"
              >
                <MessageSquare className="size-3" />
              </button>
              <button
                type="button"
                aria-label={t("live.context.clearSelectionAria")}
                onClick={clearSelection}
                className="flint-focus flex size-4 shrink-0 items-center justify-center rounded text-faint transition-colors duration-150 hover:bg-hover hover:text-ink"
              >
                <X className="size-3" />
              </button>
            </div>
          </>
        ) : null}
      </div>

      <div className="min-h-0 flex-1">
        {state.liveCenterTab === "map" ? (
          <ExecutionMap
            detail={detail}
            selectedAgentId={state.liveAgentId}
            onSelectAgent={(agentId) => selectAgent(agentId)}
            onOpenClaim={openClaim}
          />
        ) : state.liveCenterTab === "timeline" ? (
          <EventTimeline
            entries={state.timeline}
            agents={detail.agents}
            selectedAgentId={state.liveAgentId}
          />
        ) : state.liveCenterTab === "board" ? (
          <BlackboardPane detail={detail} />
        ) : state.liveCenterTab === "stream" ? (
          <LiveStream
            agent={agent}
            runId={detail.summary.runId}
            live={live}
            items={state.streams[agent.agentId] ?? []}
          />
        ) : (
          <ReportPanel markdown={detail.reportMarkdown} runId={detail.summary.runId} live={live} />
        )}
      </div>
    </div>
  );

  const tree = (
    <AgentTree
      detail={detail}
      selectedId={state.liveCenterTab === "stream" ? agent.agentId : null}
      timelineActive={state.liveAgentId === null && state.liveCenterTab === "timeline"}
      eventCount={state.timeline.length}
      onSelect={selectAgent}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <RunStatusBar
        detail={detail}
        onOpenSideChat={() => {
          setSideChatAgent(state.liveCenterTab === "stream" ? agent : null);
          setSideChatOpen(true);
        }}
      />

      {wide ? (
        <div className="grid min-h-0 flex-1 grid-cols-[264px_minmax(0,1fr)] divide-x divide-line">
          <div className="min-h-0 overflow-hidden">{tree}</div>
          <div className="min-h-0 overflow-hidden">{center}</div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 border-b border-line px-4">
            <Tabs items={narrowTabs} value={pane} onChange={setPane} />
          </div>
          <div className="min-h-0 flex-1 overflow-hidden">
            {pane === "agents" ? tree : center}
          </div>
        </div>
      )}

      {live ? <SteerComposer detail={detail} focusedAgentId={state.liveAgentId} /> : null}

      <SideChatDrawer
        open={sideChatOpen}
        onClose={() => setSideChatOpen(false)}
        runId={detail.summary.runId}
        detail={detail}
        focusAgent={sideChatAgent}
      />
    </div>
  );
}
