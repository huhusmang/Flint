import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  RefreshCw,
  Stethoscope,
  XCircle,
} from "lucide-react";
import { PageHeader } from "../components/ui/PageHeader";
import {
  Button,
  CopyButton,
  EmptyState,
  ErrorNotice,
  Pill,
  Skeleton,
  cx,
  type Tone,
} from "../components/ui/primitives";
import { api } from "../lib/api";
import { ROLE_LABELS } from "../lib/derive";
import { errorMessage, isAbortError } from "../lib/errors";
import { formatDateTime } from "../lib/format";
import { useI18n, type MessageKey } from "../lib/i18n";
import { compactHostPaths } from "../lib/paths";
import { useApp } from "../lib/store";
import type { DoctorCheck, DoctorReport } from "../types/domain";

const CHECK_TONE: Record<DoctorCheck["status"], Tone> = {
  ok: "ok",
  warn: "warn",
  error: "danger",
};

const CHECK_LABEL_KEYS: Record<DoctorCheck["status"], MessageKey> = {
  ok: "doctor.status.ok",
  warn: "doctor.status.warn",
  error: "doctor.status.error",
};

/** Maps backend check identifiers to localized labels for the active workbench locale. */
const CHECK_TITLE_KEYS: Record<string, MessageKey> = {
  "Static Sandbox (bwrap)": "doctor.check.bwrap",
  "Dynamic Verification Sandbox (Docker)": "doctor.check.docker",
  "Search & VCS Utilities (rg / fd / git)": "doctor.check.utils",
  "Heterogeneous Adversary Routing": "doctor.check.heterogeneous",
  "Model API Credentials": "doctor.check.credentials",
};

const CHECK_JUMPS: Record<string, { labelKey: MessageKey; view: "providers" | "roles" }> = {
  "Model API Credentials": { labelKey: "doctor.jump.providers", view: "providers" },
  "Heterogeneous Adversary Routing": { labelKey: "doctor.jump.roles", view: "roles" },
};

interface LocalizedCheck {
  title: string;
  detail: string;
  remediation?: string;
}

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

/**
 * Re-derives localized check copy from structured report fields so both English
 * and Chinese UIs stay crisp and never leak raw host paths.
 */
function localizeCheck(check: DoctorCheck, report: DoctorReport, t: TranslateFn): LocalizedCheck {
  const titleKey = CHECK_TITLE_KEYS[check.name];
  const title = titleKey ? t(titleKey) : check.name;

  switch (check.name) {
    case "Static Sandbox (bwrap)": {
      if (report.bwrapAvailable) {
        return { title, detail: t("doctor.bwrap.ok") };
      }
      return {
        title,
        detail: report.dockerAvailable ? t("doctor.bwrap.fallbackDocker") : t("doctor.bwrap.none"),
        remediation: t("doctor.bwrap.remediation"),
      };
    }

    case "Dynamic Verification Sandbox (Docker)": {
      if (report.dockerAvailable) {
        return { title, detail: t("doctor.docker.ok") };
      }
      return {
        title,
        detail: t("doctor.docker.unavailable"),
        remediation: t("doctor.docker.remediation"),
      };
    }

    case "Search & VCS Utilities (rg / fd / git)": {
      const missing: string[] = [];
      if (!report.rgAvailable) missing.push(t("doctor.utils.ripgrep"));
      if (!report.fdAvailable) missing.push("fd");
      if (!report.gitAvailable) missing.push("git");
      const avail = t("doctor.chip.available");
      const miss = t("doctor.chip.missing");
      return {
        title,
        detail: [
          `rg ${report.rgAvailable ? avail : miss}`,
          `fd ${report.fdAvailable ? avail : miss}`,
          `git ${report.gitAvailable ? avail : miss}`,
        ].join(" · "),
        remediation:
          missing.length > 0
            ? t("doctor.utils.remediation", { tools: missing.join(t("doctor.listSep")) })
            : undefined,
      };
    }

    case "Heterogeneous Adversary Routing": {
      const investigator = report.configuredProviders.find((entry) => entry.role === "investigator");
      const adversary = report.configuredProviders.find((entry) => entry.role === "adversary");
      const investigatorFamily = investigator?.family || t("doctor.family.unknown");
      const adversaryFamily = adversary?.family || t("doctor.family.unknown");
      if (report.heterogeneousReady) {
        return {
          title,
          detail: t("doctor.heterogeneous.ok", {
            investigator: ROLE_LABELS.investigator,
            investigatorFamily,
            adversary: ROLE_LABELS.adversary,
            adversaryFamily,
          }),
        };
      }
      return {
        title,
        detail: t("doctor.heterogeneous.sameFamily", {
          investigator: ROLE_LABELS.investigator,
          adversary: ROLE_LABELS.adversary,
          family: investigatorFamily,
        }),
        remediation: t("doctor.heterogeneous.remediation", { adversary: ROLE_LABELS.adversary }),
      };
    }

    case "Model API Credentials": {
      const missing = report.configuredProviders.filter((entry) => !entry.hasApiKey);
      return {
        title,
        detail:
          report.configuredProviders.length === 0
            ? t("doctor.credentials.empty")
            : report.configuredProviders
                .map((entry) =>
                  t("doctor.credentials.row", {
                    role: ROLE_LABELS[entry.role],
                    provider: entry.provider,
                    model: entry.model,
                    status: entry.hasApiKey
                      ? t("doctor.credentials.configured")
                      : t("doctor.credentials.missing"),
                  }),
                )
                .join("\n"),
        remediation:
          missing.length > 0
            ? t("doctor.credentials.remediation", {
                roles: missing.map((entry) => ROLE_LABELS[entry.role]).join(t("doctor.listSep")),
              })
            : undefined,
      };
    }

    default:
      return {
        title: compactHostPaths(title),
        detail: compactHostPaths(check.detail),
        remediation: check.remediation && compactHostPaths(check.remediation),
      };
  }
}

function AvailabilityChip({
  label,
  available,
  mono = true,
  availableLabel,
  unavailableLabel,
}: {
  label: string;
  available: boolean;
  mono?: boolean;
  availableLabel?: string;
  unavailableLabel?: string;
}) {
  const { t } = useI18n();
  return (
    <Pill tone={available ? "ok" : "warn"} mono={mono}>
      {label} {available ? (availableLabel ?? t("doctor.chip.available")) : (unavailableLabel ?? t("doctor.chip.missing"))}
    </Pill>
  );
}

export function DoctorView() {
  const { actions } = useApp();
  const { t } = useI18n();
  const [report, setReport] = useState<DoctorReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  const recheck = useCallback(() => setToken((current) => current + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api
      .getDoctor(controller.signal)
      .then((next) => {
        setReport(next);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause));
        setLoading(false);
      });
    return () => controller.abort();
  }, [token]);

  const failures = report?.checks.filter((check) => check.status === "error") ?? [];
  const warnings = report?.checks.filter((check) => check.status === "warn") ?? [];

  const health = failures.length > 0 ? "error" : warnings.length > 0 ? "warn" : "ok";
  const HealthIcon =
    health === "error" ? XCircle : health === "warn" ? AlertTriangle : CheckCircle2;
  const failText =
    failures.length === 1 ? t("doctor.headline.failOne") : t("doctor.headline.failMany", { count: failures.length });
  const warnText =
    warnings.length === 1 ? t("doctor.headline.warnOne") : t("doctor.headline.warnMany", { count: warnings.length });
  const headline =
    failures.length > 0
      ? `${failText} · ${warnText}`
      : warnings.length > 0
        ? warnText
        : t("doctor.headline.allPassed");

  const sandboxLabel =
    report?.staticSandboxBackend === "bwrap"
      ? "bwrap"
      : report?.staticSandboxBackend === "docker"
        ? "Docker"
        : t("doctor.sandbox.none");

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title={t("nav.doctor")}
        actions={
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw className="size-3.5" />}
            loading={loading}
            onClick={recheck}
          >
            {t("doctor.recheck")}
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        {error ? (
          <div className="px-6 py-5">
            <ErrorNotice message={error} />
          </div>
        ) : null}

        {loading && !report ? (
          <div className="space-y-3 px-6 py-5">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : !report ? (
          error ? null : <EmptyState icon={<Stethoscope className="size-6" />} title={t("doctor.emptyReport")} />
        ) : (
          <>
            <div className="flex flex-wrap items-start gap-3 border-b border-line px-6 py-4">
              <span
                aria-hidden="true"
                className={cx(
                  "flex size-6 shrink-0 items-center justify-center rounded-md",
                  health === "error"
                    ? "bg-danger-tint text-danger"
                    : health === "warn"
                      ? "bg-warn-tint text-warn"
                      : "bg-ok-tint text-ok",
                )}
              >
                <HealthIcon className="size-4" />
              </span>

              <div className="min-w-0 flex-1">
                <p className="text-[15px] leading-snug font-semibold tracking-[-0.01em] text-ink">
                  {headline}
                </p>

                <dl className="mt-1.5 flex flex-wrap items-center gap-x-5 gap-y-1 text-[12px] text-faint">
                  <div className="flex items-baseline gap-1.5">
                    <dt>{t("doctor.meta.checkedAt")}</dt>
                    <dd className="font-mono tabular-nums text-muted">{formatDateTime(report.timestamp)}</dd>
                  </div>
                  <div className="flex items-baseline gap-1.5">
                    <dt>Node</dt>
                    <dd className="font-mono text-muted">{report.nodeVersion}</dd>
                  </div>
                  <div className="flex items-baseline gap-1.5">
                    <dt>{t("roles.defaults.staticSandbox")}</dt>
                    <dd className="font-mono text-muted">{sandboxLabel}</dd>
                  </div>
                </dl>

                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <AvailabilityChip label="bwrap" available={report.bwrapAvailable} />
                  <AvailabilityChip label="docker" available={report.dockerAvailable} />
                  <AvailabilityChip label="rg" available={report.rgAvailable} />
                  <AvailabilityChip label="fd" available={report.fdAvailable} />
                  <AvailabilityChip label="git" available={report.gitAvailable} />
                  <AvailabilityChip
                    label={t("doctor.chip.heterogeneous")}
                    available={report.heterogeneousReady}
                    mono={false}
                    availableLabel={t("doctor.chip.ready")}
                    unavailableLabel={t("doctor.chip.notReady")}
                  />
                </div>
              </div>
            </div>

            <section>
              <h2 className="px-6 py-3 text-[13px] font-semibold text-ink">
                {t("doctor.section.checks")}
                <span className="ml-2 font-mono text-[12px] font-normal tabular-nums text-faint">
                  {report.checks.length}
                </span>
              </h2>
              {report.checks.length === 0 ? (
                <EmptyState title={t("doctor.emptyChecks")} />
              ) : (
                <ul className="divide-y divide-line border-t border-line">
                  {report.checks.map((check) => {
                    const Icon =
                      check.status === "ok"
                        ? CheckCircle2
                        : check.status === "warn"
                          ? AlertTriangle
                          : XCircle;
                    const jump = check.status === "ok" ? undefined : CHECK_JUMPS[check.name];
                    const localized = localizeCheck(check, report, t);
                    return (
                      <li key={check.name} className="px-6 py-3.5">
                        <div className="flex items-start gap-2.5">
                          <Icon
                            className={cx(
                              "mt-0.5 size-4 shrink-0",
                              check.status === "ok"
                                ? "text-ok"
                                : check.status === "warn"
                                  ? "text-warn"
                                  : "text-danger",
                            )}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[13.5px] font-medium text-ink">{localized.title}</span>
                              <Pill tone={CHECK_TONE[check.status]}>{t(CHECK_LABEL_KEYS[check.status])}</Pill>
                              {jump ? (
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  trailing={<ArrowRight className="size-3" />}
                                  onClick={() => actions.navigate(jump.view)}
                                >
                                  {t(jump.labelKey)}
                                </Button>
                              ) : null}
                            </div>
                            <p className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-muted">
                              {localized.detail}
                            </p>
                            {localized.remediation ? (
                              <div className="mt-2 flex items-start gap-2 rounded-lg bg-subtle px-2.5 py-2">
                                <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-ink">
                                  {localized.remediation}
                                </p>
                                <CopyButton value={localized.remediation} label={t("action.copy")} />
                              </div>
                            ) : null}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="border-t border-line">
              <h2 className="px-6 py-3 text-[13px] font-semibold text-ink">
                {t("doctor.section.credentials")}
                <span className="ml-2 font-mono text-[12px] font-normal tabular-nums text-faint">
                  {report.configuredProviders.length}
                </span>
              </h2>
              {report.configuredProviders.length === 0 ? (
                <EmptyState
                  title={t("doctor.emptyCredentials")}
                  action={<Button onClick={() => actions.navigate("roles")}>{t("doctor.jump.roles")}</Button>}
                />
              ) : (
                <div className="overflow-x-auto">
                <table className="w-full min-w-[620px] border-collapse border-t border-line text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line text-[12px] font-normal text-muted">
                      <th className="px-6 py-2 font-normal">{t("doctor.table.role")}</th>
                      <th className="px-3 py-2 font-normal">{t("doctor.table.provider")}</th>
                      <th className="px-3 py-2 font-normal">{t("doctor.table.model")}</th>
                      <th className="w-[150px] px-3 py-2 font-normal">{t("doctor.table.family")}</th>
                      <th className="w-[130px] px-6 py-2 font-normal">{t("doctor.table.key")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.configuredProviders.map((entry) => (
                      <tr key={entry.role} className="border-b border-line last:border-b-0">
                        <td className="px-6 py-2.5 text-ink">{ROLE_LABELS[entry.role]}</td>
                        <td className="px-3 py-2.5 font-mono text-[12px] text-muted">{entry.provider}</td>
                        <td className="px-3 py-2.5 font-mono text-[12px] text-muted">{entry.model}</td>
                        <td className="px-3 py-2.5">
                          <Pill tone="neutral" mono>
                            {entry.family || "—"}
                          </Pill>
                        </td>
                        <td className="px-6 py-2.5">
                          <Pill tone={entry.hasApiKey ? "ok" : "danger"}>
                            {entry.hasApiKey ? t("doctor.keyStatus.ok") : t("doctor.keyStatus.missing")}
                          </Pill>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
