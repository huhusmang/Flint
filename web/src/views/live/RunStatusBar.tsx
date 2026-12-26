import { useState, type ReactNode } from "react";
import { FolderGit, MessageSquare, RefreshCw, RotateCcw, ShieldAlert, Square } from "lucide-react";
import { FreshRoundDrawer } from "../../components/FreshRoundDrawer";
import { ResumeFollowUpDrawer } from "../../components/ResumeFollowUpDrawer";
import { PageHeader } from "../../components/ui/PageHeader";
import { PopoverMenu, PopoverPill, type PopoverGroup } from "../../components/ui/PopoverMenu";
import {
  Button,
  LeadStatePill,
  ProgressBar,
  cx,
} from "../../components/ui/primitives";
import { api } from "../../lib/api";
import { isRunLive, ROLE_LABELS } from "../../lib/derive";
import { errorMessage, scrubHostPaths } from "../../lib/errors";
import {
  formatDuration,
  formatPercent,
  formatRunCost,
  formatTokens,
  formatUsd,
  shortId,
} from "../../lib/format";
import { runProjectName, runProjectSubtitle } from "../../lib/projectDisplay";
import { buildRunPopoverGroups } from "../../lib/runMenu";
import { useApp } from "../../lib/store";
import type { RunDetail, RunSummary } from "../../types/contract";

function Cluster({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11.5px] text-faint">{label}</dt>
      <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 font-mono text-[12.5px] tabular-nums text-ink">
        {children}
      </dd>
    </div>
  );
}

export function RunStatusBar({
  detail,
  onOpenSideChat,
}: {
  detail: RunDetail;
  onOpenSideChat?: () => void;
}) {
  const { state, actions } = useApp();
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [freshOpen, setFreshOpen] = useState(false);
  const [resumeOpen, setResumeOpen] = useState(false);

  const { summary, telemetry } = detail;
  const live = isRunLive(summary);
  const costRatio = telemetry.budgetUsd > 0 ? telemetry.totalCostUsd / telemetry.budgetUsd : 0;
  const cost = formatRunCost(
    telemetry.totalCostUsd,
    telemetry.hasUnpricedUsage === true || summary.hasUnpricedUsage === true,
  );
  const totalTokens =
    (telemetry.totalInputTokens || 0) +
    (telemetry.totalOutputTokens || 0) +
    (telemetry.totalCacheReadTokens || 0) +
    (telemetry.totalCacheWriteTokens || 0);
  const budgetWarningAgent = detail.agents.find(
    (agent) => agent.agentId === state.budgetWarning?.agentId,
  );
  const budgetWarningRole = budgetWarningAgent
    ? ROLE_LABELS[budgetWarningAgent.role]
    : "子代理";
  const terminalReason =
    summary.status === "failed" || summary.status === "aborted"
      ? (summary.error ?? detail.agents.find((agent) => agent.role === "lead")?.error)?.trim() || null
      : null;

  const abort = async () => {
    setAborting(true);
    try {
      await api.abortRun(summary.runId, "工作台人工中止");
      actions.notify("warn", "已请求中止");
      setConfirmAbort(false);
    } catch (cause) {
      actions.notify("danger", "中止失败", errorMessage(cause));
    } finally {
      setAborting(false);
    }
  };

  const runs: RunSummary[] = state.runs.length > 0 ? state.runs : [summary];
  const currentProjectName = runProjectName(summary, state.projects);
  const currentProjectSub = runProjectSubtitle(summary, state.projects);
  const runGroups: PopoverGroup[] = buildRunPopoverGroups({
    runs,
    projects: state.projects,
    selectedRunId: summary.runId,
    onSelect: (run) => actions.selectRun(run.runId),
  });

  const openFindings = () => {
    actions.openRun(summary.runId, "findings");
    actions.setInbox({ tab: "high", severity: "all", claimId: null, query: "" });
  };

  return (
    <>
      <PageHeader
        title="运行"
        controls={
          <>
            <PopoverMenu label="选择审计运行" groups={runGroups} width={360} searchPlaceholder="搜索运行…">
              {({ ref, open, toggle }) => (
                <PopoverPill
                  triggerRef={ref}
                  open={open}
                  onToggle={toggle}
                  label="选择审计运行"
                  icon={<FolderGit className="size-3.5" />}
                  mono
                >
                  {currentProjectName} · {shortId(summary.runId, 8)}
                </PopoverPill>
              )}
            </PopoverMenu>
            <LeadStatePill state={summary.status} />
            <span className="hidden min-w-0 flex-1 truncate font-mono text-[11.5px] text-faint xl:block">
              {currentProjectSub}
            </span>
          </>
        }
        actions={
          <>
            <Button
              size="sm"
              variant="ghost"
              icon={<RefreshCw className="size-3.5" />}
              onClick={() => actions.refreshDetail()}
            >
              刷新
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setFreshOpen(true)}>
              重新扫描
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<RotateCcw className="size-3.5" />}
              disabled={live}
              onClick={() => setResumeOpen(true)}
            >
              继续运行
            </Button>
            {live ? (
              confirmAbort ? (
                <>
                  <Button size="sm" variant="danger" loading={aborting} onClick={() => void abort()}>
                    确认中止
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmAbort(false)}>
                    取消
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="danger"
                  icon={<Square className="size-3.5" />}
                  onClick={() => setConfirmAbort(true)}
                >
                  中止
                </Button>
              )
            ) : null}
          </>
        }
      />

      <div className="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-2 border-b border-line px-6 py-2.5">
        <dl
          className={cx(
            "grid min-w-0 flex-1 grid-cols-2 gap-x-8 gap-y-2",
            totalTokens > 0 ? "lg:grid-cols-5" : "lg:grid-cols-4",
          )}
        >
          <div className="min-w-0">
            <dt className="text-[11.5px] text-faint">费用</dt>
            <dd className="mt-0.5 flex flex-wrap items-center gap-x-1.5 font-mono text-[12.5px] tabular-nums text-ink">
              <span
                className={cx(
                  "whitespace-nowrap",
                  telemetry.budgetUsd > 0 && costRatio >= 1 && "text-danger",
                  cost.unpriced && telemetry.totalCostUsd === 0 && "text-muted",
                )}
                title={cost.unpriced ? "部分历史节点未记录价格信息" : undefined}
              >
                {telemetry.totalCostUsd > 0 ? formatUsd(telemetry.totalCostUsd) : "—"}
              </span>
              {telemetry.budgetUsd > 0 ? (
                <span className="whitespace-nowrap text-faint">/ {formatUsd(telemetry.budgetUsd)}</span>
              ) : null}
            </dd>
            {telemetry.budgetUsd > 0 ? (
              <ProgressBar
                ratio={costRatio}
                tone={costRatio >= 1 ? "danger" : costRatio >= 0.8 ? "warn" : "ink"}
                label="预算使用率"
                className="mt-1.5"
              />
            ) : null}
          </div>

          {totalTokens > 0 ? (
            <Cluster label="用量">
              <span className="whitespace-nowrap">{formatTokens(totalTokens)} tok</span>
              <span className="whitespace-nowrap text-faint">
                · 缓存命中 {formatPercent(telemetry.cacheHitRate)}
              </span>
            </Cluster>
          ) : null}

          <Cluster label="耗时">
            <span className="whitespace-nowrap">{formatDuration(telemetry.elapsedSec)}</span>
            {telemetry.wallClockSec > 0 ? (
              <span className="whitespace-nowrap text-faint">/ {formatDuration(telemetry.wallClockSec)}</span>
            ) : null}
          </Cluster>

          <Cluster label="文件覆盖">
            <span className="whitespace-nowrap">{telemetry.touchedFilesCount}</span>
            <span className="whitespace-nowrap text-faint">/ {telemetry.totalSourceFilesCount}</span>
          </Cluster>

          <Cluster label="结论">
            <span
              className={cx(
                "whitespace-nowrap",
                telemetry.verified.confirmed > 0 ? "text-ok" : "text-faint",
              )}
            >
              {telemetry.verified.confirmed} 已确认
            </span>
            {telemetry.verified.envBlocked > 0 ? (
              <span className="whitespace-nowrap text-warn">
                · {telemetry.verified.envBlocked} 环境受限
              </span>
            ) : null}
          </Cluster>
        </dl>

        <div className="flex shrink-0 items-center gap-2">
          <Button size="sm" icon={<ShieldAlert className="size-3.5" />} onClick={openFindings}>
            漏洞 ({telemetry.claims.total})
          </Button>
          <Button
            size="sm"
            icon={<MessageSquare className="size-3.5" />}
            onClick={() =>
              onOpenSideChat ? onOpenSideChat() : actions.openChat({ runId: summary.runId })
            }
          >
            {onOpenSideChat ? "侧边追问" : "对话分析"}
          </Button>
        </div>
      </div>

      {state.budgetWarning ? (
        <div className="shrink-0 border-b border-line bg-warn-tint px-6 py-1.5 text-[12px] text-warn">
          预算预警（
          {state.budgetWarning.scope === "global" ? "全场" : budgetWarningRole}
          ）：{formatUsd(state.budgetWarning.costUsd)} / {formatUsd(state.budgetWarning.limitUsd)}（
          {formatPercent(state.budgetWarning.ratio)}）
        </div>
      ) : null}

      {terminalReason ? (
        <div
          role={summary.status === "failed" ? "alert" : "status"}
          className={cx(
            "flex shrink-0 items-baseline gap-2 border-b border-line px-6 py-2 text-[12px] leading-relaxed",
            summary.status === "failed"
              ? "bg-danger-tint text-danger"
              : "bg-subtle text-muted",
          )}
        >
          <span
            className={cx(
              "shrink-0 font-medium",
              summary.status === "failed" ? "text-danger" : "text-ink",
            )}
          >
            {summary.status === "failed" ? "失败原因" : "中止原因"}
          </span>
          <span className="min-w-0 break-words font-mono text-[11.5px]">
            {scrubHostPaths(terminalReason)}
          </span>
        </div>
      ) : null}

      <FreshRoundDrawer
        runId={summary.runId}
        projectLabel={currentProjectName}
        open={freshOpen}
        onClose={() => setFreshOpen(false)}
      />
      <ResumeFollowUpDrawer
        runId={summary.runId}
        open={resumeOpen}
        onClose={() => setResumeOpen(false)}
      />
    </>
  );
}
