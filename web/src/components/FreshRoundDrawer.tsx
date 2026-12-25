import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import { api } from "../lib/api";
import { errorMessage, isAbortError } from "../lib/errors";
import { useApp } from "../lib/store";
import { useConfig } from "../lib/useConfig";
import type { ModelSpec, RoleConfig, RoleName, ThinkingLevel } from "../types/domain";
import type { ProviderProfileWithStatus, StartRunRequest } from "../types/contract";
import { Drawer } from "./ui/Drawer";
import { PopoverMenu, type PopoverGroup } from "./ui/PopoverMenu";
import { Button, ErrorNotice, Field, Spinner, cx } from "./ui/primitives";

const ROLES: Array<{ role: RoleName; label: string }> = [
  { role: "adversary", label: "独立复核模型" },
  { role: "investigator", label: "代码分析模型" },
];

const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
};

interface RoleSelection {
  modelKey: string;
  thinkingLevel?: ThinkingLevel;
}

const CONTROL_CLASS =
  "flint-focus flex h-8 items-center justify-between gap-2 rounded-lg border border-line-control bg-canvas px-2.5 text-[13px] text-ink transition-colors duration-150 hover:border-line-hover";

export function FreshRoundDrawer({
  runId,
  projectLabel,
  open,
  onClose,
}: {
  runId: string;
  projectLabel: string;
  open: boolean;
  onClose: () => void;
}) {
  const { actions } = useApp();
  const { config, loading, error } = useConfig(open);
  const [profiles, setProfiles] = useState<ProviderProfileWithStatus[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(false);
  const [profilesError, setProfilesError] = useState<string | null>(null);
  const [selections, setSelections] = useState<Partial<Record<RoleName, RoleSelection>>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setProfilesLoading(true);
    setProfilesError(null);
    api
      .getProviders(controller.signal)
      .then((response) => {
        setProfiles(response.providers.filter((provider) => provider.enabled));
        setProfilesLoading(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setProfilesError(errorMessage(cause));
        setProfilesLoading(false);
      });
    return () => controller.abort();
  }, [open]);

  const setSelection = (role: RoleName, patch: Partial<RoleSelection>) => {
    setSelections((current) => ({
      ...current,
      [role]: { modelKey: "", ...current[role], ...patch },
    }));
  };

  const modelGroupsFor = (role: RoleName): PopoverGroup[] => {
    const selection = selections[role];
    const current = config?.config.roles[role].model;
    return [
      {
        id: "inherit",
        items: [
          {
            id: "inherit",
            label: "沿用当前配置",
            description: current ? `${current.provider} · ${current.model}` : undefined,
            selected: !selection?.modelKey,
            onSelect: () => setSelection(role, { modelKey: "" }),
          },
        ],
      },
      ...profiles.map((profile) => ({
        id: profile.id,
        label: profile.family ? `${profile.name} · ${profile.family}` : profile.name,
        items: profile.models.map((model) => ({
          id: `${profile.id}::${model}`,
          label: model,
          mono: true,
          dot: profile.hasApiKey ? ("ok" as const) : ("warn" as const),
          hint: profile.hasApiKey ? undefined : "未配置密钥",
          selected: selection?.modelKey === `${profile.id}::${model}`,
          onSelect: () => setSelection(role, { modelKey: `${profile.id}::${model}` }),
        })),
      })),
    ];
  };

  const thinkingGroupsFor = (role: RoleName): PopoverGroup[] => {
    const selection = selections[role];
    return [
      {
        id: "thinking",
        items: [
          {
            id: "inherit",
            label: "沿用当前配置",
            selected: !selection?.thinkingLevel,
            onSelect: () => setSelection(role, { thinkingLevel: undefined }),
          },
          ...THINKING_LEVELS.map((level) => ({
            id: level,
            label: THINKING_LABELS[level],
            selected: selection?.thinkingLevel === level,
            onSelect: () => setSelection(role, { thinkingLevel: level }),
          })),
        ],
      },
    ];
  };

  const selectedModelLabel = (role: RoleName): string => {
    const key = selections[role]?.modelKey;
    return key ? (key.split("::")[1] ?? "沿用当前配置") : "沿用当前配置";
  };

  const submit = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const roles: Partial<Record<RoleName, Partial<RoleConfig>>> = {};
      for (const { role } of ROLES) {
        const selection = selections[role];
        if (!selection || (!selection.modelKey && !selection.thinkingLevel)) continue;
        const base = config?.config.roles[role].model;
        const [profileId, modelName] = selection.modelKey ? selection.modelKey.split("::") : [undefined, undefined];
        const profile = profileId ? profiles.find((item) => item.id === profileId) : undefined;
        const model: ModelSpec = {
          provider: profile?.id ?? base?.provider ?? "",
          model: modelName ?? base?.model ?? "",
          ...(selection.thinkingLevel ? { thinkingLevel: selection.thinkingLevel } : {}),
        };
        roles[role] = { model };
      }
      const overrides: Partial<StartRunRequest> = { freshRound: true };
      if (Object.keys(roles).length > 0) overrides.roles = roles;

      const result = await api.startFreshRound(runId, overrides);
      actions.notify("ok", "已发起重新扫描");
      await actions.refreshRuns();
      actions.openRun(result.runId, "live");
      actions.refreshDetail();
      onClose();
    } catch (cause) {
      setSubmitError(errorMessage(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const busy = loading || profilesLoading;

  return (
    <Drawer
      open={open}
      busy={submitting}
      onClose={onClose}
      title="重新扫描"
      widthClass="max-w-md"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button variant="primary" loading={submitting} disabled={busy} onClick={submit}>
            开始扫描
          </Button>
        </div>
      }
    >
      <div className="space-y-4 p-5">
        <div className="bg-subtle px-3 py-2.5">
          <p className="truncate font-mono text-[12px] text-ink">
            {projectLabel}
          </p>
        </div>

        {error ? <ErrorNotice message={error} /> : null}
        {profilesError ? <ErrorNotice message={profilesError} /> : null}
        {submitError ? <ErrorNotice message={submitError} /> : null}

        {busy ? (
          <div className="flex items-center gap-2 text-[12.5px] text-muted">
            <Spinner className="size-3.5" />
            读取模型目录
          </div>
        ) : (
          ROLES.map(({ role, label }) => {
            const selection = selections[role];
            const thinkingLabel = selection?.thinkingLevel ? THINKING_LABELS[selection.thinkingLevel] : "默认";
            return (
              <Field key={role} label={label}>
                <div className="flex items-center gap-2">
                  <PopoverMenu label={label} groups={modelGroupsFor(role)} align="start" width={340}>
                    {({ ref, open: menuOpen, toggle }) => (
                      <button
                        ref={ref}
                        type="button"
                        onClick={toggle}
                        aria-expanded={menuOpen}
                        aria-haspopup="menu"
                        aria-label={label}
                        className={cx(CONTROL_CLASS, "min-w-0 flex-1")}
                      >
                        <span
                          className={cx("min-w-0 truncate", selection?.modelKey && "font-mono text-[12.5px]")}
                        >
                          {selectedModelLabel(role)}
                        </span>
                        <ChevronDown className="size-3.5 shrink-0 text-faint" />
                      </button>
                    )}
                  </PopoverMenu>

                  <PopoverMenu
                    label={`${label} 思考强度`}
                    groups={thinkingGroupsFor(role)}
                    align="end"
                    width={180}
                  >
                    {({ ref, open: menuOpen, toggle }) => (
                      <button
                        ref={ref}
                        type="button"
                        onClick={toggle}
                        aria-expanded={menuOpen}
                        aria-haspopup="menu"
                        aria-label={`${label} 思考强度`}
                        className={cx(CONTROL_CLASS, "shrink-0")}
                      >
                        <span>思考 · {thinkingLabel}</span>
                        <ChevronDown className="size-3.5 shrink-0 text-faint" />
                      </button>
                    )}
                  </PopoverMenu>
                </div>
              </Field>
            );
          })
        )}
      </div>
    </Drawer>
  );
}
