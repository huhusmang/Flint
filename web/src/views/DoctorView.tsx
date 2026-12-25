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
import { compactHostPaths } from "../lib/paths";
import { useApp } from "../lib/store";
import type { DoctorCheck, DoctorReport } from "../types/domain";

const CHECK_TONE: Record<DoctorCheck["status"], Tone> = {
  ok: "ok",
  warn: "warn",
  error: "danger",
};

const CHECK_LABEL: Record<DoctorCheck["status"], string> = {
  ok: "通过",
  warn: "警告",
  error: "失败",
};

/** The backend keeps the English check names; the workbench reads them in Chinese. */
const CHECK_TITLES: Record<string, string> = {
  "Static Sandbox (bwrap)": "静态隔离沙箱 (bwrap)",
  "Dynamic Verification Sandbox (Docker)": "动态验证容器 (Docker)",
  "Search & VCS Utilities (rg / fd / git)": "源码检索工具 (rg / fd / git)",
  "Heterogeneous Adversary Routing": "异构模型复核",
  "Model API Credentials": "模型接口密钥",
};

const CHECK_JUMPS: Record<string, { label: string; view: "providers" | "roles" }> = {
  "Model API Credentials": { label: "前往模型配置", view: "providers" },
  "Heterogeneous Adversary Routing": { label: "前往 Agent 角色", view: "roles" },
};

const SANDBOX_BACKEND_LABELS: Record<DoctorReport["staticSandboxBackend"], string> = {
  bwrap: "bwrap",
  docker: "Docker",
  none: "无",
};

interface LocalizedCheck {
  title: string;
  detail: string;
  remediation?: string;
}

/**
 * The backend ships English prose for every check; the workbench re-derives it
 * from the structured report fields so no raw internal sentence reaches the UI.
 */
function localizeCheck(check: DoctorCheck, report: DoctorReport): LocalizedCheck {
  const title = CHECK_TITLES[check.name] ?? check.name;

  switch (check.name) {
    case "Static Sandbox (bwrap)": {
      if (report.bwrapAvailable) {
        return { title, detail: "bwrap 可用，用户命名空间、断网与清空环境变量探测均通过" };
      }
      return {
        title,
        detail: report.dockerAvailable
          ? "bwrap 不可用，静态审计将回退到 Docker 沙箱"
          : "bwrap 与 Docker 均不可用，静态审计无法在隔离沙箱内执行",
        remediation: "安装 bubblewrap（sudo apt install bubblewrap），或确保 Docker 守护进程可用。",
      };
    }

    case "Dynamic Verification Sandbox (Docker)": {
      if (report.dockerAvailable) {
        return { title, detail: "Docker 守护进程可用，漏洞验证可在断网容器内执行 PoC" };
      }
      return {
        title,
        detail: "Docker 守护进程不可用，漏洞验证无法执行动态 PoC",
        remediation: "启动 Docker 守护进程，并确认 docker info 可以正常返回。",
      };
    }

    case "Search & VCS Utilities (rg / fd / git)": {
      const missing: string[] = [];
      if (!report.rgAvailable) missing.push("ripgrep（rg）");
      if (!report.fdAvailable) missing.push("fd");
      if (!report.gitAvailable) missing.push("git");
      return {
        title,
        detail: [
          `rg ${report.rgAvailable ? "可用" : "缺失"}`,
          `fd ${report.fdAvailable ? "可用" : "缺失"}`,
          `git ${report.gitAvailable ? "可用" : "缺失"}`,
        ].join(" · "),
        remediation:
          missing.length > 0 ? `安装 ${missing.join("、")}，以获得完整的源码检索与版本控制能力。` : undefined,
      };
    }

    case "Heterogeneous Adversary Routing": {
      const investigator = report.configuredProviders.find((entry) => entry.role === "investigator");
      const adversary = report.configuredProviders.find((entry) => entry.role === "adversary");
      const investigatorFamily = investigator?.family || "未知家族";
      const adversaryFamily = adversary?.family || "未知家族";
      if (report.heterogeneousReady) {
        return {
          title,
          detail: `${ROLE_LABELS.investigator}（${investigatorFamily}）与${ROLE_LABELS.adversary}（${adversaryFamily}）分属不同模型家族，异构证伪已启用`,
        };
      }
      return {
        title,
        detail: `${ROLE_LABELS.investigator} 与${ROLE_LABELS.adversary} 同属 ${investigatorFamily} 家族，证伪会共享盲区，审计将输出同源告警`,
        remediation: `在 Agent 角色中为${ROLE_LABELS.adversary}配置不同家族的模型，消除共享盲区。`,
      };
    }

    case "Model API Credentials": {
      const missing = report.configuredProviders.filter((entry) => !entry.hasApiKey);
      return {
        title,
        detail:
          report.configuredProviders.length === 0
            ? "尚未配置角色模型"
            : report.configuredProviders
                .map(
                  (entry) =>
                    `${ROLE_LABELS[entry.role]} · ${entry.provider}/${entry.model}（${entry.hasApiKey ? "密钥已配置" : "缺少密钥"}）`,
                )
                .join("\n"),
        remediation:
          missing.length > 0
            ? `为 ${missing.map((entry) => ROLE_LABELS[entry.role]).join("、")} 配置 API Key：导出对应环境变量（ANTHROPIC_API_KEY、OPENAI_API_KEY、DEEPSEEK_API_KEY 等），或在模型配置中填写。`
            : undefined,
      };
    }

    default:
      return { title: compactHostPaths(title), detail: compactHostPaths(check.detail), remediation: check.remediation && compactHostPaths(check.remediation) };
  }
}

function AvailabilityChip({
  label,
  available,
  mono = true,
  unavailableLabel = "缺失",
}: {
  label: string;
  available: boolean;
  mono?: boolean;
  unavailableLabel?: string;
}) {
  return (
    <Pill tone={available ? "ok" : "warn"} mono={mono}>
      {label} {available ? "可用" : unavailableLabel}
    </Pill>
  );
}

export function DoctorView() {
  const { actions } = useApp();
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
  const headline =
    failures.length > 0
      ? `${failures.length} 项失败 · ${warnings.length} 项警告`
      : warnings.length > 0
        ? `${warnings.length} 项警告`
        : "全部通过";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title="环境检查"
        actions={
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw className="size-3.5" />}
            loading={loading}
            onClick={recheck}
          >
            重新检查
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
          error ? null : <EmptyState icon={<Stethoscope className="size-6" />} title="没有检查结果" />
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
                    <dt>检查时间</dt>
                    <dd className="font-mono tabular-nums text-muted">{formatDateTime(report.timestamp)}</dd>
                  </div>
                  <div className="flex items-baseline gap-1.5">
                    <dt>Node</dt>
                    <dd className="font-mono text-muted">{report.nodeVersion}</dd>
                  </div>
                  <div className="flex items-baseline gap-1.5">
                    <dt>静态沙箱后端</dt>
                    <dd className="font-mono text-muted">
                      {SANDBOX_BACKEND_LABELS[report.staticSandboxBackend]}
                    </dd>
                  </div>
                </dl>

                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <AvailabilityChip label="bwrap" available={report.bwrapAvailable} />
                  <AvailabilityChip label="docker" available={report.dockerAvailable} />
                  <AvailabilityChip label="rg" available={report.rgAvailable} />
                  <AvailabilityChip label="fd" available={report.fdAvailable} />
                  <AvailabilityChip label="git" available={report.gitAvailable} />
                  <AvailabilityChip
                    label="异构模型"
                    available={report.heterogeneousReady}
                    mono={false}
                    unavailableLabel="未就绪"
                  />
                </div>
              </div>
            </div>

            <section>
              <h2 className="px-6 py-3 text-[13px] font-semibold text-ink">
                检查项
                <span className="ml-2 font-mono text-[12px] font-normal tabular-nums text-faint">
                  {report.checks.length}
                </span>
              </h2>
              {report.checks.length === 0 ? (
                <EmptyState title="没有检查项" />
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
                    const localized = localizeCheck(check, report);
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
                              <Pill tone={CHECK_TONE[check.status]}>{CHECK_LABEL[check.status]}</Pill>
                              {jump ? (
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  trailing={<ArrowRight className="size-3" />}
                                  onClick={() => actions.navigate(jump.view)}
                                >
                                  {jump.label}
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
                                <CopyButton value={localized.remediation} label="复制" />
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
                角色凭据
                <span className="ml-2 font-mono text-[12px] font-normal tabular-nums text-faint">
                  {report.configuredProviders.length}
                </span>
              </h2>
              {report.configuredProviders.length === 0 ? (
                <EmptyState
                  title="没有配置角色模型"
                  action={<Button onClick={() => actions.navigate("roles")}>前往 Agent 角色</Button>}
                />
              ) : (
                <div className="overflow-x-auto">
                <table className="w-full min-w-[620px] border-collapse border-t border-line text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line text-[12px] font-normal text-muted">
                      <th className="px-6 py-2 font-normal">角色</th>
                      <th className="px-3 py-2 font-normal">服务商</th>
                      <th className="px-3 py-2 font-normal">模型</th>
                      <th className="w-[150px] px-3 py-2 font-normal">家族</th>
                      <th className="w-[130px] px-6 py-2 font-normal">密钥</th>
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
                            {entry.hasApiKey ? "已配置" : "缺失"}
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
