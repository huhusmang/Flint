import { useState } from "react";
import { isRunLive } from "../lib/derive";
import { scrubHostPaths } from "../lib/errors";
import {
  formatDateTime,
  formatDuration,
  formatRelative,
  formatRunCost,
  formatUsd,
  shortId,
} from "../lib/format";
import { runProjectName } from "../lib/projectDisplay";
import { useApp } from "../lib/store";
import { useNow } from "../lib/useNow";
import type { RunSummary } from "../types/contract";
import { ResumeFollowUpDrawer } from "./ResumeFollowUpDrawer";
import { Button, LeadStatePill, Pill, ProgressBar, cx } from "./ui/primitives";

function computeRunDuration(run: RunSummary, now: number): number {
  if (isRunLive(run)) {
    const start = Date.parse(run.startedAt);
    if (Number.isFinite(start)) return Math.max(0, Math.round((now - start) / 1000));
  }
  if (typeof run.elapsedSec === "number" && run.elapsedSec > 0) return run.elapsedSec;
  const start = Date.parse(run.startedAt);
  const end = Date.parse(run.updatedAt);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return Math.round((end - start) / 1000);
  }
  return 0;
}

export function RunTable({
  runs,
  onFreshRound,
}: {
  runs: RunSummary[];
  onFreshRound: (run: RunSummary) => void;
}) {
  const { state, actions } = useApp();
  const [resumeRunId, setResumeRunId] = useState<string | null>(null);
  const anyLive = runs.some(isRunLive);
  const now = useNow(anyLive, 1000);

  return (
    <>
    <div className="overflow-x-auto">
      <table className="w-full min-w-[760px] border-collapse text-left text-[13px]">
        <thead>
          <tr className="border-b border-line text-[12px] font-normal text-muted">
            <th className="px-6 py-2.5 font-normal">项目</th>
            <th className="w-[140px] px-3 py-2.5 font-normal">状态</th>
            <th className="w-[100px] px-3 py-2.5 font-normal">耗时</th>
            <th className="w-[140px] px-3 py-2.5 font-normal">费用</th>
            <th className="w-[210px] px-3 py-2.5 font-normal">结论</th>
            <th className="w-[220px] px-6 py-2.5 text-right font-normal">操作</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => {
            const live = isRunLive(run);
            const ratio = run.budgetUsd > 0 ? run.totalCostUsd / run.budgetUsd : 0;
            const cost = formatRunCost(run.totalCostUsd, run.hasUnpricedUsage === true);
            const projectName = runProjectName(run, state.projects);
            const durationSec = computeRunDuration(run, now);
            const staticPass = run.staticPassCount ?? 0;

            return (
              <tr
                key={run.runId}
                tabIndex={0}
                aria-label={`打开运行 ${projectName}`}
                onClick={() => actions.openRun(run.runId, "live")}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  actions.openRun(run.runId, "live");
                }}
                className="flint-focus-inset cursor-pointer border-b border-line transition-colors duration-150 last:border-b-0 hover:bg-hover"
              >
                <td className="px-6 py-3">
                  <span className="block truncate text-[13px] font-medium text-ink">
                    {projectName}
                  </span>
                  <p className="mt-0.5 truncate font-mono text-[11.5px] text-faint" title={run.runId}>
                    {shortId(run.runId, 12)}
                  </p>
                  {run.status === "failed" && run.error ? (
                    <p
                      className="mt-0.5 line-clamp-1 font-mono text-[11px] text-danger"
                      title={scrubHostPaths(run.error)}
                    >
                      {scrubHostPaths(run.error)}
                    </p>
                  ) : null}
                </td>

                <td className="px-3 py-3">
                  <div className="flex flex-col items-start gap-1">
                    <LeadStatePill state={run.status} />
                    <span
                      className="text-[11.5px] whitespace-nowrap text-faint"
                      title={formatDateTime(run.startedAt)}
                    >
                      {formatRelative(run.startedAt)}
                    </span>
                  </div>
                </td>

                <td className="px-3 py-3 font-mono text-[12px] text-muted tabular-nums whitespace-nowrap">
                  {durationSec > 0 ? formatDuration(durationSec) : "—"}
                </td>

                <td className="px-3 py-3">
                  <div className="flex items-center gap-1.5 font-mono text-[12px] tabular-nums">
                    <span
                      className={cx(
                        run.budgetUsd > 0 && ratio >= 1 ? "text-danger" : "text-ink",
                      )}
                      title={cost.unpriced ? "部分历史节点未记录价格信息" : undefined}
                    >
                      {run.totalCostUsd > 0 ? formatUsd(run.totalCostUsd) : "—"}
                    </span>
                    {run.budgetUsd > 0 ? (
                      <span className="text-[11px] text-faint">/ {formatUsd(run.budgetUsd)}</span>
                    ) : null}
                  </div>
                  {run.budgetUsd > 0 ? (
                    <ProgressBar
                      ratio={ratio}
                      tone={ratio >= 1 ? "danger" : ratio >= 0.8 ? "warn" : "ink"}
                      label={`预算使用 ${Math.round(ratio * 100)}%`}
                      className="mt-1.5"
                    />
                  ) : null}
                </td>

                <td className="px-3 py-3">
                  {run.confirmedCount > 0 || run.envBlockedCount > 0 || staticPass > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {run.confirmedCount > 0 ? (
                        <Pill tone="ok" mono>
                          {run.confirmedCount} 已确认
                        </Pill>
                      ) : null}
                      {run.envBlockedCount > 0 ? (
                        <Pill tone="warn" mono>
                          {run.envBlockedCount} 环境受限
                        </Pill>
                      ) : null}
                      {staticPass > 0 ? (
                        <Pill tone="neutral" mono>
                          {staticPass} 待验证
                        </Pill>
                      ) : null}
                    </div>
                  ) : (
                    <span className="font-mono text-[12px] text-faint tabular-nums">
                      {run.claimsCount > 0 ? `${run.claimsCount} 候选` : "无检出"}
                    </span>
                  )}
                </td>

                <td className="px-6 py-3">
                  <div className="flex items-center justify-end gap-1">
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={live}
                      onClick={(event) => {
                        event.stopPropagation();
                        setResumeRunId(run.runId);
                      }}
                    >
                      继续运行
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={(event) => {
                        event.stopPropagation();
                        onFreshRound(run);
                      }}
                    >
                      重新扫描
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
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    {resumeRunId ? (
      <ResumeFollowUpDrawer
        open
        runId={resumeRunId}
        onClose={() => setResumeRunId(null)}
      />
    ) : null}
    </>
  );
}
