import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { ImportProjectDrawer } from "../components/ImportProjectDrawer";
import { PopoverMenu, PopoverPill } from "../components/ui/PopoverMenu";
import { PageHeader } from "../components/ui/PageHeader";
import {
  Button,
  CopyButton,
  EmptyState,
  ErrorNotice,
  Field,
  Input,
  LeadStatePill,
  LiveDot,
  Pill,
  Skeleton,
  SwitchControl,
  Textarea,
  cx,
} from "../components/ui/primitives";
import { api } from "../lib/api";
import { isRunLive } from "../lib/derive";
import { errorMessage, isAbortError, scrubHostPaths } from "../lib/errors";
import { formatDuration, formatRelative, formatRunCost, shortId } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { projectHasRun, projectSourceLabel, projectSourceSummary } from "../lib/projectDisplay";
import { runStatusLabel, runStatusTone } from "../lib/runMenu";
import { useApp } from "../lib/store";
import { useProjects } from "../lib/useProjects";
import type { ProjectBranchesResponse, ProjectRecord, RunSummary } from "../types/contract";

interface DefaultsDraft {
  budget: string;
  minutes: string;
  dynamic: boolean;
}

function defaultsOf(project: ProjectRecord): DefaultsDraft {
  return {
    budget: typeof project.defaultBudgetUsd === "number" ? String(project.defaultBudgetUsd) : "",
    minutes:
      typeof project.defaultWallClockMinutes === "number" ? String(project.defaultWallClockMinutes) : "",
    dynamic: project.defaultEnableDynamicVerification ?? false,
  };
}

export function ProjectsView() {
  const { state, actions } = useApp();
  const { t, locale } = useI18n();
  const { projects, loading, error, reload, setProjects } = useProjects();
  const [query, setQuery] = useState("");
  const selectedId = state.activeProjectId;

  const [boundary, setBoundary] = useState("");
  const [defaults, setDefaults] = useState<DefaultsDraft>({ budget: "", minutes: "", dynamic: false });
  const [defaultsOpen, setDefaultsOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [historyBranch, setHistoryBranch] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [switchingBranch, setSwitchingBranch] = useState<string | null>(null);
  const [branchInfo, setBranchInfo] = useState<ProjectBranchesResponse | null>(null);
  const [customBranch, setCustomBranch] = useState("");
  const [branchRefreshToken, setBranchRefreshToken] = useState(0);

  const [importOpen, setImportOpen] = useState(false);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return projects;
    return projects.filter(
      (project) =>
        project.name.toLowerCase().includes(needle) ||
        projectSourceSummary(project).toLowerCase().includes(needle) ||
        (project.repoUrl ?? "").toLowerCase().includes(needle),
    );
  }, [projects, query, locale]);

  const selected = useMemo(
    () => projects.find((project) => project.id === selectedId) ?? projects[0] ?? null,
    [projects, selectedId],
  );

  useEffect(() => {
    if (loading || projects.length === 0) return;
    if (selectedId && projects.some((project) => project.id === selectedId)) return;
    const primary = selectedId && projects.find((p) => p.aliasProjectIds?.includes(selectedId));
    actions.selectProject(primary ? primary.id : projects[0].id, { replace: true });
  }, [loading, projects, selectedId, actions]);

  useEffect(() => {
    if (!selected) return;
    setBoundary(selected.businessContextText ?? "");
    setDefaults(defaultsOf(selected));
    setHistoryBranch("");
    setConfirmRemove(false);
    setDefaultsOpen(false);
    setCustomBranch("");
  }, [selected?.id]);

  useEffect(() => {
    if (!selected || selected.sourceType !== "git") {
      setBranchInfo(null);
      return;
    }
    const controller = new AbortController();
    api
      .listProjectBranches(selected.id, controller.signal)
      .then(setBranchInfo)
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setBranchInfo(null);
      });
    return () => controller.abort();
  }, [selected?.id, selected?.sourceType, branchRefreshToken]);

  const projectRuns = useMemo<RunSummary[]>(() => {
    if (!selected) return [];
    return state.runs
      .filter((run) => projectHasRun(selected, run))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }, [state.runs, selected]);

  const projectStatusMap = useMemo(() => {
    const sortedRuns = [...state.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const map = new Map<string, { liveRuns: RunSummary[]; latestRun?: RunSummary }>();
    for (const project of projects) {
      const matched = sortedRuns.filter((run) => projectHasRun(project, run));
      map.set(project.id, {
        liveRuns: matched.filter(isRunLive),
        latestRun: matched[0],
      });
    }
    return map;
  }, [projects, state.runs]);

  const branches = [...new Set(projectRuns.flatMap((run) => run.repoGitBranch ? [run.repoGitBranch] : []))];
  const branch = branches.length > 1 && branches.includes(historyBranch) ? historyBranch : "";
  const visibleRuns = branch ? projectRuns.filter((run) => run.repoGitBranch === branch) : projectRuns;
  const activeBranchLive = useMemo(
    () =>
      projectRuns.some(
        (run) =>
          isRunLive(run) &&
          (!selected?.gitBranch || !run.repoGitBranch || run.repoGitBranch === selected.gitBranch),
      ),
    [projectRuns, selected?.gitBranch],
  );

  const availableBranches = useMemo(() => {
    if (!selected) return [];
    return [
      ...new Set(
        [
          ...(selected.gitBranch ? [selected.gitBranch] : []),
          ...(selected.cachedBranches ?? []),
          ...(branchInfo?.branches ?? []),
        ].filter((b) => b && b !== "HEAD"),
      ),
    ];
  }, [selected, branchInfo]);

  const cachedBranchSet = useMemo(
    () =>
      new Set([
        ...(selected?.cachedBranches ?? []),
        ...(branchInfo?.cachedBranches ?? []),
      ]),
    [selected?.cachedBranches, branchInfo?.cachedBranches],
  );

  const syncSelected = async (targetBranch?: string) => {
    if (!selected || syncingId === selected.id) return;
    const isSwitch = Boolean(targetBranch && targetBranch !== selected.gitBranch);
    setSyncingId(selected.id);
    if (isSwitch && targetBranch) setSwitchingBranch(targetBranch);
    try {
      const result = await api.syncProject(selected.id, targetBranch ? { branch: targetBranch } : {});
      setProjects((current) => [result.project, ...current.filter((item) => item.id !== result.project.id)]);
      const shaText = result.currentCommit ? shortId(result.currentCommit, 8) : undefined;
      if (result.switched && result.branch) {
        actions.notify(
          "ok",
          t("projects.notify.branchSwitched", { branch: result.branch }),
          shaText ? `${selected.name} · ${shaText}` : selected.name,
        );
      } else {
        const commitDetail =
          result.updated && result.previousCommit && result.currentCommit
            ? `${shortId(result.previousCommit, 8)} → ${shortId(result.currentCommit, 8)}`
            : shaText ?? selected.name;
        actions.notify(
          "ok",
          result.updated ? t("projects.notify.syncedLatest") : t("projects.notify.alreadyLatest"),
          commitDetail,
        );
      }
      setBranchRefreshToken((n) => n + 1);
      void actions.refreshProjects();
      reload();
    } catch (cause) {
      actions.notify(
        "danger",
        isSwitch ? t("projects.notify.branchSwitchFailed") : t("projects.notify.syncFailed"),
        errorMessage(cause),
      );
    } finally {
      setSyncingId((current) => (current === selected.id ? null : current));
      setSwitchingBranch(null);
    }
  };

  const boundaryDirty = selected !== null && boundary !== (selected.businessContextText ?? "");
  const storedDefaults = selected ? defaultsOf(selected) : null;
  const defaultsDirty =
    storedDefaults !== null &&
    (defaults.budget !== storedDefaults.budget ||
      defaults.minutes !== storedDefaults.minutes ||
      defaults.dynamic !== storedDefaults.dynamic);

  const saveSettings = async () => {
    if (!selected || !storedDefaults) return;
    const budget = Number(defaults.budget);
    const minutes = Number(defaults.minutes);
    if (![budget, minutes].every((value) => Number.isFinite(value) && value >= 0)) {
      actions.notify("danger", t("projects.notify.invalidBudgetOrTime"));
      return;
    }
    setSaving(true);
    try {
      const updated = await api.updateProject(selected.id, {
        businessContextText: boundaryDirty ? boundary : undefined,
        defaultBudgetUsd: defaults.budget === storedDefaults.budget ? undefined : defaults.budget.trim() ? budget : null,
        defaultWallClockMinutes: defaults.minutes === storedDefaults.minutes ? undefined : defaults.minutes.trim() ? minutes : null,
        defaultEnableDynamicVerification: defaults.dynamic !== storedDefaults.dynamic ? defaults.dynamic : undefined,
      });
      setProjects((current) => current.map((project) => project.id === updated.id ? updated : project));
      actions.notify("ok", t("projects.notify.configSaved"), selected.name);
      void actions.refreshProjects();
    } catch (cause) {
      actions.notify("danger", t("projects.notify.saveFailed"), errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!selected) return;
    setRemoving(true);
    try {
      await api.deleteProject(selected.id);
      actions.notify("ok", t("projects.notify.removed"), selected.name);
      actions.selectProject(null, { replace: true });
      setConfirmRemove(false);
      void actions.refreshProjects();
      reload();
    } catch (cause) {
      actions.notify("danger", t("projects.notify.removeFailed"), errorMessage(cause));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <>
      <PageHeader title={t("nav.projects")} />

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[340px_minmax(0,1fr)]">
        <aside className="flex min-h-0 flex-col border-line lg:border-r">
          <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-3">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
              <Input
                aria-label={t("projects.searchPlaceholder")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("projects.searchPlaceholder")}
                className="h-8 pl-8"
              />
            </div>
            <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => setImportOpen(true)}>
              {t("action.importProject")}
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {error ? (
              <ErrorNotice message={error} onRetry={reload} className="mx-3 my-3" />
            ) : loading && projects.length === 0 ? (
              <div className="space-y-2 px-3 py-2">
                {Array.from({ length: 3 }, (_, index) => (
                  <Skeleton key={index} className="h-16 w-full" />
                ))}
              </div>
            ) : filtered.length === 0 ? (
              <p className="px-4 py-8 text-center text-[12.5px] text-faint">
                {query.trim() ? t("projects.noMatch") : t("projects.empty")}
              </p>
            ) : (
              <ul>
                {filtered.map((project) => {
                  const active = selected?.id === project.id;
                  const status = projectStatusMap.get(project.id);
                  const liveRuns = status?.liveRuns ?? [];
                  const latestRun = status?.latestRun;
                  const confirmedCount = latestRun ? latestRun.confirmedCount : (project.confirmedCount ?? 0);
                  const displayRun = liveRuns[0] ?? latestRun;
                  const displayStatus = displayRun ? runStatusTone(displayRun) : null;
                  const displayLabel =
                    liveRuns.length > 1
                      ? t("projects.liveRunsCount", { count: liveRuns.length })
                      : displayRun
                        ? runStatusLabel(displayRun)
                        : null;
                  return (
                    <li key={project.id}>
                      <button
                        type="button"
                        onClick={() => actions.selectProject(project.id)}
                        aria-current={active ? "true" : undefined}
                        className={cx(
                          "flint-focus-inset flex w-full flex-col gap-1 border-b border-line px-4 py-3 text-left",
                          "transition-colors duration-150",
                          active ? "bg-active" : "hover:bg-hover",
                        )}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-[13px] font-medium text-ink">
                            {project.name}
                          </span>
                          {confirmedCount > 0 ? (
                            <Pill tone="ok" mono className="shrink-0">
                              {t("projects.confirmedCount", { count: confirmedCount })}
                            </Pill>
                          ) : null}
                        </div>
                        <div className="flex w-full min-w-0 items-center gap-1.5">
                          <span className="min-w-0 truncate font-mono text-[11.5px] text-faint">
                            {projectSourceSummary(project)}
                          </span>
                          {project.gitBranch ? (
                            <span
                              title={
                                (project.cachedBranches?.length ?? 0) > 1
                                  ? t("projects.branchTooltip", {
                                      branch: project.gitBranch,
                                      cached: project.cachedBranches?.join(", ") ?? "",
                                    })
                                  : project.gitBranch
                              }
                              className="inline-flex max-w-[55%] shrink-0 items-center gap-1 rounded-md bg-hover px-1.5 py-0.5 font-mono text-[11px] text-muted"
                            >
                              <GitBranch className="size-3 shrink-0 text-faint" />
                              <span className="truncate">{project.gitBranch}</span>
                              {(project.cachedBranches?.length ?? 0) > 1 ? (
                                <span className="shrink-0 text-faint">
                                  +{(project.cachedBranches?.length ?? 1) - 1}
                                </span>
                              ) : null}
                            </span>
                          ) : null}
                        </div>
                        {displayRun && displayStatus && displayLabel ? (
                          <span className="flex items-center gap-1.5 text-[11.5px] text-faint">
                            <LiveDot tone={displayStatus.tone} pulse={displayStatus.dotPulse} />
                            <span className={displayStatus.textClass}>{displayLabel}</span>
                            <span aria-hidden="true">·</span>
                            <span>{formatRelative(displayRun.startedAt)}</span>
                          </span>
                        ) : (
                          <span className="text-[11.5px] text-faint">
                            {project.lastRunAt
                              ? t("projects.lastRun", { time: formatRelative(project.lastRunAt) })
                              : t("projects.neverRun")}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </aside>

        <section className="min-h-0 overflow-y-auto">
          {selected ? (
            <>
              <header className="border-b border-line px-6 py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-[15px] font-semibold tracking-[-0.01em] text-ink">
                      {selected.name}
                    </h2>
                    <div className="mt-1 flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 truncate font-mono text-[12px] text-muted">
                        {projectSourceSummary(selected)}
                      </span>
                      {selected.repoUrl ? (
                        <CopyButton value={selected.repoUrl} label={t("projects.copyRepoUrl")} size="sm" />
                      ) : null}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <Pill>{projectSourceLabel(selected)}</Pill>
                      {typeof selected.fileCount === "number" ? (
                        <Pill mono>{t("projects.fileCount", { count: selected.fileCount })}</Pill>
                      ) : null}
                      {selected.sourceType === "git" && selected.gitBranch ? (
                        <PopoverMenu
                          label={t("projects.switchBranch")}
                          width={280}
                          searchThreshold={5}
                          searchPlaceholder={t("projects.searchBranchPlaceholder")}
                          emptyLabel={t("projects.noMatchingBranch")}
                          groups={[
                            {
                              id: "branches",
                              label: branchInfo?.remoteReachable
                                ? t("projects.remoteAndLocalBranches")
                                : t("projects.knownBranches"),
                              items: availableBranches.map((name) => {
                                const sha =
                                  branchInfo?.branchCommits?.[name] ??
                                  (name === selected.gitBranch ? selected.gitCommit : undefined);
                                return {
                                  id: name,
                                  label: name,
                                  mono: true,
                                  hint: sha
                                    ? name === selected.gitBranch
                                      ? t("projects.currentBranchSha", { sha: shortId(sha, 8) })
                                      : shortId(sha, 8)
                                    : cachedBranchSet.has(name)
                                      ? t("projects.cachedBranch")
                                      : undefined,
                                  selected: name === selected.gitBranch,
                                  disabled: syncingId === selected.id,
                                  onSelect: () => {
                                    if (name !== selected.gitBranch) void syncSelected(name);
                                  },
                                };
                              }),
                            },
                          ]}
                          footer={(close) => (
                            <form
                              className="flex items-center gap-1.5 p-1"
                              onSubmit={(event) => {
                                event.preventDefault();
                                const next = customBranch.trim();
                                if (!next) return;
                                setCustomBranch("");
                                close();
                                void syncSelected(next);
                              }}
                            >
                              <input
                                aria-label={t("projects.inputBranchAria")}
                                value={customBranch}
                                onChange={(event) => setCustomBranch(event.target.value)}
                                placeholder={t("projects.inputBranchPlaceholder")}
                                className="h-7 min-w-0 flex-1 rounded-md bg-transparent px-2 font-mono text-[12px] text-ink outline-none placeholder:text-faint"
                                spellCheck={false}
                              />
                              <Button size="xs" variant="ghost" disabled={!customBranch.trim()} type="submit">
                                {t("projects.switchAction")}
                              </Button>
                            </form>
                          )}
                        >
                          {({ ref, open, toggle }) => (
                            <PopoverPill
                              triggerRef={ref}
                              open={open}
                              onToggle={toggle}
                              label={t("projects.switchBranch")}
                              icon={<GitBranch className="size-3 shrink-0" />}
                              mono
                              className="h-6 rounded-md bg-hover px-2 text-[11.5px] text-ink"
                            >
                              {switchingBranch
                                ? t("projects.switchingBranch", { branch: switchingBranch })
                                : selected.gitBranch}
                            </PopoverPill>
                          )}
                        </PopoverMenu>
                      ) : selected.gitBranch ? (
                        <Pill mono title={selected.gitBranch} className="max-w-full">
                          <GitBranch className="size-3 shrink-0" />
                          <span className="truncate">{selected.gitBranch}</span>
                        </Pill>
                      ) : null}
                      {selected.gitCommit ? <Pill mono>{shortId(selected.gitCommit, 8)}</Pill> : null}
                      {selected.runsCount ? (
                        <Pill mono>{t("projects.runsCount", { count: selected.runsCount })}</Pill>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="primary"
                      icon={<Play className="size-3.5" />}
                      onClick={() =>
                        actions.openNewAudit({
                          projectId: selected.id,
                          branch: selected.gitBranch,
                          businessContextText: selected.businessContextText,
                          budgetUsd: selected.defaultBudgetUsd,
                          wallClockMinutes: selected.defaultWallClockMinutes,
                          enableDynamicVerification: selected.defaultEnableDynamicVerification,
                        })
                      }
                    >
                      {t("projects.startAudit")}
                    </Button>
                    <Button
                      icon={<MessageSquare className="size-3.5" />}
                      onClick={() => actions.openChat({ projectId: selected.id })}
                    >
                      {t("projects.openChat")}
                    </Button>
                    {selected.sourceType === "git" ? (
                      <Button
                        icon={<RefreshCw className="size-3.5" />}
                        loading={syncingId === selected.id && !switchingBranch}
                        disabled={activeBranchLive || Boolean(switchingBranch)}
                        title={
                          activeBranchLive
                            ? t("projects.syncDisabledHint")
                            : t("projects.syncHint")
                        }
                        onClick={() => void syncSelected()}
                      >
                        {t("projects.syncCode")}
                      </Button>
                    ) : null}
                    {confirmRemove ? (
                      <>
                        <Button variant="danger" loading={removing} onClick={() => void remove()}>
                          {t("projects.confirmRemove")}
                        </Button>
                        <Button variant="ghost" disabled={removing} onClick={() => setConfirmRemove(false)}>
                          {t("action.cancel")}
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="ghost"
                        icon={<Trash2 className="size-3.5" />}
                        onClick={() => setConfirmRemove(true)}
                      >
                        {t("projects.remove")}
                      </Button>
                    )}
                  </div>
                </div>
              </header>

              <section className="border-b border-line">
                <div className="flex flex-wrap items-center justify-between gap-3 px-6 pt-5 pb-3">
                  <h3 className="text-[13.5px] font-medium text-ink">
                    {t("projects.recentAudits")}
                  </h3>
                  <div className="flex min-w-0 items-center gap-2">
                    {branches.length > 1 ? (
                      <PopoverMenu
                        label={t("projects.filterByBranch")}
                        searchPlaceholder={t("projects.searchBranch")}
                        groups={[{ id: "branches", items: ["", ...branches].map((name) => ({
                          id: name || "*",
                          label: name || t("projects.allBranches"),
                          selected: branch === name,
                          onSelect: () => setHistoryBranch(name),
                        })) }]}
                      >
                        {({ ref, open, toggle }) => (
                          <PopoverPill
                            triggerRef={ref}
                            open={open}
                            onToggle={toggle}
                            label={t("projects.filterByBranch")}
                            icon={<GitBranch className="size-3.5" />}
                          >
                            {branch || t("projects.allBranches")}
                          </PopoverPill>
                        )}
                      </PopoverMenu>
                    ) : null}
                    <span className="font-mono text-[12px] tabular-nums text-faint">{visibleRuns.length}</span>
                  </div>
                </div>

                {projectRuns.length === 0 ? (
                  <p className="px-6 pb-5 text-[12.5px] text-faint">{t("projects.noRunsYet")}</p>
                ) : (
                  <ul>
                    {visibleRuns.map((run) => (
                      <li key={run.runId}>
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => actions.openRun(run.runId, "live")}
                          onKeyDown={(event) => {
                            if (event.target !== event.currentTarget) return;
                            if (event.key !== "Enter" && event.key !== " ") return;
                            event.preventDefault();
                            actions.openRun(run.runId, "live");
                          }}
                          aria-label={t("projects.openRunAria", { id: shortId(run.runId, 12) })}
                          className="flint-focus-inset cursor-pointer border-t border-line px-6 py-3 transition-colors duration-150 hover:bg-hover"
                        >
                          <div className="flex flex-wrap items-center gap-3">
                            <LeadStatePill state={run.status} />
                            <span className="font-mono text-[12px] text-faint">{shortId(run.runId, 12)}</span>
                            <span className="text-[12px] text-faint">{formatRelative(run.startedAt)}</span>
                            {run.repoGitBranch ? (
                              <Pill mono title={run.repoGitBranch} className="max-w-full">
                                <GitBranch className="size-3 shrink-0" />
                                <span className="truncate">{run.repoGitBranch}</span>
                              </Pill>
                            ) : null}
                            {run.repoGitHead ? <Pill mono>{shortId(run.repoGitHead, 8)}</Pill> : null}
                            {run.confirmedCount > 0 ? (
                              <Pill tone="ok">
                                {t("projects.confirmedCount", { count: run.confirmedCount })}
                              </Pill>
                            ) : null}
                            {run.envBlockedCount > 0 ? (
                              <Pill tone="warn">
                                {t("projects.envBlockedCount", { count: run.envBlockedCount })}
                              </Pill>
                            ) : null}
                            <span className="font-mono text-[11.5px] tabular-nums text-muted">
                              {formatDuration(run.elapsedSec)} · {formatRunCost(run.totalCostUsd, run.hasUnpricedUsage).text}
                            </span>
                            <span className="flex-1" />
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={(event) => {
                                event.stopPropagation();
                                actions.openRun(run.runId, "findings");
                              }}
                            >
                              {t("nav.findings")}
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={(event) => {
                                event.stopPropagation();
                                actions.openRun(run.runId, "live");
                                actions.setLiveTab("report");
                              }}
                            >
                              {t("projects.reportAction")}
                            </Button>
                          </div>
                          {run.status === "failed" && run.error ? (
                            <p
                              className="mt-1.5 line-clamp-1 font-mono text-[11.5px] text-danger"
                              title={scrubHostPaths(run.error)}
                            >
                              {scrubHostPaths(run.error)}
                            </p>
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="px-6 py-5">
                <div className="flex min-h-7 items-center justify-between gap-3">
                  <h3 className="text-[13.5px] font-medium text-ink">
                    {t("projects.configHeading")}
                  </h3>
                  <Button
                    size="sm"
                    icon={<Check className="size-3.5" />}
                    disabled={!boundaryDirty && !defaultsDirty}
                    loading={saving}
                    onClick={() => void saveSettings()}
                  >
                    {t("projects.saveConfig")}
                  </Button>
                </div>

                <div className="mt-4">
                  <label htmlFor="project-boundary" className="text-[13px] text-ink">
                    {t("projects.businessContextLabel")}
                  </label>
                  <Textarea
                    id="project-boundary"
                    aria-label={t("projects.businessContextLabel")}
                    rows={8}
                    value={boundary}
                    onChange={(event) => setBoundary(event.target.value)}
                    placeholder={t("projects.businessContextPlaceholder")}
                    className="mt-2 font-mono text-[12.5px]"
                  />
                </div>

                <div className="mt-5 border-t border-line pt-3">
                  <button
                    type="button"
                    aria-expanded={defaultsOpen}
                    onClick={() => setDefaultsOpen((current) => !current)}
                    className="flint-focus flex w-full items-center gap-1.5 py-1 text-left text-[13px] font-medium text-ink transition-colors duration-150 hover:text-muted"
                  >
                    {defaultsOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                    {t("projects.defaultScanParams")}
                  </button>

                  {defaultsOpen ? (
                    <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-3">
                      <Field label={t("projects.budgetLimitUsd")}>
                        <Input
                          aria-label={t("projects.budgetLimitUsd")}
                          type="number"
                          min={0}
                          step={1}
                          value={defaults.budget}
                          onChange={(event) => {
                            setDefaults((current) => ({ ...current, budget: event.target.value }));
                          }}
                          placeholder={t("projects.unlimitedOrGlobal")}
                          className="font-mono tabular-nums"
                        />
                      </Field>
                      <Field label={t("projects.wallClockLimitMin")}>
                        <Input
                          aria-label={t("projects.wallClockLimitMin")}
                          type="number"
                          min={0}
                          step={10}
                          value={defaults.minutes}
                          onChange={(event) => {
                            setDefaults((current) => ({ ...current, minutes: event.target.value }));
                          }}
                          placeholder={t("projects.unlimitedOrGlobal")}
                          className="font-mono tabular-nums"
                        />
                      </Field>
                      <div className="flex flex-col gap-1.5">
                        <span className="text-[12.5px] font-medium text-muted">
                          {t("projects.dynamicVerification")}
                        </span>
                        <div className="flex h-8 items-center">
                          <SwitchControl
                            checked={defaults.dynamic}
                            onChange={() => {
                              setDefaults((current) => ({ ...current, dynamic: !current.dynamic }));
                            }}
                            label={t("projects.dynamicVerification")}
                          />
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              </section>
            </>
          ) : !loading && !error ? (
            <EmptyState title={t("projects.empty")} description={t("projects.emptyDesc")} />
          ) : null}
        </section>
      </div>

      <ImportProjectDrawer
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={(project) => {
          setQuery("");
          setProjects((current) => [project, ...current.filter((item) => item.id !== project.id)]);
          actions.selectProject(project.id);
          reload();
        }}
      />
    </>
  );
}
