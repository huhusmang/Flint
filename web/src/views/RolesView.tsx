import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronRight, Plus, RefreshCw, Save, Sparkles, Undo2 } from "lucide-react";
import { PageHeader } from "../components/ui/PageHeader";
import { PopoverMenu, PopoverPill, type PopoverGroup } from "../components/ui/PopoverMenu";
import {
  Button,
  EmptyState,
  ErrorNotice,
  Field,
  Input,
  Pill,
  Skeleton,
  SwitchControl,
  Textarea,
  cx,
} from "../components/ui/primitives";
import { api } from "../lib/api";
import { ROLE_LABELS, ROLE_ORDER, resolveWebRoleConfig } from "../lib/derive";
import { errorMessage, isAbortError } from "../lib/errors";
import { inferModelFamily } from "../lib/family";
import { useApp } from "../lib/store";
import { clampThinkingLevel, resolveThinkingSupport, THINKING_LABELS } from "../lib/thinking";
import { useConfig } from "../lib/useConfig";
import type { FlintSavedConfig, ProviderProfileWithStatus } from "../types/contract";
import type { ModelSpec, RoleConfig, RoleName } from "../types/domain";

const CONTROL_PILL = "h-8 w-full max-w-none justify-between rounded-lg border border-line-control bg-canvas px-2.5 hover:border-line-hover hover:bg-canvas";

function NumberField({
  id,
  label,
  value,
  min,
  max,
  step,
  zeroMeansUnlimited = false,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  zeroMeansUnlimited?: boolean;
  onChange: (next: number) => void;
}) {
  const formatVal = (v: number) => (zeroMeansUnlimited && v === 0 ? "" : String(v));
  const [text, setText] = useState(formatVal(value));
  useEffect(() => setText(formatVal(value)), [value, zeroMeansUnlimited]);

  return (
    <Field label={label} htmlFor={id}>
      <Input
        id={id}
        type="number"
        value={text}
        placeholder={zeroMeansUnlimited ? "不限" : undefined}
        min={min}
        max={max}
        step={step}
        onChange={(event) => {
          setText(event.target.value);
          if (zeroMeansUnlimited && event.target.value.trim() === "") {
            onChange(0);
            return;
          }
          const parsed = Number(event.target.value);
          if (event.target.value.trim() !== "" && Number.isFinite(parsed)) onChange(parsed);
        }}
      />
    </Field>
  );
}

function profileFamily(profile: ProviderProfileWithStatus): string {
  return inferModelFamily({
    provider: profile.provider,
    model: profile.models[0] ?? profile.provider,
    family: profile.family,
  });
}

function matchProfile(
  spec: ModelSpec,
  providers: ProviderProfileWithStatus[],
): ProviderProfileWithStatus | null {
  const needle = spec.provider.toLowerCase();
  return (
    providers.find((item) => item.id.toLowerCase() === needle) ??
    providers.find((item) => item.provider.toLowerCase() === needle) ??
    null
  );
}

function specFromProfile(profile: ProviderProfileWithStatus, model: string): ModelSpec {
  return {
    provider: profile.id,
    model,
    api: profile.api,
    baseUrl: profile.baseUrl,
    apiKeyEnv: profile.apiKeyEnv,
    family: inferModelFamily({
      provider: profile.id,
      model,
      family: profile.family,
    }),
  };
}

function RoleRow({
  role,
  config,
  providers,
  sameFamily,
  onChange,
}: {
  role: RoleName;
  config: RoleConfig;
  providers: ProviderProfileWithStatus[];
  sameFamily: boolean;
  onChange: (patch: Partial<RoleConfig>) => void;
}) {
  const [advanced, setAdvanced] = useState(false);
  const [customModel, setCustomModel] = useState("");
  const model = config.model;
  const profile = matchProfile(model, providers);
  const family = inferModelFamily(model);

  const patchModel = useCallback(
    (patch: Partial<ModelSpec>) => {
      const nextModel: ModelSpec = { ...model, ...patch };
      if (patch.model !== undefined || patch.provider !== undefined) {
        if (patch.model !== model.model || patch.provider !== model.provider) {
          delete nextModel.thinkingLevelMap;
          const matchedProfile = matchProfile(nextModel, providers);
          nextModel.family = inferModelFamily({
            provider: nextModel.provider,
            model: nextModel.model,
            family: patch.family ?? matchedProfile?.family,
          });
        }
        const nextSupport = resolveThinkingSupport(
          providers,
          patch.provider ?? profile?.id ?? nextModel.provider,
          nextModel.model,
        );
        nextModel.thinkingLevel = clampThinkingLevel(
          nextSupport.levels,
          nextModel.thinkingLevel ?? "off",
        );
      }
      onChange({ model: nextModel });
    },
    [model, providers, profile?.id, onChange],
  );

  const thinkingSupport = useMemo(
    () => resolveThinkingSupport(providers, profile?.id ?? model.provider, model.model),
    [providers, profile?.id, model.provider, model.model],
  );
  const effectiveThinking = clampThinkingLevel(
    thinkingSupport.levels,
    model.thinkingLevel ?? "off",
  );

  const providerGroups = useMemo<PopoverGroup[]>(() => {
    const enabled = providers.filter((item) => item.enabled);
    const others = providers.filter((item) => !item.enabled);
    const toItem = (item: ProviderProfileWithStatus) => ({
      id: item.id,
      label: item.name,
      description: `${item.id} · ${item.models.length} 个模型`,
      hint: item.hasApiKey ? undefined : "无密钥",
      dot: (item.hasApiKey ? "ok" : "faint") as "ok" | "faint",
      selected: profile?.id === item.id,
      onSelect: () => {
        const nextModelName = item.models.includes(model.model) ? model.model : (item.models[0] ?? model.model);
        const next = specFromProfile(item, nextModelName);
        const nextSupport = resolveThinkingSupport(providers, item.id, nextModelName);
        onChange({
          model: {
            ...model,
            ...next,
            thinkingLevelMap: undefined,
            thinkingLevel: clampThinkingLevel(nextSupport.levels, model.thinkingLevel ?? "off"),
          },
        });
      },
    });
    return [
      { id: "enabled", label: enabled.length > 0 ? "已启用" : undefined, items: enabled.map(toItem) },
      { id: "others", label: others.length > 0 ? "其他服务商" : undefined, items: others.map(toItem) },
    ].filter((group) => group.items.length > 0);
  }, [providers, profile?.id, model, onChange]);

  const modelGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "models",
        label: profile ? `${profile.name} 模型` : undefined,
        items: (profile?.models ?? []).map((item) => ({
          id: item,
          label: item,
          mono: true,
          selected: item === model.model,
          onSelect: () => patchModel({ model: item }),
        })),
      },
    ],
    [profile, model.model, patchModel],
  );

  const thinkingGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "thinking",
        items: thinkingSupport.levels.map((level) => ({
          id: level,
          label: THINKING_LABELS[level],
          selected: effectiveThinking === level,
          onSelect: () => patchModel({ thinkingLevel: level }),
        })),
      },
    ],
    [thinkingSupport.levels, effectiveThinking, patchModel],
  );

  return (
    <li className="px-6 py-5">
      <div className="grid grid-cols-1 items-end gap-x-3 gap-y-4 lg:grid-cols-[150px_minmax(0,1fr)_minmax(0,1fr)_124px_auto]">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-[13.5px] font-medium text-ink">{ROLE_LABELS[role]}</span>
          <span className="flex flex-wrap items-center gap-1.5">
            <Pill tone={role === "adversary" && sameFamily ? "warn" : "neutral"} mono title="模型家族">
              {family}
              {role === "adversary" && sameFamily ? " · 同源" : ""}
            </Pill>
            {profile && !profile.hasApiKey ? <Pill tone="warn">未配置密钥</Pill> : null}
          </span>
        </div>

        <Field label="模型服务商">
          <PopoverMenu
            label={`${ROLE_LABELS[role]} 模型服务商`}
            groups={providerGroups}
            width={300}
            searchPlaceholder="搜索服务商…"
            emptyLabel="没有匹配的服务商"
          >
            {({ ref, open, toggle }) => (
              <PopoverPill
                triggerRef={ref}
                open={open}
                onToggle={toggle}
                label={`${ROLE_LABELS[role]} 模型服务商`}
                className={CONTROL_PILL}
              >
                {profile?.name ?? model.provider}
              </PopoverPill>
            )}
          </PopoverMenu>
        </Field>

        <Field label="模型">
          <PopoverMenu
            label={`${ROLE_LABELS[role]} 模型`}
            groups={modelGroups}
            width={300}
            searchThreshold={6}
            searchPlaceholder="搜索模型…"
            emptyLabel="该服务商尚未添加模型"
            footer={(close) => (
              <form className="flex items-center gap-1.5 p-1" onSubmit={(event) => {
                event.preventDefault();
                const value = customModel.trim();
                if (!value) return;
                patchModel({ model: value });
                setCustomModel("");
                close();
              }}>
                <input
                  aria-label={`${ROLE_LABELS[role]} 自定义模型 ID`}
                  value={customModel}
                  onChange={(event) => setCustomModel(event.target.value)}
                  placeholder="输入自定义模型 ID"
                  className="h-7 min-w-0 flex-1 rounded-md bg-transparent px-2 font-mono text-[12px] text-ink outline-none placeholder:text-faint"
                />
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<Plus className="size-3" />}
                  disabled={!customModel.trim()}
                  type="submit"
                >
                  使用
                </Button>
              </form>
            )}
          >
            {({ ref, open, toggle }) => (
              <PopoverPill
                triggerRef={ref}
                open={open}
                onToggle={toggle}
                label={`${ROLE_LABELS[role]} 模型`}
                mono
                className={CONTROL_PILL}
              >
                {model.model || "选择模型"}
              </PopoverPill>
            )}
          </PopoverMenu>
        </Field>

        <Field label="思考强度">
          {thinkingSupport.unsupported ? (
            <button
              type="button"
              disabled
              aria-label={`${ROLE_LABELS[role]} 思考强度`}
              title="当前模型不支持推理思考强度调节"
              className="flex h-8 w-full cursor-not-allowed items-center justify-between rounded-lg border border-line bg-subtle px-2.5 text-[12.5px] text-faint"
            >
              <span>不支持</span>
            </button>
          ) : (
            <PopoverMenu label={`${ROLE_LABELS[role]} 思考强度`} groups={thinkingGroups} width={180}>
              {({ ref, open, toggle }) => (
                <PopoverPill
                  triggerRef={ref}
                  open={open}
                  onToggle={toggle}
                  label={`${ROLE_LABELS[role]} 思考强度`}
                  className={CONTROL_PILL}
                >
                  {THINKING_LABELS[effectiveThinking]}
                </PopoverPill>
              )}
            </PopoverMenu>
          )}
        </Field>

        <button
          type="button"
          aria-expanded={advanced}
          onClick={() => setAdvanced((current) => !current)}
          className="flint-focus inline-flex h-8 items-center gap-1.5 rounded-md px-1 text-[12.5px] text-muted transition-colors duration-150 hover:text-ink"
        >
          <ChevronRight className={cx("size-3.5 transition-transform duration-150", advanced && "rotate-90")} />
          自定义指令
        </button>
      </div>

      {advanced ? (
        <div className="mt-4 max-w-[760px]">
          <Textarea
            aria-label={`${ROLE_LABELS[role]} 自定义指令`}
            rows={3}
            value={config.customPrompt ?? ""}
            placeholder="例如：优先审计鉴权与越权路径，忽略纯前端样式代码。"
            onChange={(event) => onChange({ customPrompt: event.target.value })}
          />
        </div>
      ) : null}
    </li>
  );
}

export function RolesView() {
  const { actions } = useApp();
  const { config, loading, error, reload, setConfig } = useConfig();
  const [draft, setDraft] = useState<FlintSavedConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [providers, setProviders] = useState<ProviderProfileWithStatus[]>([]);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (config) setDraft(config.config);
  }, [config]);

  useEffect(() => {
    const controller = new AbortController();
    setProvidersError(null);
    api
      .getProviders(controller.signal)
      .then((response) => setProviders(response.providers))
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setProvidersError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [token]);

  const dirty = useMemo(
    () => Boolean(draft && config && JSON.stringify(draft) !== JSON.stringify(config.config)),
    [draft, config],
  );

  const families = useMemo(() => {
    if (!draft) return null;
    return {
      investigator: inferModelFamily(draft.roles.investigator.model),
      adversary: inferModelFamily(draft.roles.adversary.model),
    };
  }, [draft]);

  const sameFamily = families ? families.investigator === families.adversary : false;

  const heterogeneousCandidate = useMemo(() => {
    if (!sameFamily || !families) return null;
    return (
      providers.find((item) => item.enabled && item.hasApiKey && profileFamily(item) !== families.investigator) ??
      null
    );
  }, [providers, sameFamily, families]);

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      const next = await api.saveConfig(draft);
      setConfig(next);
      actions.notify("ok", "配置已保存");
    } catch (cause) {
      actions.notify("danger", "保存失败", errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const updateRole = (role: RoleName, patch: Partial<RoleConfig>) => {
    setDraft((current) => {
      if (!current) return current;
      const baseRole = resolveWebRoleConfig(current.roles, role) ?? {
        role,
        model: { ...current.roles.verifier.model },
      };
      return {
        ...current,
        roles: { ...current.roles, [role]: { ...baseRole, ...patch, role } },
      };
    });
  };

  const makeHeterogeneous = () => {
    if (!heterogeneousCandidate) return;
    const profile = heterogeneousCandidate;
    updateRole("adversary", {
      model: {
        ...draft?.roles.adversary.model,
        ...specFromProfile(profile, profile.models[0] ?? ""),
      },
    });
    actions.notify("ok", "独立复核已切换为异构模型", `${profile.name} · ${profile.models[0] ?? ""}`);
  };

  const sandboxGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "sandbox",
        items: [
          {
            id: "auto",
            label: "自动选择",
            selected: draft?.staticSandboxMode === "auto" || !draft?.staticSandboxMode,
            onSelect: () => setDraft((current) => (current ? { ...current, staticSandboxMode: "auto" } : current)),
          },
          {
            id: "bwrap",
            label: "bwrap",
            mono: true,
            selected: draft?.staticSandboxMode === "bwrap",
            onSelect: () => setDraft((current) => (current ? { ...current, staticSandboxMode: "bwrap" } : current)),
          },
          {
            id: "docker",
            label: "docker",
            mono: true,
            selected: draft?.staticSandboxMode === "docker",
            onSelect: () => setDraft((current) => (current ? { ...current, staticSandboxMode: "docker" } : current)),
          },
        ],
      },
    ],
    [draft?.staticSandboxMode],
  );

  if (loading && !config) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader title="Agent 角色" />
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-6 py-5">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader title="Agent 角色" />
        <div className="min-h-0 flex-1 overflow-y-auto p-6">
          <ErrorNotice message={error} onRetry={reload} />
        </div>
      </div>
    );
  }

  if (!config || !draft) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader title="Agent 角色" />
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <EmptyState title="无法读取配置" action={<Button onClick={reload}>刷新</Button>} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title="Agent 角色"
        controls={
          <div className="flex items-center gap-2">
            {sameFamily ? (
              <Pill tone="warn" title={`独立复核与代码分析同属 ${families?.adversary} 家族`}>
                同源模型提醒
              </Pill>
            ) : (
              <Pill tone="ok">异构复核已就绪</Pill>
            )}
            {heterogeneousCandidate ? (
              <Button
                size="sm"
                variant="secondary"
                icon={<Sparkles className="size-3.5" />}
                onClick={makeHeterogeneous}
              >
                一键设为异构
              </Button>
            ) : null}
          </div>
        }
        actions={
          <>
            <Button
              size="sm"
              variant="ghost"
              icon={<RefreshCw className="size-3.5" />}
              disabled={dirty || saving}
              title={dirty ? "请先保存或放弃修改" : undefined}
              onClick={() => {
                reload();
                setToken((current) => current + 1);
              }}
            >
              刷新
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<Undo2 className="size-3.5" />}
              disabled={!dirty || saving}
              onClick={() => setDraft(config.config)}
            >
              放弃
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon={<Save className="size-3.5" />}
              loading={saving}
              disabled={!dirty}
              onClick={() => void save()}
            >
              保存配置
            </Button>
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        {providersError ? (
          <ErrorNotice
            message={providersError}
            onRetry={() => setToken((current) => current + 1)}
            className="mx-6 mt-5"
          />
        ) : null}

        <ul className="divide-y divide-line">
          {ROLE_ORDER.map((role) => {
            const roleConfig = resolveWebRoleConfig(draft.roles, role);
            if (!roleConfig) return null;
            return (
              <RoleRow
                key={role}
                role={role}
                config={roleConfig}
                providers={providers}
                sameFamily={sameFamily}
                onChange={(patch) => updateRole(role, patch)}
              />
            );
          })}
        </ul>

        <section className="border-t border-line">
          <h2 className="px-6 py-3 text-[13px] font-semibold text-ink">全局默认参数</h2>
          <div className="grid gap-x-4 gap-y-4 px-6 pb-6 sm:grid-cols-2 lg:grid-cols-3">
            <NumberField
              id="default-budget"
              label="预算上限 USD（留空不限）"
              value={draft.budgetUsd}
              min={0}
              step={1}
              zeroMeansUnlimited
              onChange={(next) => setDraft((current) => (current ? { ...current, budgetUsd: next } : current))}
            />
            <NumberField
              id="default-wallclock"
              label="时长上限 分钟（留空不限）"
              value={draft.wallClockMinutes}
              min={0}
              step={10}
              zeroMeansUnlimited
              onChange={(next) =>
                setDraft((current) => (current ? { ...current, wallClockMinutes: next } : current))
              }
            />
            <NumberField
              id="default-concurrency"
              label="最大并发节点数"
              value={draft.maxConcurrentAgents}
              min={1}
              step={1}
              onChange={(next) =>
                setDraft((current) => (current ? { ...current, maxConcurrentAgents: next } : current))
              }
            />
            <NumberField
              id="default-child-share"
              label="单节点预算软提醒占比"
              value={draft.childBudgetShare}
              min={0}
              max={1}
              step={0.05}
              zeroMeansUnlimited
              onChange={(next) =>
                setDraft((current) => (current ? { ...current, childBudgetShare: next } : current))
              }
            />

            <Field label="静态沙箱后端">
              <PopoverMenu label="静态沙箱后端" groups={sandboxGroups} width={220}>
                {({ ref, open, toggle }) => (
                  <PopoverPill
                    triggerRef={ref}
                    open={open}
                    onToggle={toggle}
                    label="静态沙箱后端"
                    className={CONTROL_PILL}
                  >
                    {draft.staticSandboxMode === "bwrap"
                      ? "bwrap"
                      : draft.staticSandboxMode === "docker"
                        ? "docker"
                        : "自动选择"}
                  </PopoverPill>
                )}
              </PopoverMenu>
            </Field>

            <div className="flex flex-col gap-1.5">
              <span className="text-[12.5px] font-medium text-muted">动态验证</span>
              <div className="flex h-8 items-center gap-2">
                <SwitchControl
                  checked={draft.enableDynamicVerification}
                  onChange={() =>
                    setDraft((current) =>
                      current ? { ...current, enableDynamicVerification: !current.enableDynamicVerification } : current,
                    )
                  }
                  label="默认开启动态验证"
                />
                <span className="text-[12.5px] text-muted">
                  {draft.enableDynamicVerification ? "已开启" : "已关闭"}
                </span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
