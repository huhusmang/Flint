import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Folder, GitBranch, GitCommitHorizontal, Play, Plus, RefreshCw } from "lucide-react";
import { ImportProjectDrawer } from "./ImportProjectDrawer";
import { Drawer } from "./ui/Drawer";
import { PopoverMenu, type PopoverGroup } from "./ui/PopoverMenu";
import {
  Button,
  ErrorNotice,
  Field,
  Input,
  SegmentedControl,
  Textarea,
  cx,
} from "./ui/primitives";
import { api } from "../lib/api";
import { ROLE_LABELS, ROLE_ORDER, resolveWebRoleConfig } from "../lib/derive";
import { errorMessage, isAbortError } from "../lib/errors";
import { inferModelFamily } from "../lib/family";
import { formatRelative, formatUsd, shortId } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { projectSourceLabel, projectSourceSummary } from "../lib/projectDisplay";
import { useApp } from "../lib/store";
import { clampThinkingLevel, resolveThinkingSupport, THINKING_LABELS } from "../lib/thinking";
import { useConfig } from "../lib/useConfig";
import { useProjects } from "../lib/useProjects";
import type { ModelSpec, RoleConfig, RoleName, ThinkingLevel } from "../types/domain";
import type { ProjectBranchesResponse, ProviderProfileWithStatus, StartRunRequest } from "../types/contract";

type ScanMode = "static" | "dynamic";

const MODE_DYNAMIC: Record<ScanMode, boolean> = {
  static: false,
  dynamic: true,
};

interface RoleOverride {
  provider: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
}

type RoleOverrideMap = Partial<Record<RoleName, RoleOverride>>;

interface VersionTarget {
  kind: "branch" | "ref";
  value: string;
}

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

function commitsMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x.length < 7 || y.length < 7) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

export function NewAuditDrawer() {
  const { t } = useI18n();
  const { state, actions } = useApp();
  const open = state.newAuditOpen;
  const prefill = state.newAuditPrefill;
  const { config } = useConfig(open);
  const { projects, reload: reloadProjects, setProjects } = useProjects(open);

  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [targetVersion, setTargetVersion] = useState<VersionTarget>({ kind: "branch", value: "" });
  const [branchInfo, setBranchInfo] = useState<ProjectBranchesResponse | null>(null);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchRefreshToken, setBranchRefreshToken] = useState(0);
  const [syncingTarget, setSyncingTarget] = useState(false);
  const [customRef, setCustomRef] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [mode, setMode] = useState<ScanMode>("dynamic");
  const [budgetText, setBudgetText] = useState("");
  const [wallClockText, setWallClockText] = useState("");
  const [maxConcurrentAgents, setMaxConcurrentAgents] = useState(6);
  const [businessContextText, setBusinessContextText] = useState("");
  const [showContext, setShowContext] = useState(false);
  const [roleOverrides, setRoleOverrides] = useState<RoleOverrideMap>({});
  const [customModels, setCustomModels] = useState<Partial<Record<RoleName, string>>>({});
  const [profiles, setProfiles] = useState<ProviderProfileWithStatus[]>([]);
  const [showRoles, setShowRoles] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedProject = projects.find((project) => project.id === selectedProjectId) ?? null;

  useEffect(() => {
    if (!open) return;
    setSelectedProjectId(prefill?.projectId ?? "");
    setTargetVersion({ kind: "branch", value: prefill?.branch ?? "" });
    setCustomRef("");
    setSyncingTarget(false);
    setImportOpen(false);
    setRoleOverrides({});
    setCustomModels({});
    setShowRoles(false);
    setError(null);
  }, [open, prefill]);

  useEffect(() => {
    if (!open || !selectedProject || selectedProject.sourceType !== "git") {
      setBranchInfo(null);
      setBranchesLoading(false);
      if (!selectedProject || selectedProject.sourceType !== "git") {
        setTargetVersion({ kind: "branch", value: "" });
      }
      return;
    }
    const defaultBranch =
      (prefill?.projectId === selectedProject.id && prefill.branch) || selectedProject.gitBranch || "";
    setTargetVersion({ kind: "branch", value: defaultBranch });
    setCustomRef("");
  }, [open, selectedProject?.id, selectedProject?.sourceType, prefill]);

  useEffect(() => {
    if (!open || !selectedProject || selectedProject.sourceType !== "git") return;
    const controller = new AbortController();
    setBranchesLoading(true);
    api
      .listProjectBranches(selectedProject.id, controller.signal)
      .then((info) => {
        setBranchInfo(info);
        setBranchesLoading(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setBranchInfo(null);
        setBranchesLoading(false);
      });
    return () => controller.abort();
  }, [open, selectedProject?.id, selectedProject?.sourceType, branchRefreshToken]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    api
      .getProviders(controller.signal)
      .then((response) => setProfiles(response.providers))
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
      });
    return () => controller.abort();
  }, [open]);

  useEffect(() => {
    if (!open || selectedProject || !projects.length) return;
    const primary = projects.find((project) => project.aliasProjectIds?.includes(selectedProjectId));
    setSelectedProjectId(primary?.id ?? projects[0].id);
  }, [open, projects, selectedProject, selectedProjectId]);

  useEffect(() => {
    if (!open) return;
    const saved = config?.config;
    const initial = prefill?.projectId === selectedProject?.id ? prefill : null;
    const budget = initial?.budgetUsd ?? selectedProject?.defaultBudgetUsd ?? saved?.budgetUsd ?? 0;
    const minutes = initial?.wallClockMinutes ?? selectedProject?.defaultWallClockMinutes ?? saved?.wallClockMinutes ?? 0;
    const dynamic = initial?.enableDynamicVerification ?? selectedProject?.defaultEnableDynamicVerification ?? saved?.enableDynamicVerification;
    const context = initial?.businessContextText ?? selectedProject?.businessContextText ?? "";
    setBudgetText(budget > 0 ? String(budget) : "");
    setWallClockText(minutes > 0 ? String(minutes) : "");
    setMode(dynamic === false ? "static" : "dynamic");
    setBusinessContextText(context);
    setShowContext(Boolean(context));
  }, [open, selectedProject?.id, selectedProject?.updatedAt, prefill, config]);

  useEffect(() => {
    if (open && config) setMaxConcurrentAgents(config.config.maxConcurrentAgents);
  }, [open, config]);

  const projectGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "projects",
        label: t("drawer.newAudit.importedProjects"),
        items: projects.map((project) => ({
          id: project.id,
          label: project.name,
          description: projectSourceSummary(project),
          hint: project.gitBranch || projectSourceLabel(project),
          icon: <Folder className="size-3.5" />,
          selected: project.id === selectedProjectId,
          onSelect: () => setSelectedProjectId(project.id),
        })),
      },
    ],
    [projects, selectedProjectId, t],
  );

  const availableBranches = useMemo(() => {
    if (!selectedProject || selectedProject.sourceType !== "git") return [];
    return [
      ...new Set(
        [
          ...(targetVersion.kind === "branch" && targetVersion.value ? [targetVersion.value] : []),
          ...(selectedProject.gitBranch ? [selectedProject.gitBranch] : []),
          ...(selectedProject.cachedBranches ?? []),
          ...(branchInfo?.branches ?? []),
        ].filter((b) => b && b !== "HEAD"),
      ),
    ];
  }, [selectedProject, targetVersion, branchInfo]);

  const branchCommitFor = (branchName: string): string | undefined => {
    if (!branchName) return undefined;
    const mapped = branchInfo?.branchCommits?.[branchName];
    if (mapped) return shortId(mapped, 8);
    if (selectedProject?.gitBranch === branchName && selectedProject.gitCommit) {
      return shortId(selectedProject.gitCommit, 8);
    }
    return undefined;
  };

  const matchedCommitSnapshot = useMemo(() => {
    if (targetVersion.kind !== "ref" || !targetVersion.value) return null;
    return (
      (branchInfo?.commits ?? []).find((c) =>
        commitsMatch(c.fullCommit ?? c.commit, targetVersion.value),
      ) ?? null
    );
  }, [branchInfo?.commits, targetVersion]);

  const selectedBranchCommit =
    targetVersion.kind === "branch" ? branchCommitFor(targetVersion.value) : undefined;

  const targetSummaryText = useMemo(() => {
    if (!selectedProject || selectedProject.sourceType !== "git" || !targetVersion.value) return "";
    if (targetVersion.kind === "branch") {
      return selectedBranchCommit
        ? `${targetVersion.value} @ ${selectedBranchCommit}`
        : t("drawer.newAudit.branchRemoteLatest", { branch: targetVersion.value });
    }
    return HEX_SHA_RE.test(targetVersion.value)
      ? shortId(targetVersion.value, 8)
      : targetVersion.value;
  }, [selectedProject, targetVersion, selectedBranchCommit, t]);

  const versionGroups = useMemo<PopoverGroup[]>(() => {
    if (!selectedProject || selectedProject.sourceType !== "git") return [];
    const groups: PopoverGroup[] = [
      {
        id: "branches",
        label: branchInfo?.remoteReachable
          ? t("drawer.newAudit.branchesRemoteLocal")
          : t("drawer.newAudit.branches"),
        items: availableBranches.map((name) => {
          const sha = branchCommitFor(name);
          return {
            id: `branch:${name}`,
            label: name,
            icon: <GitBranch className="size-3.5" />,
            mono: true,
            hint: sha
              ? name === selectedProject.gitBranch
                ? t("drawer.newAudit.currentSha", { sha })
                : sha
              : t("drawer.newAudit.remoteLatest"),
            selected: targetVersion.kind === "branch" && targetVersion.value === name,
            onSelect: () => setTargetVersion({ kind: "branch", value: name }),
          };
        }),
      },
    ];
    const commits = branchInfo?.commits ?? [];
    if (commits.length > 0) {
      groups.push({
        id: "commits",
        label: t("drawer.newAudit.commitsGroup"),
        items: commits.map((item) => {
          const refVal = item.fullCommit ?? item.commit;
          const descParts = [
            item.branch,
            item.lastRunAt ? t("drawer.newAudit.auditedAt", { time: formatRelative(item.lastRunAt) }) : null,
          ].filter(Boolean);
          return {
            id: `commit:${refVal}`,
            label: shortId(item.commit, 8),
            description: descParts.join(" · ") || t("drawer.newAudit.localSnapshot"),
            icon: <GitCommitHorizontal className="size-3.5" />,
            mono: true,
            hint: item.cached ? t("drawer.newAudit.cached") : t("drawer.newAudit.history"),
            selected:
              targetVersion.kind === "ref" &&
              commitsMatch(refVal, targetVersion.value),
            onSelect: () => setTargetVersion({ kind: "ref", value: refVal }),
          };
        }),
      });
    }
    return groups;
  }, [selectedProject, availableBranches, branchInfo, targetVersion, t]);

  const syncSelectedBranch = async () => {
    if (!selectedProject || targetVersion.kind !== "branch" || !targetVersion.value || syncingTarget) return;
    setSyncingTarget(true);
    setError(null);
    try {
      const result = await api.syncProject(selectedProject.id, { branch: targetVersion.value });
      setProjects((current) => [result.project, ...current.filter((item) => item.id !== result.project.id)]);
      const shaText = result.currentCommit ? shortId(result.currentCommit, 8) : undefined;
      const commitDetail =
        result.updated && result.previousCommit && result.currentCommit
          ? `${shortId(result.previousCommit, 8)} → ${shortId(result.currentCommit, 8)}`
          : shaText ?? targetVersion.value;
      actions.notify(
        "ok",
        result.updated ? t("drawer.newAudit.syncUpdated") : t("drawer.newAudit.syncUpToDate"),
        commitDetail,
      );
      setBranchRefreshToken((n) => n + 1);
      void actions.refreshProjects();
    } catch (cause) {
      actions.notify("danger", t("drawer.newAudit.syncFailed"), errorMessage(cause));
    } finally {
      setSyncingTarget(false);
    }
  };

  const parsedBudgetUsd = budgetText.trim() === "" ? 0 : Math.max(0, Number(budgetText));
  const parsedWallClockMinutes = wallClockText.trim() === "" ? 0 : Math.max(0, Number(wallClockText));

  const setOverride = (role: RoleName, patch: Partial<RoleOverride>) => {
    setRoleOverrides((current) => {
      const existing = current[role] ?? { provider: "", model: "" };
      const next = { ...existing, ...patch };
      if (!next.provider && !next.model && !next.thinkingLevel) {
        const rest: RoleOverrideMap = { ...current };
        delete rest[role];
        return rest;
      }
      return { ...current, [role]: next };
    });
  };

  const findProfile = (providerKey: string | undefined): ProviderProfileWithStatus | null => {
    if (!providerKey) return null;
    const needle = providerKey.toLowerCase();
    return (
      profiles.find((item) => item.id.toLowerCase() === needle) ??
      profiles.find((item) => item.provider.toLowerCase() === needle) ??
      null
    );
  };

  const submit = async () => {
    if (!selectedProject) {
      setError(t("drawer.newAudit.errNoProject"));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const roles: Partial<Record<RoleName, Partial<RoleConfig>>> = {};
      for (const role of ROLE_ORDER) {
        const override = roleOverrides[role];
        if (!override || (!override.provider && !override.model && !override.thinkingLevel)) continue;
        const baseModel = resolveWebRoleConfig(config?.config.roles, role)?.model;
        const profile = override.provider ? findProfile(override.provider) : null;
        const resolvedProvider = profile ? profile.id : (override.provider || (baseModel?.provider ?? ""));
        const resolvedModel = profile
          ? (override.model || profile.models[0] || (baseModel?.model ?? ""))
          : (override.model || (baseModel?.model ?? ""));
        const support = resolveThinkingSupport(profiles, resolvedProvider, resolvedModel);
        const resolvedThinking = override.thinkingLevel
          ? support.unsupported
            ? "off"
            : clampThinkingLevel(support.levels, override.thinkingLevel)
          : undefined;
        const model: ModelSpec = profile
          ? {
              provider: resolvedProvider,
              model: resolvedModel,
              api: profile.api,
              baseUrl: profile.baseUrl,
              apiKeyEnv: profile.apiKeyEnv,
              family: inferModelFamily({
                provider: resolvedProvider,
                model: resolvedModel,
                family: profile.family,
              }),
              ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
            }
          : {
              provider: resolvedProvider,
              model: resolvedModel,
              ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
            };
        roles[role] = { model };
      }

      const body: StartRunRequest = {
        projectId: selectedProject.id,
        ...(selectedProject.sourceType === "git" && targetVersion.value.trim()
          ? targetVersion.kind === "branch"
            ? { branch: targetVersion.value.trim() }
            : { ref: targetVersion.value.trim() }
          : {}),
        budgetUsd: Number.isFinite(parsedBudgetUsd) ? parsedBudgetUsd : 0,
        wallClockMinutes: Number.isFinite(parsedWallClockMinutes) ? parsedWallClockMinutes : 0,
        maxConcurrentAgents: Number.isFinite(maxConcurrentAgents) ? Math.max(1, maxConcurrentAgents) : undefined,
        enableDynamicVerification: MODE_DYNAMIC[mode],
      };
      if (businessContextText.trim()) body.businessContextText = businessContextText;
      if (Object.keys(roles).length > 0) body.roles = roles;

      const result = await api.startRun(body);
      actions.notify(
        "ok",
        t("drawer.newAudit.startedToast"),
        targetSummaryText ? `${selectedProject.name} · ${targetSummaryText}` : selectedProject.name,
      );
      actions.closeNewAudit();
      await actions.refreshRuns();
      actions.openRun(result.runId, "live");
      actions.refreshDetail();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Drawer
        open={open}
        busy={submitting}
        onClose={() => actions.closeNewAudit()}
        title={t("action.newAudit")}
        footer={
          <div className="flex items-center justify-between gap-4">
            <p className="min-w-0 truncate font-mono text-[12px] tabular-nums text-muted">
              {selectedProject
                ? `${selectedProject.name}${targetSummaryText ? ` · ${targetSummaryText}` : ""} · ${parsedBudgetUsd > 0 ? formatUsd(parsedBudgetUsd) : t("drawer.newAudit.unlimitedBudget")} · ${parsedWallClockMinutes > 0 ? t("drawer.newAudit.minutesValue", { minutes: parsedWallClockMinutes }) : t("drawer.newAudit.unlimitedTime")} · ${t("drawer.newAudit.concurrencySummary", { count: maxConcurrentAgents })}`
                : t("drawer.newAudit.noProjectSelected")}
            </p>
            <Button
              variant="primary"
              icon={<Play className="size-4" />}
              loading={submitting}
              disabled={!selectedProject}
              onClick={() => void submit()}
            >
              {t("drawer.newAudit.start")}
            </Button>
          </div>
        }
      >
        <div className="divide-y divide-line">
          <section className="px-5 py-4">
            <Field label={t("drawer.newAudit.targetProject")}>
              <div className="flex items-center gap-2">
                {projects.length > 0 ? (
                  <PopoverMenu
                    label={t("drawer.newAudit.selectProjectAria")}
                    groups={projectGroups}
                    width={340}
                    searchPlaceholder={t("drawer.newAudit.searchProjects")}
                  >
                    {({ ref, open: menuOpen, toggle }) => (
                      <button
                        ref={ref}
                        type="button"
                        onClick={toggle}
                        aria-expanded={menuOpen}
                        aria-haspopup="menu"
                        aria-label={t("drawer.newAudit.selectProjectAria")}
                        className="flint-focus flex h-8 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-line-control bg-canvas px-2.5 text-[13px] text-ink transition-colors duration-150 hover:border-line-hover"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Folder className="size-3.5 shrink-0 text-faint" />
                          <span className="truncate">
                            {selectedProject?.name ?? t("drawer.newAudit.selectProjectPlaceholder")}
                          </span>
                        </span>
                        <ChevronDown className="size-3.5 shrink-0 text-faint" />
                      </button>
                    )}
                  </PopoverMenu>
                ) : (
                  <p className="flex h-8 min-w-0 flex-1 items-center rounded-lg border border-dashed border-line-control px-3 text-[12.5px] text-faint">
                    {t("drawer.newAudit.noProjectsYet")}
                  </p>
                )}
                <Button icon={<Plus className="size-3.5" />} onClick={() => setImportOpen(true)}>
                  {t("action.importProject")}
                </Button>
              </div>
            </Field>
            {selectedProject ? (
              <p className="mt-2 truncate font-mono text-[11.5px] text-faint">
                {projectSourceLabel(selectedProject)} · {projectSourceSummary(selectedProject)}
                {typeof selectedProject.fileCount === "number" &&
                projectSourceSummary(selectedProject) !==
                  t("projectSource.fileCount", { count: selectedProject.fileCount })
                  ? ` · ${t("drawer.newAudit.fileCount", { count: selectedProject.fileCount })}`
                  : ""}
              </p>
            ) : null}

            {selectedProject?.sourceType === "git" ? (
              <div className="mt-3">
                <Field label={t("drawer.newAudit.targetVersion")}>
                  <div className="flex items-center gap-2">
                    <PopoverMenu
                      label={t("drawer.newAudit.selectVersionAria")}
                      groups={versionGroups}
                      width={340}
                      searchThreshold={5}
                      searchPlaceholder={t("drawer.newAudit.searchVersion")}
                      emptyLabel={
                        branchesLoading
                          ? t("drawer.newAudit.loadingVersions")
                          : t("drawer.newAudit.noMatchingVersions")
                      }
                      footer={(close) => (
                        <form
                          className="flex items-center gap-1.5 p-1"
                          onSubmit={(event) => {
                            event.preventDefault();
                            const next = customRef.trim();
                            if (!next) return;
                            setTargetVersion({
                              kind: availableBranches.includes(next) ? "branch" : "ref",
                              value: next,
                            });
                            setCustomRef("");
                            close();
                          }}
                        >
                          <input
                            aria-label={t("drawer.newAudit.customRefAria")}
                            value={customRef}
                            onChange={(event) => setCustomRef(event.target.value)}
                            placeholder={t("drawer.newAudit.customRefPlaceholder")}
                            className="h-7 min-w-0 flex-1 rounded-md bg-transparent px-2 font-mono text-[12px] text-ink outline-none placeholder:text-faint"
                            spellCheck={false}
                          />
                          <Button size="xs" variant="ghost" disabled={!customRef.trim()} type="submit">
                            {t("drawer.common.use")}
                          </Button>
                        </form>
                      )}
                    >
                      {({ ref, open: menuOpen, toggle }) => (
                        <button
                          ref={ref}
                          type="button"
                          onClick={toggle}
                          aria-expanded={menuOpen}
                          aria-haspopup="menu"
                          aria-label={t("drawer.newAudit.selectVersionAria")}
                          className="flint-focus flex h-8 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-line-control bg-canvas px-2.5 text-[13px] text-ink transition-colors duration-150 hover:border-line-hover"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {targetVersion.kind === "branch" ? (
                              <GitBranch className="size-3.5 shrink-0 text-faint" />
                            ) : (
                              <GitCommitHorizontal className="size-3.5 shrink-0 text-faint" />
                            )}
                            <span className="truncate font-mono text-[12.5px]">
                              {targetVersion.value
                                ? targetVersion.kind === "ref" && HEX_SHA_RE.test(targetVersion.value)
                                  ? shortId(targetVersion.value, 8)
                                  : targetVersion.value
                                : branchesLoading
                                  ? t("drawer.newAudit.loadingVersionsShort")
                                  : t("drawer.common.defaultBranch")}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            {targetVersion.kind === "branch" && targetVersion.value ? (
                              <span className="font-mono text-[11px] text-faint">
                                {selectedBranchCommit ?? t("drawer.newAudit.remoteLatest")}
                              </span>
                            ) : targetVersion.kind === "ref" && targetVersion.value ? (
                              <span className="text-[11px] text-faint">
                                {matchedCommitSnapshot?.cached
                                  ? t("drawer.newAudit.localSnapshot")
                                  : t("drawer.newAudit.customRefBadge")}
                              </span>
                            ) : null}
                            <ChevronDown className="size-3.5 shrink-0 text-faint" />
                          </span>
                        </button>
                      )}
                    </PopoverMenu>
                    {targetVersion.kind === "branch" && targetVersion.value ? (
                      <Button
                        icon={<RefreshCw className="size-3.5" />}
                        loading={syncingTarget}
                        disabled={submitting}
                        title={t("drawer.newAudit.syncBranchTitle", { branch: targetVersion.value })}
                        onClick={() => void syncSelectedBranch()}
                      >
                        {t("drawer.newAudit.syncLatest")}
                      </Button>
                    ) : null}
                  </div>
                </Field>
              </div>
            ) : null}
          </section>

          <section className="px-5 py-4">
            <Field label={t("drawer.newAudit.verificationMode")}>
              <SegmentedControl
                ariaLabel={t("drawer.newAudit.verificationMode")}
                value={mode}
                onChange={setMode}
                options={[
                  { id: "dynamic", label: t("drawer.newAudit.mode.dynamic") },
                  { id: "static", label: t("drawer.newAudit.mode.static") },
                ]}
                fullWidth
              />
            </Field>

            <div className="mt-4 grid grid-cols-3 gap-3">
              <Field label={t("drawer.newAudit.budgetCap")}>
                <Input
                  aria-label={t("drawer.newAudit.budgetCap")}
                  type="number"
                  min={0}
                  step={1}
                  value={budgetText}
                  placeholder={t("drawer.newAudit.unlimited")}
                  onChange={(event) => setBudgetText(event.target.value)}
                  className="font-mono tabular-nums"
                />
              </Field>
              <Field label={t("drawer.newAudit.timeCap")}>
                <Input
                  aria-label={t("drawer.newAudit.timeCap")}
                  type="number"
                  min={0}
                  step={10}
                  value={wallClockText}
                  placeholder={t("drawer.newAudit.unlimited")}
                  onChange={(event) => setWallClockText(event.target.value)}
                  className="font-mono tabular-nums"
                />
              </Field>
              <Field label={t("drawer.newAudit.concurrency")}>
                <Input
                  aria-label={t("drawer.newAudit.concurrency")}
                  type="number"
                  min={1}
                  step={1}
                  value={maxConcurrentAgents}
                  onChange={(event) => setMaxConcurrentAgents(Math.max(1, Number(event.target.value) || 1))}
                  className="font-mono tabular-nums"
                />
              </Field>
            </div>
          </section>

          <section className="px-5 py-3">
            <button
              type="button"
              aria-expanded={showContext}
              onClick={() => setShowContext((current) => !current)}
              className="flint-focus flex w-full items-center gap-1.5 py-1 text-[13px] font-medium text-ink transition-colors duration-150 hover:text-muted"
            >
              {showContext ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
              {t("drawer.newAudit.businessContext")}
            </button>
            {showContext ? (
              <Textarea
                aria-label={t("drawer.newAudit.businessContext")}
                rows={5}
                value={businessContextText}
                onChange={(event) => setBusinessContextText(event.target.value)}
                className="mt-2 font-mono text-[12.5px]"
              />
            ) : null}
          </section>

          <section className="px-5 py-3">
            <button
              type="button"
              aria-expanded={showRoles}
              onClick={() => setShowRoles((current) => !current)}
              className="flint-focus flex w-full items-center gap-1.5 py-1 text-[13px] font-medium text-ink transition-colors duration-150 hover:text-muted"
            >
              {showRoles ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
              {t("drawer.newAudit.roleOverrides")}
            </button>
            {showRoles ? (
              <div className="mt-3 space-y-3">
                {ROLE_ORDER.map((role) => {
                  const override = roleOverrides[role] ?? { provider: "", model: "" };
                  const baseModel = resolveWebRoleConfig(config?.config.roles, role)?.model;
                  const selectedProfile = override.provider ? findProfile(override.provider) : null;
                  const effectiveProfile = selectedProfile ?? findProfile(baseModel?.provider);
                  const effectiveProviderKey = override.provider || baseModel?.provider;
                  const effectiveModelId = override.model || baseModel?.model;
                  const thinkingSupport = resolveThinkingSupport(
                    profiles,
                    effectiveProviderKey,
                    effectiveModelId,
                  );
                  const effectiveOverrideThinking = override.thinkingLevel
                    ? clampThinkingLevel(thinkingSupport.levels, override.thinkingLevel)
                    : undefined;
                  const enabledProfiles = profiles.filter((item) => item.enabled);
                  const otherProfiles = profiles.filter((item) => !item.enabled);
                  const toProviderItem = (item: ProviderProfileWithStatus) => ({
                    id: item.id,
                    label: item.name,
                    description: `${item.id} · ${t("drawer.newAudit.modelCount", { count: item.models.length })}`,
                    dot: (item.hasApiKey ? "ok" : "warn") as "ok" | "warn",
                    hint: item.hasApiKey ? undefined : t("drawer.newAudit.noKeyShort"),
                    selected: override.provider === item.id,
                    onSelect: () => {
                      const nextModelId = item.models.includes(override.model)
                        ? override.model
                        : (item.models[0] ?? "");
                      const nextSupport = resolveThinkingSupport(profiles, item.id, nextModelId);
                      setOverride(role, {
                        provider: item.id,
                        model: nextModelId,
                        ...(override.thinkingLevel
                          ? {
                              thinkingLevel: nextSupport.unsupported
                                ? undefined
                                : clampThinkingLevel(nextSupport.levels, override.thinkingLevel),
                            }
                          : {}),
                      });
                    },
                  });
                  const providerGroups: PopoverGroup[] = [
                    {
                      id: "inherit",
                      items: [
                        {
                          id: "inherit",
                          label: t("drawer.newAudit.inheritGlobal"),
                          description: baseModel ? `${baseModel.provider} · ${baseModel.model}` : undefined,
                          selected: !override.provider,
                          onSelect: () => setOverride(role, { provider: "", model: "" }),
                        },
                      ],
                    },
                    ...(enabledProfiles.length > 0
                      ? [
                          {
                            id: "enabled",
                            label: t("drawer.newAudit.enabledProviders"),
                            items: enabledProfiles.map(toProviderItem),
                          },
                        ]
                      : []),
                    ...(otherProfiles.length > 0
                      ? [
                          {
                            id: "others",
                            label: t("drawer.newAudit.otherProviders"),
                            items: otherProfiles.map(toProviderItem),
                          },
                        ]
                      : []),
                  ];
                  const modelGroups: PopoverGroup[] = [
                    {
                      id: "inherit",
                      items: [
                        {
                          id: "inherit",
                          label: t("drawer.newAudit.inheritDefault"),
                          description: baseModel?.model,
                          selected: !override.model,
                          onSelect: () => setOverride(role, { model: "" }),
                        },
                      ],
                    },
                    ...(effectiveProfile && effectiveProfile.models.length > 0
                      ? [
                          {
                            id: "models",
                            label: t("drawer.newAudit.providerModels", { provider: effectiveProfile.name }),
                            items: effectiveProfile.models.map((item) => ({
                              id: item,
                              label: item,
                              mono: true,
                              selected: override.model === item,
                              onSelect: () => {
                                const nextSupport = resolveThinkingSupport(
                                  profiles,
                                  effectiveProviderKey,
                                  item,
                                );
                                setOverride(role, {
                                  model: item,
                                  ...(override.thinkingLevel
                                    ? {
                                        thinkingLevel: nextSupport.unsupported
                                          ? undefined
                                          : clampThinkingLevel(nextSupport.levels, override.thinkingLevel),
                                      }
                                    : {}),
                                });
                              },
                            })),
                          },
                        ]
                      : []),
                  ];
                  const customModelValue = customModels[role] ?? "";
                  const roleName = ROLE_LABELS[role];
                  const providerAria = t("drawer.newAudit.roleProviderAria", { role: roleName });
                  const modelAria = t("drawer.newAudit.roleModelAria", { role: roleName });
                  const thinkingAria = t("drawer.common.thinkingAria", { target: roleName });
                  return (
                    <div
                      key={role}
                      className="grid grid-cols-[96px_minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-2"
                    >
                      <p className="pb-2 text-[12.5px] text-ink">{roleName}</p>
                      <PopoverMenu
                        label={providerAria}
                        width={280}
                        searchPlaceholder={t("drawer.newAudit.searchProviders")}
                        groups={providerGroups}
                      >
                        {({ ref, open: menuOpen, toggle }) => (
                          <button
                            ref={ref}
                            type="button"
                            onClick={toggle}
                            aria-expanded={menuOpen}
                            aria-haspopup="menu"
                            aria-label={providerAria}
                            className="flint-focus flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-line-control bg-canvas px-2.5 text-[13px] text-ink transition-colors duration-150 hover:border-line-hover"
                          >
                            <span
                              className={cx(
                                "min-w-0 truncate",
                                !override.provider && "text-muted",
                              )}
                            >
                              {selectedProfile?.name ?? (override.provider || t("drawer.newAudit.inheritGlobal"))}
                            </span>
                            <ChevronDown className="size-3.5 shrink-0 text-faint" />
                          </button>
                        )}
                      </PopoverMenu>
                      <PopoverMenu
                        label={modelAria}
                        width={300}
                        searchThreshold={6}
                        searchPlaceholder={t("drawer.newAudit.searchModels")}
                        emptyLabel={t("drawer.newAudit.noModelsInProvider")}
                        groups={modelGroups}
                        footer={(close) => (
                          <form
                            className="flex items-center gap-1.5 p-1"
                            onSubmit={(event) => {
                              event.preventDefault();
                              const value = customModelValue.trim();
                              if (!value) return;
                              setOverride(role, { model: value });
                              setCustomModels((current) => ({ ...current, [role]: "" }));
                              close();
                            }}
                          >
                            <input
                              aria-label={t("drawer.newAudit.customModelAria", { role: roleName })}
                              value={customModelValue}
                              onChange={(event) =>
                                setCustomModels((current) => ({ ...current, [role]: event.target.value }))
                              }
                              placeholder={t("drawer.newAudit.customModelPlaceholder")}
                              className="h-7 min-w-0 flex-1 rounded-md bg-transparent px-2 font-mono text-[12px] text-ink outline-none placeholder:text-faint"
                            />
                            <Button
                              size="xs"
                              variant="ghost"
                              icon={<Plus className="size-3" />}
                              disabled={!customModelValue.trim()}
                              type="submit"
                            >
                              {t("drawer.common.use")}
                            </Button>
                          </form>
                        )}
                      >
                        {({ ref, open: menuOpen, toggle }) => (
                          <button
                            ref={ref}
                            type="button"
                            onClick={toggle}
                            aria-expanded={menuOpen}
                            aria-haspopup="menu"
                            aria-label={modelAria}
                            className="flint-focus flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-line-control bg-canvas px-2.5 text-[13px] text-ink transition-colors duration-150 hover:border-line-hover"
                          >
                            <span
                              className={cx(
                                "min-w-0 truncate font-mono text-[12px]",
                                !override.model && "text-muted",
                              )}
                            >
                              {override.model || baseModel?.model || t("drawer.newAudit.inheritDefault")}
                            </span>
                            <ChevronDown className="size-3.5 shrink-0 text-faint" />
                          </button>
                        )}
                      </PopoverMenu>
                      {thinkingSupport.unsupported ? (
                        <button
                          type="button"
                          disabled
                          aria-label={thinkingAria}
                          title={t("drawer.common.thinkingUnsupportedTitle")}
                          className="inline-flex h-8 shrink-0 cursor-not-allowed items-center gap-1.5 rounded-lg border border-line bg-subtle px-2.5 text-[12.5px] text-faint"
                        >
                          <span>{t("drawer.common.thinkingUnsupportedChip")}</span>
                        </button>
                      ) : (
                        <PopoverMenu
                          label={thinkingAria}
                          align="end"
                          width={180}
                          groups={[
                            {
                              id: "thinking",
                              items: [
                                {
                                  id: "inherit",
                                  label: t("drawer.newAudit.inheritGlobal"),
                                  selected: !override.thinkingLevel,
                                  onSelect: () => setOverride(role, { thinkingLevel: undefined }),
                                },
                                ...thinkingSupport.levels.map((level) => ({
                                  id: level,
                                  label: THINKING_LABELS[level],
                                  selected: effectiveOverrideThinking === level,
                                  onSelect: () => setOverride(role, { thinkingLevel: level }),
                                })),
                              ],
                            },
                          ]}
                        >
                          {({ ref, open: menuOpen, toggle }) => (
                            <button
                              ref={ref}
                              type="button"
                              onClick={toggle}
                              aria-expanded={menuOpen}
                              aria-haspopup="menu"
                              aria-label={thinkingAria}
                              className="flint-focus inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-line-control bg-canvas px-2.5 text-[13px] text-ink transition-colors duration-150 hover:border-line-hover"
                            >
                              <span>
                                {t("drawer.common.thinkingChip", {
                                  level: effectiveOverrideThinking
                                    ? THINKING_LABELS[effectiveOverrideThinking]
                                    : t("drawer.common.default"),
                                })}
                              </span>
                              <ChevronDown className="size-3.5 shrink-0 text-faint" />
                            </button>
                          )}
                        </PopoverMenu>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </section>

          {error ? (
            <div className="px-5 py-4">
              <ErrorNotice message={error} />
            </div>
          ) : null}
        </div>
      </Drawer>

      <ImportProjectDrawer
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={(project) => {
          setProjects([project, ...projects.filter((item) => item.id !== project.id)]);
          setSelectedProjectId(project.id);
          reloadProjects();
        }}
      />
    </>
  );
}
