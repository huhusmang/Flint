import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import { api } from "../lib/api";
import { resolveWebRoleConfig } from "../lib/derive";
import { errorMessage, isAbortError } from "../lib/errors";
import { useI18n } from "../lib/i18n";
import { useApp } from "../lib/store";
import { clampThinkingLevel, resolveThinkingSupport, THINKING_LABELS } from "../lib/thinking";
import { useConfig } from "../lib/useConfig";
import type { ModelSpec, RoleConfig, RoleName, ThinkingLevel } from "../types/domain";
import type { ProviderProfileWithStatus, StartRunRequest } from "../types/contract";
import { Drawer } from "./ui/Drawer";
import { PopoverMenu, type PopoverGroup } from "./ui/PopoverMenu";
import { Button, ErrorNotice, Field, Spinner, cx } from "./ui/primitives";

const FRESH_ROLES: readonly RoleName[] = ["adversary", "investigator"];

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
  const { t } = useI18n();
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
    const current = resolveWebRoleConfig(config?.config.roles, role)?.model;
    return [
      {
        id: "inherit",
        items: [
          {
            id: "inherit",
            label: t("drawer.freshRound.inheritCurrent"),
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
          hint: profile.hasApiKey ? undefined : t("drawer.common.noApiKey"),
          selected: selection?.modelKey === `${profile.id}::${model}`,
          onSelect: () => {
            const nextSupport = resolveThinkingSupport(profiles, profile.id, model);
            setSelection(role, {
              modelKey: `${profile.id}::${model}`,
              ...(selection?.thinkingLevel
                ? {
                    thinkingLevel: nextSupport.unsupported
                      ? undefined
                      : clampThinkingLevel(nextSupport.levels, selection.thinkingLevel),
                  }
                : {}),
            });
          },
        })),
      })),
    ];
  };

  const thinkingSupportFor = (role: RoleName) => {
    const selection = selections[role];
    const base = resolveWebRoleConfig(config?.config.roles, role)?.model;
    const [profileId, modelName] = selection?.modelKey
      ? selection.modelKey.split("::")
      : [undefined, undefined];
    return resolveThinkingSupport(
      profiles,
      profileId ?? base?.provider,
      modelName ?? base?.model,
    );
  };

  const thinkingGroupsFor = (role: RoleName): PopoverGroup[] => {
    const selection = selections[role];
    const support = thinkingSupportFor(role);
    const clamped = selection?.thinkingLevel
      ? clampThinkingLevel(support.levels, selection.thinkingLevel)
      : undefined;
    return [
      {
        id: "thinking",
        items: [
          {
            id: "inherit",
            label: t("drawer.freshRound.inheritCurrent"),
            selected: !selection?.thinkingLevel,
            onSelect: () => setSelection(role, { thinkingLevel: undefined }),
          },
          ...support.levels.map((level) => ({
            id: level,
            label: THINKING_LABELS[level],
            selected: clamped === level,
            onSelect: () => setSelection(role, { thinkingLevel: level }),
          })),
        ],
      },
    ];
  };

  const selectedModelLabel = (role: RoleName): string => {
    const key = selections[role]?.modelKey;
    return key ? (key.split("::")[1] ?? t("drawer.freshRound.inheritCurrent")) : t("drawer.freshRound.inheritCurrent");
  };

  const roleLabel = (role: RoleName): string =>
    role === "adversary"
      ? t("drawer.freshRound.role.adversary")
      : t("drawer.freshRound.role.investigator");

  const submit = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const roles: Partial<Record<RoleName, Partial<RoleConfig>>> = {};
      for (const role of FRESH_ROLES) {
        const selection = selections[role];
        if (!selection || (!selection.modelKey && !selection.thinkingLevel)) continue;
        const base = resolveWebRoleConfig(config?.config.roles, role)?.model;
        const [profileId, modelName] = selection.modelKey ? selection.modelKey.split("::") : [undefined, undefined];
        const profile = profileId ? profiles.find((item) => item.id === profileId) : undefined;
        const support = thinkingSupportFor(role);
        const resolvedThinking = selection.thinkingLevel
          ? support.unsupported
            ? "off"
            : clampThinkingLevel(support.levels, selection.thinkingLevel)
          : undefined;
        const model: ModelSpec = {
          provider: profile?.id ?? base?.provider ?? "",
          model: modelName ?? base?.model ?? "",
          ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
        };
        roles[role] = { model };
      }
      const overrides: Partial<StartRunRequest> = { freshRound: true };
      if (Object.keys(roles).length > 0) overrides.roles = roles;

      const result = await api.startFreshRound(runId, overrides);
      actions.notify("ok", t("drawer.freshRound.startedToast"));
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
      title={t("drawer.freshRound.title")}
      widthClass="max-w-md"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            {t("action.cancel")}
          </Button>
          <Button variant="primary" loading={submitting} disabled={busy} onClick={submit}>
            {t("drawer.freshRound.start")}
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
            {t("drawer.freshRound.loadingModels")}
          </div>
        ) : (
          FRESH_ROLES.map((role) => {
            const label = roleLabel(role);
            const selection = selections[role];
            const support = thinkingSupportFor(role);
            const clampedLevel = selection?.thinkingLevel
              ? clampThinkingLevel(support.levels, selection.thinkingLevel)
              : undefined;
            const thinkingLabel = clampedLevel ? THINKING_LABELS[clampedLevel] : t("drawer.common.default");
            const thinkingAria = t("drawer.common.thinkingAria", { target: label });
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

                  {support.unsupported ? (
                    <button
                      type="button"
                      disabled
                      aria-label={thinkingAria}
                      title={t("drawer.common.thinkingUnsupportedTitle")}
                      className="flex h-8 shrink-0 cursor-not-allowed items-center rounded-lg border border-line bg-subtle px-2.5 text-[12.5px] text-faint"
                    >
                      <span>{t("drawer.common.thinkingUnsupportedChip")}</span>
                    </button>
                  ) : (
                    <PopoverMenu
                      label={thinkingAria}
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
                          aria-label={thinkingAria}
                          className={cx(CONTROL_CLASS, "shrink-0")}
                        >
                          <span>{t("drawer.common.thinkingChip", { level: thinkingLabel })}</span>
                          <ChevronDown className="size-3.5 shrink-0 text-faint" />
                        </button>
                      )}
                    </PopoverMenu>
                  )}
                </div>
              </Field>
            );
          })
        )}
      </div>
    </Drawer>
  );
}
