import { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  ChevronRight,
  FolderGit,
  MessageSquare,
  Play,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { FreshRoundDrawer } from "../components/FreshRoundDrawer";
import { RunTable } from "../components/RunTable";
import { PageHeader } from "../components/ui/PageHeader";
import { PopoverMenu, PopoverPill, type PopoverGroup } from "../components/ui/PopoverMenu";
import {
  Button,
  EmptyState,
  ErrorNotice,
  LeadStatePill,
  LiveDot,
  Pill,
  SeverityDot,
  SeverityPill,
  Skeleton,
  cx,
  type Tone,
} from "../components/ui/primitives";
import { api } from "../lib/api";
import {
  ATTACKER_CLASS_LABELS,
  ROLE_LABELS,
  SEVERITY_LABELS,
  SEVERITY_ORDER,
  claimStatusLabel,
  countByTier,
  evidenceTier,
  isLocalReproduced,
  isRealServiceConfirmed,
  isRunLive,
  matchesInboxTab,
  sortClaims,
  type EvidenceTier,
} from "../lib/derive";
import {
  formatDuration,
  formatRelative,
  formatTokens,
  formatUsd,
  shortId,
} from "../lib/format";
import { useI18n } from "../lib/i18n";
import { latestProjectRuns, projectHasRun, projectSourceSummary, runProjectName } from "../lib/projectDisplay";
import { buildRunPopoverGroups } from "../lib/runMenu";
import { useApp } from "../lib/store";
import { useNow } from "../lib/useNow";
import { useProjects } from "../lib/useProjects";
import { useRunDetail } from "../lib/useRunDetail";
import type { ChatSessionSummary, ProjectRecord, RunSummary } from "../types/contract";
import type { ClaimRecord, Severity } from "../types/domain";

const MAX_OVERVIEW_FINDINGS = 6;
const MAX_OVERVIEW_PROJECTS = 6;
const MAX_OVERVIEW_CHATS = 4;

const SEVERITY_BAR_CLASS: Record<Severity, string> = {
  critical: "bg-danger",
  high: "bg-warn",
  medium: "bg-info",
  low: "bg-faint",
};

const TIER_TONE: Record<EvidenceTier, Tone> = {
  confirmed: "ok",
  env_blocked: "warn",
  static_pass: "neutral",
  pending: "neutral",
  excluded: "danger",
};

function cleanClaimTitle(raw: string): string {
  return raw
    .replace(/^#+\s*/, "")
    .replace(/^\[SEVERITY:\s*[^\]]+\]\s*/i, "")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function compactAnchor(anchor: string): string {
  const parts = anchor.split("/");
  if (parts.length <= 2) return anchor;
  return `…/${parts.slice(-2).join("/")}`;
}

function runElapsedSeconds(run: RunSummary, now: number): number {
  if (isRunLive(run)) {
    const start = Date.parse(run.startedAt);
    if (Number.isFinite(start)) return Math.max(0, Math.round((now - start) / 1000));
  }
  if (typeof run.elapsedSec === "number" && run.elapsedSec > 0) return run.elapsedSec;
  const start = Date.parse(run.startedAt);
  const end = Date.parse(run.updatedAt);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return Math.round((end - start) / 1000);
  }
  return 0;
}

function MetricCell({
  label,
  value,
  meta,
  dot,
  live = false,
  loading = false,
  onClick,
  title,
}: {
  title?: string;
  label: string;
  value: string | number;
  meta?: string;
  dot?: "ok" | "warn";
  live?: boolean;
  loading?: boolean;
  onClick?: () => void;
}) {
  const body = (
    <>
      <p className="flex items-center gap-1.5 text-[12.5px] text-muted">
        {dot ? (
          <span
            aria-hidden="true"
            className={cx("size-1.5 shrink-0 rounded-full", dot === "ok" ? "bg-ok" : "bg-warn")}
          />
        ) : null}
        <span>{label}</span>
        {live ? <LiveDot tone="info" /> : null}
      </p>
      {loading ? (
        <Skeleton className="mt-3 h-7 w-16" />
      ) : (
        <div className="mt-2.5 flex items-baseline gap-2">
          <p className="text-[28px] leading-none font-semibold tracking-[-0.03em] text-ink tabular-nums">
            {value}
          </p>
          {meta ? <span className="font-mono text-[12px] text-faint tabular-nums">{meta}</span> : null}
        </div>
      )}
    </>
  );

  const base =
    "block w-full border-b border-line px-6 py-5 text-left max-lg:odd:border-r lg:border-r lg:last:border-r-0";

  if (!onClick) return <div className={base}>{body}</div>;

  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={`${label} ${value}`}
      className={cx(
        base,
        "flint-focus-inset cursor-pointer transition-colors duration-150 hover:bg-hover",
      )}
    >
      {body}
    </button>
  );
}

export function OverviewView() {
  const { state, actions } = useApp();
  const { t, locale } = useI18n();
  const [selectedRunOverride, setSelectedRunOverride] = useState<string | null>(null);
  const [freshRoundRun, setFreshRoundRun] = useState<RunSummary | null>(null);
  const [recentChats, setRecentChats] = useState<ChatSessionSummary[]>([]);
  const { projects, loading: projectsLoading, reload: reloadProjects } = useProjects();

  useEffect(() => {
    const controller = new AbortController();
    api
      .listChats(controller.signal)
      .then((list) => {
        const sorted = [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        setRecentChats(sorted.slice(0, MAX_OVERVIEW_CHATS));
      })
      .catch(() => {
        // Optional secondary panel; keep silent on abort/offline
      });
    return () => controller.abort();
  }, []);

  const runs = useMemo(
    () => [...state.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    [state.runs],
  );

  const liveRuns = useMemo(() => runs.filter(isRunLive), [runs]);
  const snapshots = useMemo(
    () => latestProjectRuns(runs, projectsLoading ? state.projects : projects),
    [runs, projectsLoading, projects, state.projects],
  );
  const now = useNow(liveRuns.length > 0, 1000);

  const selectedRunId = useMemo(() => {
    if (selectedRunOverride && runs.some((run) => run.runId === selectedRunOverride)) {
      return selectedRunOverride;
    }
    const latestWithClaims = snapshots.find((run) => run.claimsCount > 0);
    return latestWithClaims?.runId ?? snapshots[0]?.runId ?? runs[0]?.runId ?? null;
  }, [runs, snapshots, selectedRunOverride]);

  const { detail, loading: detailLoading, error: detailError, reload } = useRunDetail(selectedRunId);

  const totals = useMemo(() => ({
    runs: runs.length,
    confirmed: snapshots.reduce((sum, run) => sum + run.confirmedCount, 0),
    envBlocked: snapshots.reduce((sum, run) => sum + run.envBlockedCount, 0),
    staticPass: snapshots.reduce((sum, run) => sum + (run.staticPassCount ?? 0), 0),
    costUsd: runs.reduce((sum, run) => sum + Math.max(0, run.totalCostUsd), 0),
    tokens: runs.reduce((sum, run) => sum + (run.totalTokens ?? 0), 0),
  }), [runs, snapshots]);

  const pendingActionTotal = totals.staticPass + totals.envBlocked;

  const actionableClaims = useMemo(() => {
    if (!detail) return [];
    return sortClaims(detail.claims.filter((claim) => matchesInboxTab(claim, "high")));
  }, [detail]);

  const topFindings = useMemo(
    () => actionableClaims.slice(0, MAX_OVERVIEW_FINDINGS),
    [actionableClaims],
  );

  const severityCounts = useMemo(() => {
    const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const claim of actionableClaims) {
      counts[claim.severity] += 1;
    }
    return counts;
  }, [actionableClaims]);

  const detailTierTotals = useMemo(
    () => (detail ? countByTier(detail.claims) : null),
    [detail],
  );

  const detailConfirmedSplit = useMemo(() => {
    if (!detail) return { real: 0, local: 0 };
    return {
      real: detail.claims.filter(isRealServiceConfirmed).length,
      local: detail.claims.filter(isLocalReproduced).length,
    };
  }, [detail]);

  const recentProjects = useMemo(() => {
    const source = projects.length > 0 ? projects : state.projects;
    return [...source]
      .sort((a, b) => (b.lastRunAt ?? b.updatedAt).localeCompare(a.lastRunAt ?? a.updatedAt))
      .slice(0, MAX_OVERVIEW_PROJECTS);
  }, [projects, state.projects]);

  const totalProjectCount = projects.length > 0 ? projects.length : state.projects.length;

  const openFindingsTier = (
    tier: "confirmed" | "env_blocked" | "static_pass" | "high",
    severity: Severity | "all" = "all",
  ) => {
    const target =
      (tier === "confirmed"
        ? snapshots.find((run) => run.confirmedCount > 0)
        : tier === "env_blocked"
          ? snapshots.find((run) => run.envBlockedCount > 0)
          : tier === "static_pass"
            ? snapshots.find((run) => (run.staticPassCount ?? 0) > 0)
            : runs.find((run) => run.runId === selectedRunId)) ?? runs[0];
    if (!target) {
      actions.navigate("findings");
      return;
    }
    actions.openRun(target.runId, "findings");
    actions.setInbox({ tab: tier, severity, claimId: null, query: "" });
  };

  const openClaim = (claim: ClaimRecord) => {
    if (!selectedRunId) return;
    actions.openRun(selectedRunId, "findings");
    actions.setInbox({ tab: "high", severity: "all", claimId: claim.id, query: "" });
  };

  const openProjectDetail = (project: ProjectRecord) => {
    actions.selectProject(project.id, { replace: true });
    actions.navigate("projects");
  };

  const startProjectAudit = (project: ProjectRecord) => {
    actions.openNewAudit({
      projectId: project.id,
      businessContextText: project.businessContextText,
      budgetUsd: project.defaultBudgetUsd,
      wallClockMinutes: project.defaultWallClockMinutes,
      enableDynamicVerification: project.defaultEnableDynamicVerification,
    });
  };

  const runGroups = useMemo<PopoverGroup[]>(
    () =>
      buildRunPopoverGroups({
        runs,
        projects: state.projects,
        selectedRunId,
        onSelect: (run) => setSelectedRunOverride(run.runId),
      }),
    [runs, selectedRunId, state.projects, locale],
  );

  const selectedRunSummary = runs.find((run) => run.runId === selectedRunId) ?? null;

  const costValue =
    totals.costUsd > 0
      ? formatUsd(totals.costUsd)
      : totals.tokens > 0
        ? formatTokens(totals.tokens)
        : "—";
  const costMeta =
    totals.costUsd > 0 && totals.tokens > 0 ? `${formatTokens(totals.tokens)} tok` : undefined;

  const completelyEmpty =
    !state.runsLoading && !projectsLoading && runs.length === 0 && totalProjectCount === 0;

  return (
    <>
      <PageHeader
        title={t("nav.overview")}
        actions={
          <>
            <Button
              size="sm"
              variant="ghost"
              icon={<RefreshCw className="size-3.5" />}
              loading={state.runsLoading || projectsLoading}
              onClick={() => {
                reloadProjects();
                void actions.refreshRuns();
                void actions.refreshProjects();
              }}
            >
              {t("action.refresh")}
            </Button>
            {!completelyEmpty ? (
              <Button size="sm" variant="primary" onClick={() => actions.openNewAudit()}>
                {t("action.newAudit")}
              </Button>
            ) : null}
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        {state.runsError ? (
          <ErrorNotice
            message={state.runsError}
            onRetry={() => void actions.refreshRuns()}
            className="mx-6 mt-5"
          />
        ) : null}

        {state.runsLoading && runs.length === 0 && totalProjectCount === 0 ? (
          <div className="grid grid-cols-2 border-b border-line lg:grid-cols-4">
            {Array.from({ length: 4 }, (_, index) => (
              <div
                key={index}
                className="border-b border-line px-6 py-5 lg:border-r lg:last:border-r-0"
              >
                <Skeleton className="h-3.5 w-20" />
                <Skeleton className="mt-3 h-7 w-14" />
              </div>
            ))}
          </div>
        ) : completelyEmpty ? (
          <EmptyState
            title={t("overview.emptyTitle")}
            action={
              <div className="flex items-center justify-center gap-2">
                <Button variant="primary" onClick={() => actions.navigate("projects")}>
                  {t("overview.goToProjects")}
                </Button>
                <Button onClick={() => actions.navigate("doctor")}>{t("nav.doctor")}</Button>
              </div>
            }
          />
        ) : (
          <>
            {/* 活跃运行条：仅在存在运行中任务时显示 */}
            {liveRuns.length > 0 ? (
              <section className="divide-y divide-line border-b border-line bg-subtle/60">
                {liveRuns.map((run) => (
                  <div
                    key={run.runId}
                    className="flex flex-wrap items-center justify-between gap-3 px-6 py-3"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <LiveDot tone="info" />
                      <span className="truncate text-[13px] font-medium text-ink">
                        {runProjectName(run, state.projects)}
                      </span>
                      <LeadStatePill state={run.status} />
                      <span className="font-mono text-[12px] text-muted tabular-nums">
                        {t("overview.liveActiveAgents", { count: run.activeAgents })}
                        {run.queuedAgents > 0
                          ? ` · ${t("overview.liveQueuedAgents", { count: run.queuedAgents })}`
                          : ""}
                        {" · "}
                        {formatDuration(runElapsedSeconds(run, now))}
                      </span>
                      {run.confirmedCount > 0 ? (
                        <Pill tone="ok" mono>
                          {t("overview.confirmedCount", { count: run.confirmedCount })}
                        </Pill>
                      ) : null}
                    </div>
                    <Button
                      size="xs"
                      onClick={() => actions.openRun(run.runId, "live")}
                      icon={<ArrowRight className="size-3.5" />}
                    >
                      {t("overview.liveMonitor")}
                    </Button>
                  </div>
                ))}
              </section>
            ) : null}

            {/* 核心态势指标条 */}
            <section className="grid grid-cols-2 lg:grid-cols-4">
              <MetricCell
                label={t("overview.metric.confirmed")}
                title={t("overview.metric.latestRunHint")}
                value={totals.confirmed}
                dot={totals.confirmed > 0 ? "ok" : undefined}
                onClick={() => openFindingsTier("confirmed")}
              />
              <MetricCell
                label={
                  totals.envBlocked > 0
                    ? t("overview.metric.pendingAction")
                    : t("overview.metric.pendingVerification")
                }
                title={t("overview.metric.latestRunHint")}
                value={pendingActionTotal}
                dot={totals.envBlocked > 0 ? "warn" : undefined}
                onClick={() =>
                  openFindingsTier(totals.envBlocked > 0 ? "env_blocked" : "static_pass")
                }
              />
              <MetricCell
                label={t("overview.metric.runs")}
                value={totals.runs}
                meta={
                  liveRuns.length > 0
                    ? t("overview.metric.liveCount", { count: liveRuns.length })
                    : undefined
                }
                live={liveRuns.length > 0}
                onClick={() => actions.navigate("live")}
              />
              <MetricCell
                label={t("overview.metric.totalCost")}
                value={costValue}
                meta={costMeta}
              />
            </section>

            {/* 主体两栏：左高优先漏洞，右项目态势 */}
            <section className="grid grid-cols-1 border-b border-line xl:grid-cols-12">
              <div className="px-6 py-5 max-xl:border-b max-xl:border-line xl:col-span-7 xl:border-r">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <h2 className="text-[13.5px] font-medium text-ink">
                      {t("overview.topFindings")}
                    </h2>
                    {runs.length > 1 && selectedRunSummary ? (
                      <PopoverMenu
                        label={t("overview.switchRun")}
                        groups={runGroups}
                        width={360}
                        searchPlaceholder={t("overview.searchRunPlaceholder")}
                      >
                        {({ ref, open, toggle }) => (
                          <PopoverPill
                            triggerRef={ref}
                            open={open}
                            onToggle={toggle}
                            label={t("overview.switchSourceRun")}
                            icon={<FolderGit className="size-3.5" />}
                            mono
                          >
                            {`${runProjectName(selectedRunSummary, state.projects)} · ${shortId(selectedRunSummary.runId, 8)}`}
                          </PopoverPill>
                        )}
                      </PopoverMenu>
                    ) : null}
                  </div>

                  {selectedRunId ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => openFindingsTier("high")}
                    >
                      {t("overview.allFindings")}
                      <ChevronRight className="size-3.5 text-faint" />
                    </Button>
                  ) : null}
                </div>

                {detailError ? (
                  <ErrorNotice message={detailError} onRetry={reload} className="mt-4" />
                ) : null}

                {detailLoading && !detail ? (
                  <div className="mt-4 space-y-3">
                    <Skeleton className="h-2 w-full" />
                    <Skeleton className="h-12 w-full" />
                    <Skeleton className="h-12 w-full" />
                    <Skeleton className="h-12 w-full" />
                  </div>
                ) : runs.length === 0 ? (
                  <p className="mt-4 border-t border-line pt-5 text-[13px] text-muted">
                    {t("overview.noAuditHistory")}
                  </p>
                ) : actionableClaims.length === 0 ? (
                  <div className="mt-4 flex items-center justify-between gap-3 border-t border-line pt-5">
                    <div className="flex items-center gap-2 text-[13px] text-muted">
                      <ShieldCheck className="size-4 text-ok" />
                      <span>{t("overview.noHighConfidenceFindings")}</span>
                    </div>
                    {selectedRunId ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          actions.openRun(selectedRunId, "live");
                          actions.setLiveTab("report");
                        }}
                      >
                        {t("overview.viewReport")}
                      </Button>
                    ) : null}
                  </div>
                ) : (
                  <>
                    {/* 紧凑严重度比例条 */}
                    <div className="mt-4">
                      <div
                        className="flex h-1.5 w-full overflow-hidden rounded-full bg-hover"
                        role="img"
                        aria-label={t("overview.severityBreakdownAria")}
                      >
                        {SEVERITY_ORDER.map((severity) => {
                          const count = severityCounts[severity];
                          if (count <= 0) return null;
                          const pct = (count / actionableClaims.length) * 100;
                          return (
                            <span
                              key={severity}
                              style={{ width: `${pct}%` }}
                              className={cx("h-full first:rounded-l-full last:rounded-r-full", SEVERITY_BAR_CLASS[severity])}
                            />
                          );
                        })}
                      </div>

                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[12px]">
                        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
                          {SEVERITY_ORDER.map((severity) => {
                            const count = severityCounts[severity];
                            if (count <= 0) return null;
                            return (
                              <button
                                key={severity}
                                type="button"
                                onClick={() => openFindingsTier("high", severity)}
                                className="flint-focus inline-flex items-center gap-1.5 rounded-[4px] text-muted transition-colors hover:text-ink"
                              >
                                <SeverityDot severity={severity} />
                                <span>{SEVERITY_LABELS[severity]}</span>
                                <span className="font-mono text-ink tabular-nums">{count}</span>
                              </button>
                            );
                          })}
                        </div>

                        {detailTierTotals ? (
                          <div className="flex items-center gap-1.5 font-mono text-[11.5px] text-faint tabular-nums">
                            {[
                              detailConfirmedSplit.real > 0
                                ? {
                                    key: "real",
                                    text: t("overview.tierRealProof", { count: detailConfirmedSplit.real }),
                                    cls: "text-ok",
                                  }
                                : null,
                              detailConfirmedSplit.local > 0
                                ? {
                                    key: "local",
                                    text: t("overview.tierLocalProof", { count: detailConfirmedSplit.local }),
                                    cls: "text-info",
                                  }
                                : null,
                              detailTierTotals.confirmed > 0 &&
                              detailConfirmedSplit.real === 0 &&
                              detailConfirmedSplit.local === 0
                                ? {
                                    key: "confirmed",
                                    text: t("overview.tierConfirmed", { count: detailTierTotals.confirmed }),
                                    cls: "text-ok",
                                  }
                                : null,
                              detailTierTotals.env_blocked > 0
                                ? {
                                    key: "env_blocked",
                                    text: t("overview.tierEnvBlocked", { count: detailTierTotals.env_blocked }),
                                    cls: "text-warn",
                                  }
                                : null,
                              detailTierTotals.static_pass > 0
                                ? {
                                    key: "static_pass",
                                    text: t("overview.tierPendingVerify", { count: detailTierTotals.static_pass }),
                                    cls: "text-muted",
                                  }
                                : null,
                            ]
                              .filter((item): item is { key: string; text: string; cls: string } => item !== null)
                              .map((item, idx) => (
                                <span key={item.key} className="inline-flex items-center gap-1.5">
                                  {idx > 0 ? <span aria-hidden="true">·</span> : null}
                                  <span className={item.cls}>{item.text}</span>
                                </span>
                              ))}
                          </div>
                        ) : null}
                      </div>
                    </div>

                    {/* 高优先漏洞直达列表 */}
                    <div className="-mx-6 mt-4 divide-y divide-line border-t border-line">
                      {topFindings.map((claim) => {
                        const tier = evidenceTier(claim);
                        const badgeTone: Tone = isLocalReproduced(claim) ? "info" : TIER_TONE[tier];
                        const title = cleanClaimTitle(claim.title);
                        const anchor = claim.anchors[0];
                        return (
                          <button
                            key={`${claim.id}:${claim.version}`}
                            type="button"
                            onClick={() => openClaim(claim)}
                            className="flint-focus-inset group flex w-full items-center gap-3 px-6 py-2.5 text-left transition-colors duration-150 hover:bg-hover"
                          >
                            <SeverityPill severity={claim.severity} />
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-[13px] font-medium text-ink" title={title}>
                                {title}
                              </p>
                              {anchor ? (
                                <p
                                  className="mt-0.5 truncate font-mono text-[11.5px] text-faint"
                                  title={anchor}
                                >
                                  {compactAnchor(anchor)}
                                </p>
                              ) : null}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {claim.attackerClass ? (
                                <Pill tone={claim.attackerClass === "privileged_or_local" ? "warn" : "neutral"}>
                                  {ATTACKER_CLASS_LABELS[claim.attackerClass]}
                                </Pill>
                              ) : null}
                              <Pill tone={badgeTone}>{claimStatusLabel(claim, false)}</Pill>
                              <ChevronRight className="size-3.5 text-faint transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-ink" />
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    {actionableClaims.length > MAX_OVERVIEW_FINDINGS ? (
                      <div className="-mx-6 border-t border-line px-6 pt-3">
                        <button
                          type="button"
                          onClick={() => openFindingsTier("high")}
                          className="flint-focus inline-flex items-center gap-1 text-[12px] text-muted transition-colors hover:text-ink"
                        >
                          <span>
                            {t("overview.viewAllFindings", { count: actionableClaims.length })}
                          </span>
                          <ChevronRight className="size-3.5" />
                        </button>
                      </div>
                    ) : null}
                  </>
                )}
              </div>

              {/* 右栏：项目安全态势 + 最近对话（有对话时按需展开） */}
              <div className="flex flex-col xl:col-span-5">
                <div className="px-6 py-5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h2 className="text-[13.5px] font-medium text-ink">
                        {t("overview.projectsStatus")}
                      </h2>
                      {totalProjectCount > 0 ? (
                        <span className="font-mono text-[12px] text-faint tabular-nums">
                          {totalProjectCount}
                        </span>
                      ) : null}
                    </div>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => actions.navigate("projects")}
                    >
                      {t("overview.allProjects")}
                      <ChevronRight className="size-3.5 text-faint" />
                    </Button>
                  </div>

                  {projectsLoading && recentProjects.length === 0 ? (
                    <div className="mt-4 space-y-3">
                      <Skeleton className="h-12 w-full" />
                      <Skeleton className="h-12 w-full" />
                    </div>
                  ) : recentProjects.length === 0 ? (
                    <div className="mt-4 flex items-center justify-between gap-3 border-t border-line pt-5 text-[13px] text-muted">
                      <span>{t("overview.noProjectsYet")}</span>
                      <Button size="xs" onClick={() => actions.navigate("projects")}>
                        {t("action.importProject")}
                      </Button>
                    </div>
                  ) : (
                    <div className="-mx-6 mt-4 divide-y divide-line border-t border-line">
                      {recentProjects.map((project) => {
                        const projectLive = liveRuns.some((run) => projectHasRun(project, run));
                        const current = snapshots.find((run) => projectHasRun(project, run));
                        const confirmed = current?.confirmedCount ?? 0;
                        const envBlocked = current?.envBlockedCount ?? 0;
                        const audited = (project.runsCount ?? 0) > 0;
                        const source = projectSourceSummary(project);
                        return (
                          <div
                            key={project.id}
                            className="flex items-center justify-between gap-3 px-6 py-3 transition-colors duration-150 hover:bg-hover"
                          >
                            <button
                              type="button"
                              onClick={() => openProjectDetail(project)}
                              className="flint-focus group min-w-0 flex-1 rounded-[4px] text-left"
                            >
                              <div className="flex items-center gap-2">
                                <span className="truncate text-[13px] font-medium text-ink group-hover:underline">
                                  {project.name}
                                </span>
                                {projectLive ? <LiveDot tone="info" /> : null}
                              </div>
                              <p className="mt-0.5 truncate font-mono text-[11.5px] text-faint">
                                {source}
                                {" · "}
                                {project.lastRunAt
                                  ? formatRelative(project.lastRunAt)
                                  : t("overview.neverAudited")}
                              </p>
                            </button>

                            <div className="flex shrink-0 items-center gap-2">
                              {confirmed > 0 ? (
                                <Pill tone="ok" mono>
                                  {t("overview.confirmedCount", { count: confirmed })}
                                </Pill>
                              ) : envBlocked > 0 ? (
                                <Pill tone="warn" mono>
                                  {t("overview.envBlockedShort", { count: envBlocked })}
                                </Pill>
                              ) : audited ? (
                                <span className="font-mono text-[11.5px] text-faint">
                                  {t("overview.zeroConfirmed")}
                                </span>
                              ) : (
                                <span className="text-[11.5px] text-faint">
                                  {t("overview.unaudited")}
                                </span>
                              )}
                              <Button
                                size="xs"
                                variant="ghost"
                                icon={<Play className="size-3" />}
                                onClick={() => startProjectAudit(project)}
                              >
                                {t("overview.auditAction")}
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {recentChats.length > 0 ? (
                  <div className="border-t border-line px-6 py-5">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-[13.5px] font-medium text-ink">
                        {t("overview.recentChats")}
                      </h2>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => actions.navigate("chat")}
                      >
                        {t("overview.allChats")}
                        <ChevronRight className="size-3.5 text-faint" />
                      </Button>
                    </div>
                    <div className="-mx-6 mt-4 divide-y divide-line border-t border-line">
                      {recentChats.map((chat) => (
                        <button
                          key={chat.id}
                          type="button"
                          onClick={() => {
                            actions.selectChat(chat.id, { replace: true });
                            actions.navigate("chat");
                          }}
                          className="flint-focus-inset group flex w-full items-center gap-2.5 px-6 py-2.5 text-left transition-colors duration-150 hover:bg-hover"
                        >
                          <MessageSquare className="size-3.5 shrink-0 text-faint" />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13px] font-medium text-ink">
                              {chat.title || t("overview.untitledChat")}
                            </p>
                            <p className="mt-0.5 truncate text-[11.5px] text-faint">
                              {ROLE_LABELS[chat.agentRole] ?? chat.agentRole}
                              {" · "}
                              {formatRelative(chat.updatedAt)}
                            </p>
                          </div>
                          <ChevronRight className="size-3.5 shrink-0 text-faint transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-ink" />
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            </section>

            {/* 底部整宽：最近运行 */}
            {runs.length > 0 ? (
              <section>
                <div className="flex items-center justify-between px-6 py-4">
                  <h2 className="text-[13.5px] font-medium text-ink">
                    {t("overview.recentRuns")}
                  </h2>
                  <span className="font-mono text-[12px] text-faint tabular-nums">
                    {runs.length}
                  </span>
                </div>
                <RunTable runs={runs} onFreshRound={(run) => setFreshRoundRun(run)} />
              </section>
            ) : null}
          </>
        )}
      </div>

      {freshRoundRun ? (
        <FreshRoundDrawer
          open
          runId={freshRoundRun.runId}
          projectLabel={runProjectName(freshRoundRun, state.projects)}
          onClose={() => setFreshRoundRun(null)}
        />
      ) : null}
    </>
  );
}
