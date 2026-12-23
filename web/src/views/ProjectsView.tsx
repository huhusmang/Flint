import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  MessageSquare,
  Play,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import { ImportProjectDrawer } from "../components/ImportProjectDrawer";
import { PageHeader } from "../components/ui/PageHeader";
import {
  Button,
  CopyButton,
  EmptyState,
  ErrorNotice,
  Field,
  Input,
  LeadStatePill,
  Pill,
  Skeleton,
  SwitchControl,
  Textarea,
  cx,
} from "../components/ui/primitives";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { formatRelative, shortId } from "../lib/format";
import { projectSourceLabel, projectSourceSummary } from "../lib/projectDisplay";
import { useApp } from "../lib/store";
import { useProjects } from "../lib/useProjects";
import type { ProjectRecord, RunSummary } from "../types/contract";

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
  const { projects, loading, error, reload, setProjects } = useProjects();
  const [query, setQuery] = useState("");
  const selectedId = state.activeProjectId;

  const [boundary, setBoundary] = useState("");
  const [defaults, setDefaults] = useState<DefaultsDraft>({ budget: "", minutes: "", dynamic: false });
  const [defaultsOpen, setDefaultsOpen] = useState(false);
  const [savingBoundary, setSavingBoundary] = useState(false);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [boundarySaved, setBoundarySaved] = useState(false);
  const [defaultsSaved, setDefaultsSaved] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);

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
  }, [projects, query]);

  const selected = useMemo(
    () => filtered.find((project) => project.id === selectedId) ?? filtered[0] ?? null,
    [filtered, selectedId],
  );

  useEffect(() => {
    if (loading || projects.length === 0) return;
    if (selectedId && projects.some((project) => project.id === selectedId)) return;
    actions.selectProject(projects[0].id, { replace: true });
  }, [loading, projects, selectedId, actions]);

  useEffect(() => {
    if (!selected) return;
    setBoundary(selected.businessContextText ?? "");
    setDefaults(defaultsOf(selected));
    setBoundarySaved(false);
    setDefaultsSaved(false);
    setConfirmRemove(false);
    setDefaultsOpen(false);
  }, [selected?.id, selected?.updatedAt]);

  const projectRuns = useMemo<RunSummary[]>(() => {
    if (!selected) return [];
    return state.runs
      .filter((run) => run.repoPath === selected.repoPath)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }, [state.runs, selected?.repoPath]);

  const boundaryDirty = selected !== null && boundary !== (selected.businessContextText ?? "");
  const storedDefaults = selected ? defaultsOf(selected) : null;
  const defaultsDirty =
    storedDefaults !== null &&
    (defaults.budget !== storedDefaults.budget ||
      defaults.minutes !== storedDefaults.minutes ||
      defaults.dynamic !== storedDefaults.dynamic);

  const saveBoundary = async () => {
    if (!selected) return;
    setSavingBoundary(true);
    try {
      await api.updateProject(selected.id, { businessContextText: boundary });
      actions.notify("ok", "业务边界已保存", selected.name);
      setBoundarySaved(true);
      reload();
    } catch (cause) {
      actions.notify("danger", "保存失败", errorMessage(cause));
    } finally {
      setSavingBoundary(false);
    }
  };

  const saveDefaults = async () => {
    if (!selected) return;
    const budget = Number(defaults.budget);
    const minutes = Number(defaults.minutes);
    setSavingDefaults(true);
    try {
      await api.updateProject(selected.id, {
        defaultBudgetUsd: defaults.budget.trim() && Number.isFinite(budget) ? budget : undefined,
        defaultWallClockMinutes:
          defaults.minutes.trim() && Number.isFinite(minutes) ? minutes : undefined,
        defaultEnableDynamicVerification: defaults.dynamic,
      });
      actions.notify("ok", "默认扫描参数已保存", selected.name);
      setDefaultsSaved(true);
      reload();
    } catch (cause) {
      actions.notify("danger", "保存失败", errorMessage(cause));
    } finally {
      setSavingDefaults(false);
    }
  };

  const remove = async () => {
    if (!selected) return;
    setRemoving(true);
    try {
      await api.deleteProject(selected.id);
      actions.notify("ok", "项目已移除", selected.name);
      actions.selectProject(null, { replace: true });
      setConfirmRemove(false);
      void actions.refreshProjects();
      reload();
    } catch (cause) {
      actions.notify("danger", "移除失败", errorMessage(cause));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <>
      <PageHeader
        title="项目"
        actions={
          <Button
            size="sm"
            variant="primary"
            icon={<Plus className="size-3.5" />}
            onClick={() => setImportOpen(true)}
          >
            导入项目
          </Button>
        }
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[340px_minmax(0,1fr)]">
        <aside className="flex min-h-0 flex-col border-line lg:border-r">
          <div className="shrink-0 px-3 py-3">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
              <Input
                aria-label="搜索项目"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索项目"
                className="h-8 pl-8"
              />
            </div>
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
                {query.trim() ? "没有匹配的项目" : "还没有项目"}
              </p>
            ) : (
              <ul>
                {filtered.map((project) => {
                  const active = selected?.id === project.id;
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
                        <div className="flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-[13px] font-medium text-ink">
                            {project.name}
                          </span>
                          {project.confirmedCount ? (
                            <Pill tone="ok" mono className="shrink-0">
                              {project.confirmedCount} 已确认
                            </Pill>
                          ) : null}
                        </div>
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="min-w-0 truncate font-mono text-[11.5px] text-faint">
                            {projectSourceSummary(project)}
                          </span>
                          {project.gitBranch ? (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-hover px-1.5 py-0.5 font-mono text-[11px] text-muted">
                              <GitBranch className="size-3 text-faint" />
                              {project.gitBranch}
                            </span>
                          ) : null}
                        </div>
                        <span className="text-[11.5px] text-faint">
                          {project.lastRunAt ? `最近运行 ${formatRelative(project.lastRunAt)}` : "尚未运行"}
                        </span>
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
                        <CopyButton value={selected.repoUrl} label="复制仓库地址" size="sm" />
                      ) : null}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <Pill>{projectSourceLabel(selected)}</Pill>
                      {typeof selected.fileCount === "number" ? (
                        <Pill mono>{selected.fileCount} 个文件</Pill>
                      ) : null}
                      {selected.gitBranch ? (
                        <Pill mono>
                          <GitBranch className="size-3" />
                          {selected.gitBranch}
                        </Pill>
                      ) : null}
                      {selected.gitCommit ? <Pill mono>{shortId(selected.gitCommit, 8)}</Pill> : null}
                      {selected.runsCount ? <Pill mono>{selected.runsCount} 次审计</Pill> : null}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      variant="primary"
                      icon={<Play className="size-3.5" />}
                      onClick={() =>
                        actions.openNewAudit({
                          projectId: selected.id,
                          businessContextText: selected.businessContextText,
                          budgetUsd: selected.defaultBudgetUsd,
                          wallClockMinutes: selected.defaultWallClockMinutes,
                          enableDynamicVerification: selected.defaultEnableDynamicVerification,
                        })
                      }
                    >
                      开始审计
                    </Button>
                    <Button
                      icon={<MessageSquare className="size-3.5" />}
                      onClick={() => actions.openChat({ projectId: selected.id })}
                    >
                      进入对话
                    </Button>
                    {confirmRemove ? (
                      <Button variant="danger" loading={removing} onClick={() => void remove()}>
                        确认移除
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        icon={<Trash2 className="size-3.5" />}
                        onClick={() => setConfirmRemove(true)}
                      >
                        移除
                      </Button>
                    )}
                  </div>
                </div>
              </header>

              <section className="border-b border-line">
                <div className="flex items-center justify-between gap-3 px-6 pt-5 pb-3">
                  <h3 className="text-[13.5px] font-medium text-ink">最近审计记录</h3>
                  <span className="font-mono text-[12px] tabular-nums text-faint">{projectRuns.length}</span>
                </div>

                {projectRuns.length === 0 ? (
                  <p className="px-6 pb-5 text-[12.5px] text-faint">该项目还没有审计运行。</p>
                ) : (
                  <ul>
                    {projectRuns.map((run) => (
                      <li key={run.runId}>
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => actions.openRun(run.runId, "live")}
                          onKeyDown={(event) => {
                            if (event.key !== "Enter" && event.key !== " ") return;
                            event.preventDefault();
                            actions.openRun(run.runId, "live");
                          }}
                          aria-label={`打开运行 ${shortId(run.runId, 12)}`}
                          className="flint-focus-inset flex cursor-pointer flex-wrap items-center gap-3 border-t border-line px-6 py-3 transition-colors duration-150 hover:bg-hover"
                        >
                          <LeadStatePill state={run.status} />
                          <span className="font-mono text-[12px] text-faint">{shortId(run.runId, 12)}</span>
                          <span className="text-[12px] text-faint">{formatRelative(run.startedAt)}</span>
                          <span className="font-mono text-[11.5px] tabular-nums text-muted">
                            {run.factsCount} 关键发现 · {run.claimsCount} 候选漏洞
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
                            漏洞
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
                            报告
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="px-6 py-5">
                <h3 className="text-[13.5px] font-medium text-ink">项目业务边界与默认配置</h3>

                <div className="mt-4">
                  <div className="flex items-center justify-between gap-3">
                    <label htmlFor="project-boundary" className="text-[13px] text-ink">
                      业务边界说明
                    </label>
                    <div className="flex items-center gap-2">
                      {boundarySaved && !boundaryDirty ? (
                        <span className="flex items-center gap-1 text-[12px] text-ok">
                          <Check className="size-3.5" />
                          已保存
                        </span>
                      ) : null}
                      {boundaryDirty ? (
                        <Button
                          size="sm"
                          variant="primary"
                          loading={savingBoundary}
                          onClick={() => void saveBoundary()}
                        >
                          保存
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <Textarea
                    id="project-boundary"
                    aria-label="业务边界说明"
                    rows={8}
                    value={boundary}
                    onChange={(event) => {
                      setBoundary(event.target.value);
                      setBoundarySaved(false);
                    }}
                    placeholder="用 Markdown 描述该项目的业务边界、可信输入面与不应触碰的路径…"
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
                    默认扫描参数
                  </button>

                  {defaultsOpen ? (
                    <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-3">
                      <Field label="预算上限 USD">
                        <Input
                          aria-label="预算上限 USD"
                          type="number"
                          min={0}
                          step={1}
                          value={defaults.budget}
                          onChange={(event) => {
                            setDefaults((current) => ({ ...current, budget: event.target.value }));
                            setDefaultsSaved(false);
                          }}
                          placeholder="不限 / 沿用全局"
                          className="font-mono tabular-nums"
                        />
                      </Field>
                      <Field label="时长上限 分钟">
                        <Input
                          aria-label="时长上限 分钟"
                          type="number"
                          min={0}
                          step={10}
                          value={defaults.minutes}
                          onChange={(event) => {
                            setDefaults((current) => ({ ...current, minutes: event.target.value }));
                            setDefaultsSaved(false);
                          }}
                          placeholder="不限 / 沿用全局"
                          className="font-mono tabular-nums"
                        />
                      </Field>
                      <div className="flex flex-col gap-1.5">
                        <span className="text-[12.5px] font-medium text-muted">动态验证</span>
                        <div className="flex h-8 items-center">
                          <SwitchControl
                            checked={defaults.dynamic}
                            onChange={() => {
                              setDefaults((current) => ({ ...current, dynamic: !current.dynamic }));
                              setDefaultsSaved(false);
                            }}
                            label="动态验证"
                          />
                        </div>
                      </div>
                    </div>
                  ) : null}

                  {defaultsOpen ? (
                    <div className="mt-4 flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={!defaultsDirty}
                        loading={savingDefaults}
                        onClick={() => void saveDefaults()}
                      >
                        保存
                      </Button>
                      {defaultsSaved && !defaultsDirty ? (
                        <span className="flex items-center gap-1 text-[12px] text-ok">
                          <Check className="size-3.5" />
                          已保存
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </section>
            </>
          ) : (
            <EmptyState
              title={query.trim() ? "没有匹配的项目" : "还没有项目"}
              description={query.trim() ? undefined : "通过 Git 仓库、压缩包或文件夹导入源码后即可发起审计"}
              action={
                query.trim() ? null : (
                  <Button variant="primary" icon={<Plus className="size-3.5" />} onClick={() => setImportOpen(true)}>
                    导入项目
                  </Button>
                )
              }
            />
          )}
        </section>
      </div>

      <ImportProjectDrawer
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={(project) => {
          setProjects([project, ...projects.filter((item) => item.id !== project.id)]);
          actions.selectProject(project.id);
          reload();
        }}
      />
    </>
  );
}
