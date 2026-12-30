import { isRunLive, LEAD_STATE_LABELS } from "./derive";
import { formatRelative, shortId } from "./format";
import { t } from "./i18n";
import { runProjectName } from "./projectDisplay";
import type { PopoverDot, PopoverGroup, PopoverItem } from "../components/ui/PopoverMenu";
import type { Tone } from "../components/ui/primitives";
import type { ProjectRecord, RunSummary } from "../types/contract";

export function isStaleInterruptedRun(run: RunSummary): boolean {
  return !isRunLive(run) && (run.status === "working" || run.status === "waiting_for_children");
}

export function runStatusLabel(run: RunSummary): string {
  if (isStaleInterruptedRun(run)) return t("runState.interrupted");
  return LEAD_STATE_LABELS[run.status];
}

export function runStatusTone(run: RunSummary): {
  tone: Tone;
  dot: PopoverDot;
  dotPulse: boolean;
  textClass: string;
} {
  if (isRunLive(run)) {
    return { tone: "info", dot: "info", dotPulse: true, textClass: "font-medium text-info" };
  }
  if (isStaleInterruptedRun(run)) {
    return { tone: "warn", dot: "warn", dotPulse: false, textClass: "font-medium text-warn" };
  }
  switch (run.status) {
    case "completed":
      return { tone: "ok", dot: "ok", dotPulse: false, textClass: "text-ok" };
    case "failed":
      return { tone: "danger", dot: "danger", dotPulse: false, textClass: "font-medium text-danger" };
    default:
      return { tone: "neutral", dot: "faint", dotPulse: false, textClass: "text-muted" };
  }
}

export function runStatusDot(run: RunSummary): { dot: PopoverDot; dotPulse: boolean } {
  const { dot, dotPulse } = runStatusTone(run);
  return { dot, dotPulse };
}

export function buildRunPopoverGroups(opts: {
  runs: readonly RunSummary[];
  projects: readonly ProjectRecord[];
  selectedRunId?: string | null;
  onSelect: (run: RunSummary) => void;
  includeNone?: { label: string; selected: boolean; onSelect: () => void };
  flatGroupLabel?: string;
}): PopoverGroup[] {
  const sorted = [...opts.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const liveRuns = sorted.filter(isRunLive);
  const historyRuns = sorted.filter((run) => !isRunLive(run));

  const toItem = (run: RunSummary): PopoverItem => {
    const { dot, dotPulse } = runStatusDot(run);
    return {
      id: run.runId,
      label: `${runProjectName(run, opts.projects)} · ${shortId(run.runId, 8)}`,
      description: `${runStatusLabel(run)} · ${formatRelative(run.startedAt)}`,
      hint: run.confirmedCount > 0 ? t("runMenu.confirmedCount", { count: run.confirmedCount }) : undefined,
      dot,
      dotPulse,
      mono: true,
      selected: run.runId === opts.selectedRunId,
      onSelect: () => opts.onSelect(run),
    };
  };

  const groups: PopoverGroup[] = [];

  if (opts.includeNone) {
    groups.push({
      id: "none",
      items: [
        {
          id: "none",
          label: opts.includeNone.label,
          selected: opts.includeNone.selected,
          onSelect: opts.includeNone.onSelect,
        },
      ],
    });
  }

  if (liveRuns.length > 0 && historyRuns.length > 0) {
    groups.push({
      id: "runs-live",
      label: t("runMenu.liveGroup", { count: liveRuns.length }),
      items: liveRuns.map(toItem),
    });
    groups.push({
      id: "runs-history",
      label: t("runMenu.historyGroup"),
      items: historyRuns.map(toItem),
    });
  } else if (sorted.length > 0) {
    groups.push({
      id: "runs",
      label:
        liveRuns.length > 0 && !opts.flatGroupLabel
          ? t("runMenu.liveGroup", { count: liveRuns.length })
          : opts.flatGroupLabel,
      items: sorted.map(toItem),
    });
  }

  return groups;
}
