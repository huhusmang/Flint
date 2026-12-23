import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Folder, Play, Plus } from "lucide-react";
import { ImportProjectDrawer } from "./ImportProjectDrawer";
import { Drawer } from "./ui/Drawer";
import { PopoverMenu, type PopoverGroup } from "./ui/PopoverMenu";
import {
  Button,
  ErrorNotice,
  Field,
  Input,
  SegmentedControl,
  Switch,
  Textarea,
  cx,
} from "./ui/primitives";
import { api } from "../lib/api";
import { ROLE_LABELS, ROLE_ORDER } from "../lib/derive";
import { errorMessage } from "../lib/errors";
import { formatUsd } from "../lib/format";
import { projectSourceLabel, projectSourceSummary } from "../lib/projectDisplay";
import { useApp } from "../lib/store";
import { useConfig } from "../lib/useConfig";
import { useProjects } from "../lib/useProjects";
import type { RoleConfig, RoleName, ThinkingLevel } from "../types/domain";
import type { StartRunRequest } from "../types/contract";

type ScanMode = "static" | "dynamic";

const MODES: Record<ScanMode, { label: string; dynamic: boolean }> = {
  static: { label: "静态深度审计", dynamic: false },
  dynamic: { label: "全流程动态验证（含容器 PoC）", dynamic: true },
};

const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
};

interface RoleOverride {
  provider: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
}

type RoleOverrideMap = Partial<Record<RoleName, RoleOverride>>;

export function NewAuditDrawer() {
  const { state, actions } = useApp();
  const open = state.newAuditOpen;
  const prefill = state.newAuditPrefill;
  const { config } = useConfig(open);
  const { projects, reload: reloadProjects, setProjects } = useProjects(open);

  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [mode, setMode] = useState<ScanMode>("dynamic");
  const [budgetText, setBudgetText] = useState("");
  const [wallClockText, setWallClockText] = useState("");
  const [maxConcurrentAgents, setMaxConcurrentAgents] = useState(6);
  const [enableDynamicVerification, setEnableDynamicVerification] = useState(true);
  const [businessContextText, setBusinessContextText] = useState("");
  const [showContext, setShowContext] = useState(false);
  const [roleOverrides, setRoleOverrides] = useState<RoleOverrideMap>({});
  const [showRoles, setShowRoles] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const saved = config?.config;
    const baseBudget = typeof prefill?.budgetUsd === "number" ? prefill.budgetUsd : (saved?.budgetUsd ?? 0);
    const baseWallClock =
      typeof prefill?.wallClockMinutes === "number"
        ? prefill.wallClockMinutes
        : (saved?.wallClockMinutes ?? 0);
    const baseConcurrent = saved?.maxConcurrentAgents ?? 6;
    const baseDynamic =
      typeof prefill?.enableDynamicVerification === "boolean"
        ? prefill.enableDynamicVerification
        : (saved?.enableDynamicVerification ?? true);

    setBudgetText(baseBudget > 0 ? String(baseBudget) : "");
    setWallClockText(baseWallClock > 0 ? String(baseWallClock) : "");
    setMaxConcurrentAgents(Math.max(1, baseConcurrent));
    setEnableDynamicVerification(baseDynamic);
    setMode(baseDynamic ? "dynamic" : "static");

    if (prefill?.projectId) {
      setSelectedProjectId(prefill.projectId);
    }
    if (prefill?.businessContextText) {
      setBusinessContextText(prefill.businessContextText);
      setShowContext(true);
    } else {
      setBusinessContextText("");
      setShowContext(false);
    }
  }, [open, prefill, config]);

  // Auto-select first project when none chosen yet
  useEffect(() => {
    if (!open || selectedProjectId || projects.length === 0) return;
    setSelectedProjectId(projects[0].id);
  }, [open, selectedProjectId, projects]);

  const providers = config?.availableProviders ?? [];
  const selectedProject = useMemo(
    () => projects.find((project) => project.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );

  const projectGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "projects",
        label: "已导入项目",
        items: projects.map((project) => ({
          id: project.id,
          label: project.name,
          description: projectSourceSummary(project),
          hint: projectSourceLabel(project),
          icon: <Folder className="size-3.5" />,
          selected: project.id === selectedProjectId,
          onSelect: () => {
            setSelectedProjectId(project.id);
            if (project.businessContextText && !businessContextText.trim()) {
              setBusinessContextText(project.businessContextText);
            }
          },
        })),
      },
    ],
    [projects, selectedProjectId, businessContextText],
  );

  const applyMode = (next: ScanMode) => {
    setMode(next);
    setEnableDynamicVerification(MODES[next].dynamic);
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

  const submit = async () => {
    if (!selectedProject) {
      setError("请先选择或导入目标项目");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const roles: Partial<Record<RoleName, Partial<RoleConfig>>> = {};
      for (const role of ROLE_ORDER) {
        const override = roleOverrides[role];
        if (!override || (!override.provider && !override.model && !override.thinkingLevel)) continue;
        roles[role] = {
          model: {
            provider: override.provider || (config?.config.roles[role].model.provider ?? ""),
            model: override.model || (config?.config.roles[role].model.model ?? ""),
            ...(override.thinkingLevel ? { thinkingLevel: override.thinkingLevel } : {}),
          },
        };
      }

      const body: StartRunRequest = {
        projectId: selectedProject.id,
        budgetUsd: Number.isFinite(parsedBudgetUsd) ? parsedBudgetUsd : 0,
        wallClockMinutes: Number.isFinite(parsedWallClockMinutes) ? parsedWallClockMinutes : 0,
        maxConcurrentAgents: Number.isFinite(maxConcurrentAgents) ? Math.max(1, maxConcurrentAgents) : undefined,
        enableDynamicVerification,
      };
      if (businessContextText.trim()) body.businessContextText = businessContextText;
      if (Object.keys(roles).length > 0) body.roles = roles;

      const result = await api.startRun(body);
      actions.notify("ok", "审计已启动", selectedProject.name);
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
        onClose={() => actions.closeNewAudit()}
        title="新建审计"
        footer={
          <div className="flex items-center justify-between gap-4">
            <p className="min-w-0 truncate font-mono text-[12px] tabular-nums text-muted">
              {selectedProject
                ? `${selectedProject.name} · ${parsedBudgetUsd > 0 ? formatUsd(parsedBudgetUsd) : "不限预算"} · ${parsedWallClockMinutes > 0 ? `${parsedWallClockMinutes} 分钟` : "不限时"} · 并发 ${maxConcurrentAgents}`
                : "未选择目标项目"}
            </p>
            <Button
              variant="primary"
              icon={<Play className="size-4" />}
              loading={submitting}
              disabled={!selectedProject}
              onClick={() => void submit()}
            >
              开始审计
            </Button>
          </div>
        }
      >
        <div className="divide-y divide-line">
          <section className="px-5 py-4">
            <Field label="目标项目">
              <div className="flex items-center gap-2">
                {projects.length > 0 ? (
                  <PopoverMenu
                    label="选择目标项目"
                    groups={projectGroups}
                    width={340}
                    searchPlaceholder="搜索项目…"
                  >
                    {({ ref, open: menuOpen, toggle }) => (
                      <button
                        ref={ref}
                        type="button"
                        onClick={toggle}
                        aria-expanded={menuOpen}
                        aria-haspopup="menu"
                        aria-label="选择目标项目"
                        className="flint-focus flex h-8 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-line-control bg-canvas px-2.5 text-[13px] text-ink transition-colors duration-150 hover:border-line-hover"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Folder className="size-3.5 shrink-0 text-faint" />
                          <span className="truncate">{selectedProject?.name ?? "选择项目"}</span>
                        </span>
                        <ChevronDown className="size-3.5 shrink-0 text-faint" />
                      </button>
                    )}
                  </PopoverMenu>
                ) : (
                  <p className="flex h-8 min-w-0 flex-1 items-center rounded-lg border border-dashed border-line-control px-3 text-[12.5px] text-faint">
                    还没有已导入项目
                  </p>
                )}
                <Button icon={<Plus className="size-3.5" />} onClick={() => setImportOpen(true)}>
                  导入项目
                </Button>
              </div>
            </Field>
            {selectedProject ? (
              <p className="mt-2 truncate font-mono text-[11.5px] text-faint">
                {projectSourceLabel(selectedProject)} · {projectSourceSummary(selectedProject)}
                {typeof selectedProject.fileCount === "number" &&
                !projectSourceSummary(selectedProject).includes("个文件")
                  ? ` · ${selectedProject.fileCount} 个文件`
                  : ""}
              </p>
            ) : null}
          </section>

          <section className="px-5 py-4">
            <Field label="验证模式">
              <SegmentedControl
                ariaLabel="验证模式"
                value={mode}
                onChange={applyMode}
                options={[
                  { id: "dynamic", label: MODES.dynamic.label },
                  { id: "static", label: MODES.static.label },
                ]}
                fullWidth
              />
            </Field>

            <div className="mt-4 grid grid-cols-3 gap-3">
              <Field label="预算上限 USD">
                <Input
                  aria-label="预算上限 USD"
                  type="number"
                  min={0}
                  step={1}
                  value={budgetText}
                  placeholder="不限"
                  onChange={(event) => setBudgetText(event.target.value)}
                  className="font-mono tabular-nums"
                />
              </Field>
              <Field label="时长上限 分钟">
                <Input
                  aria-label="时长上限 分钟"
                  type="number"
                  min={0}
                  step={10}
                  value={wallClockText}
                  placeholder="不限"
                  onChange={(event) => setWallClockText(event.target.value)}
                  className="font-mono tabular-nums"
                />
              </Field>
              <Field label="并发节点">
                <Input
                  aria-label="并发节点"
                  type="number"
                  min={1}
                  step={1}
                  value={maxConcurrentAgents}
                  onChange={(event) => setMaxConcurrentAgents(Math.max(1, Number(event.target.value) || 1))}
                  className="font-mono tabular-nums"
                />
              </Field>
            </div>

            <div className="mt-4">
              <Switch
                checked={enableDynamicVerification}
                onChange={(checked) => {
                  setEnableDynamicVerification(checked);
                  setMode(checked ? "dynamic" : "static");
                }}
                label="动态验证"
              />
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
              业务边界说明
            </button>
            {showContext ? (
              <Textarea
                aria-label="业务边界说明"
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
              指定角色模型覆盖
            </button>
            {showRoles ? (
              <div className="mt-3 space-y-3">
                {ROLE_ORDER.map((role) => {
                  const override = roleOverrides[role] ?? { provider: "", model: "" };
                  const provider = providers.find((item) => item.provider === override.provider);
                  return (
                    <div
                      key={role}
                      className="grid grid-cols-[96px_minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-2"
                    >
                      <p className="pb-2 text-[12.5px] text-ink">{ROLE_LABELS[role]}</p>
                      <PopoverMenu
                        label={`${ROLE_LABELS[role]} 服务商`}
                        width={280}
                        groups={[
                          {
                            id: "providers",
                            items: [
                              {
                                id: "inherit",
                                label: "沿用全局",
                                selected: !override.provider,
                                onSelect: () => setOverride(role, { provider: "" }),
                              },
                              ...providers.map((item) => ({
                                id: item.provider,
                                label: item.provider,
                                description: item.family,
                                mono: true,
                                dot: item.hasApiKey ? ("ok" as const) : ("warn" as const),
                                hint: item.hasApiKey ? undefined : "无凭据",
                                selected: override.provider === item.provider,
                                onSelect: () =>
                                  setOverride(role, {
                                    provider: item.provider,
                                    model: item.suggestedModels[0] ?? override.model,
                                  }),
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
                            aria-label={`${ROLE_LABELS[role]} 服务商`}
                            className="flint-focus flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-line-control bg-canvas px-2.5 text-[13px] text-ink transition-colors duration-150 hover:border-line-hover"
                          >
                            <span
                              className={cx("min-w-0 truncate", override.provider && "font-mono text-[12.5px]")}
                            >
                              {override.provider || "沿用全局"}
                            </span>
                            <ChevronDown className="size-3.5 shrink-0 text-faint" />
                          </button>
                        )}
                      </PopoverMenu>
                      <Input
                        aria-label={`${ROLE_LABELS[role]} 模型`}
                        list={`new-audit-models-${role}`}
                        value={override.model}
                        onChange={(event) => setOverride(role, { model: event.target.value })}
                        placeholder={config?.config.roles[role].model.model ?? "沿用全局"}
                        className="font-mono text-[12.5px]"
                      />
                      <datalist id={`new-audit-models-${role}`}>
                        {(provider?.suggestedModels ?? []).map((model) => (
                          <option key={model} value={model} />
                        ))}
                      </datalist>
                      <PopoverMenu
                        label={`${ROLE_LABELS[role]} 思考强度`}
                        align="end"
                        width={180}
                        groups={[
                          {
                            id: "thinking",
                            items: [
                              {
                                id: "inherit",
                                label: "沿用全局",
                                selected: !override.thinkingLevel,
                                onSelect: () => setOverride(role, { thinkingLevel: undefined }),
                              },
                              ...THINKING_LEVELS.map((level) => ({
                                id: level,
                                label: THINKING_LABELS[level],
                                selected: override.thinkingLevel === level,
                                onSelect: () => setOverride(role, { thinkingLevel: level }),
                              })),
                            ],
                          },
                        ]}
                      >
                        {({ ref, open, toggle }) => (
                          <button
                            ref={ref}
                            type="button"
                            onClick={toggle}
                            aria-expanded={open}
                            aria-haspopup="menu"
                            aria-label={`${ROLE_LABELS[role]} 思考强度`}
                            className="flint-focus inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-line-control bg-canvas px-2.5 text-[13px] text-ink transition-colors duration-150 hover:border-line-hover"
                          >
                            <span>
                              思考 · {override.thinkingLevel ? THINKING_LABELS[override.thinkingLevel] : "默认"}
                            </span>
                            <ChevronDown className="size-3.5 shrink-0 text-faint" />
                          </button>
                        )}
                      </PopoverMenu>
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
