import { useEffect, useMemo, useState } from "react";
import { FileCode2, FileText, FolderX, NotebookPen, Scale } from "lucide-react";
import { CodeBlock } from "../../components/CodeBlock";
import { MarkdownView } from "../../components/MarkdownView";
import { Drawer } from "../../components/ui/Drawer";
import {
  CopyButton,
  EmptyState,
  Pill,
  Skeleton,
  cx,
  type Tone,
} from "../../components/ui/primitives";
import { useBlackboardFile } from "../../lib/useBlackboardFile";
import { useMediaQuery } from "../../lib/useMediaQuery";
import {
  CLAIM_STATUS_LABELS,
  ROLE_LABELS,
  SEVERITY_LABELS,
  relativeToAudit,
} from "../../lib/derive";
import { formatBytes, formatRelative } from "../../lib/format";
import { compactHostPaths } from "../../lib/paths";
import type { RunDetail } from "../../types/contract";

type BoardTab = "claims" | "facts" | "notes" | "verified" | "untouched";

interface BoardEntry {
  key: string;
  title: string;
  subtitle: string;
  relPath: string | null;
  badge?: string;
  tone?: Tone;
  retired?: boolean;
  retiredNotice?: string;
}

function entriesFor(tab: BoardTab, detail: RunDetail): BoardEntry[] {
  const auditDir = detail.summary.auditDir;

  switch (tab) {
    case "facts":
      return detail.facts.map((fact) => {
        const retired = fact.status === "superseded";
        const retiredNotice = retired
          ? [
              fact.supersededBy ? `已由 ${fact.supersededBy} 替代` : "已标记为过时",
              fact.supersededReason ? fact.supersededReason : null,
            ]
              .filter(Boolean)
              .join(" · ")
          : undefined;
        return {
          key: `fact:${fact.id}`,
          title: fact.title,
          subtitle: retired && fact.supersededBy ? `${fact.relPath} · 已被 ${fact.supersededBy} 替代` : fact.relPath,
          relPath: fact.relPath,
          badge: retired ? "已退役" : fact.anchors.length > 0 ? `${fact.anchors.length} 锚点` : undefined,
          tone: retired ? ("warn" as Tone) : ("neutral" as Tone),
          retired,
          retiredNotice,
        };
      });

    case "claims":
      return detail.claims.map((claim) => ({
        key: `claim:${claim.id}:${claim.version}`,
        title: claim.title,
        subtitle:
          claim.status === "duplicate" && claim.duplicateOf
            ? `${claim.relPath} · 已并入 ${claim.duplicateOf}`
            : claim.relPath,
        relPath: claim.relPath,
        badge:
          claim.status === "duplicate" && claim.duplicateOf
            ? `${SEVERITY_LABELS[claim.severity]} · 并入 ${claim.duplicateOf}`
            : claim.status === "env_blocked" && claim.verification?.blockReason === "masked"
              ? `${SEVERITY_LABELS[claim.severity]} · 前置遮蔽`
              : claim.status === "confirmed" && claim.verification?.sourceBasis === "after_local_fixes"
                ? `${SEVERITY_LABELS[claim.severity]} · 修复前置后确认`
                : `${SEVERITY_LABELS[claim.severity]} · ${CLAIM_STATUS_LABELS[claim.status]}`,
        tone:
          claim.status === "confirmed"
            ? ("ok" as Tone)
            : claim.status === "env_blocked"
              ? ("warn" as Tone)
              : claim.status === "rejected" || claim.status === "refuted"
                ? ("danger" as Tone)
                : ("neutral" as Tone),
        retired: claim.status === "duplicate",
        retiredNotice:
          claim.status === "duplicate"
            ? [
                claim.duplicateOf ? `已并入 ${claim.duplicateOf}` : "已标记为重复漏洞",
                claim.duplicateReason || null,
              ]
                .filter(Boolean)
                .join(" · ")
            : undefined,
      }));

    case "notes":
      return detail.notes.map((note) => {
        const author = detail.agents.find((agent) => agent.agentId === note.agentId);
        const authorLabel = author ? ROLE_LABELS[author.role] : "历史节点";
        return {
          key: `note:${note.relPath}`,
          title: `${authorLabel}的分析记录`,
          subtitle: formatRelative(note.updatedAt),
          relPath: note.relPath,
          badge: note.sizeBytes > 0 ? formatBytes(note.sizeBytes) : undefined,
          tone: "neutral" as Tone,
        };
      });

    case "verified": {
      const seen = new Set<string>();
      const rows: BoardEntry[] = [];
      const push = (claimId: string, label: string, path: string | undefined, tone: Tone) => {
        if (!path) return;
        const relPath = relativeToAudit(path, auditDir);
        if (!relPath || seen.has(relPath)) return;
        seen.add(relPath);
        rows.push({
          key: `${claimId}:${relPath}`,
          title: `${claimId} · ${label}`,
          subtitle: relPath,
          relPath,
          tone,
        });
      };

      for (const claim of detail.claims) {
        const verdict = claim.adversaryVerdict;
        if (verdict) push(claim.id, "复核报告", verdict.reportPath, "neutral");
        const verification = claim.verification;
        if (verification) {
          const tone: Tone =
            verification.verdict === "CONFIRMED"
              ? "ok"
              : verification.verdict === "REFUTED"
                ? "danger"
                : "warn";
          push(claim.id, "验证报告", verification.reportPath, tone);
          push(claim.id, "PoC 脚本", verification.pocPath, tone);
          push(claim.id, "前置修复补丁", verification.localFixPatchPath, tone);
          push(claim.id, "独立复跑日志", verification.replayLogPath, tone);
        }
      }
      return rows;
    }

    case "untouched":
      return detail.telemetry.untouchedDirs.map((dir) => ({
        key: `untouched:${dir}`,
        title: dir,
        subtitle: "未覆盖",
        relPath: null,
        tone: "warn" as Tone,
      }));

    default:
      return [];
  }
}

export function countBoardArtifacts(detail: RunDetail): number {
  return (
    detail.claims.length +
    detail.facts.length +
    detail.notes.length +
    entriesFor("verified", detail).length
  );
}

const TABS: Array<{ id: BoardTab; label: string }> = [
  { id: "claims", label: "候选漏洞" },
  { id: "facts", label: "关键发现" },
  { id: "notes", label: "分析记录" },
  { id: "verified", label: "验证文件" },
  { id: "untouched", label: "未覆盖目录" },
];

function FileViewer({ runId, relPath }: { runId: string; relPath: string }) {
  const { content, loading, error } = useBlackboardFile(runId, relPath);
  const isMarkdown = /\.mdx?$/i.test(relPath);

  if (loading) {
    return (
      <div className="space-y-2 px-6 py-5">
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-5/6" />
      </div>
    );
  }

  if (error) {
    return (
      <p className="px-6 py-5 text-[12.5px] leading-relaxed text-danger">
        读取失败：{error}
      </p>
    );
  }

  if (content === null) return null;

  const safe = compactHostPaths(content);

  return isMarkdown ? (
    <div className="px-6 py-5">
      <MarkdownView content={safe} />
    </div>
  ) : (
    <div className="p-5">
      <CodeBlock code={safe} language={relPath.split(".").pop()} maxHeightClass="max-h-none" />
    </div>
  );
}

/** Full-width master-detail blackboard explorer rendered inside the `审计产物` global tab. */
export function BlackboardPane({ detail }: { detail: RunDetail }) {
  const split = useMediaQuery("(min-width: 1024px)");
  const [tab, setTab] = useState<BoardTab>("claims");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const entries = useMemo(() => entriesFor(tab, detail), [tab, detail]);
  const counts = useMemo(
    () => ({
      facts: detail.facts.length,
      claims: detail.claims.length,
      notes: detail.notes.length,
      verified: entriesFor("verified", detail).length,
      untouched: detail.telemetry.untouchedDirs.length,
    }),
    [detail],
  );

  // Auto-select first readable artifact on desktop when switching tabs/runs
  useEffect(() => {
    if (!split || tab === "untouched") return;
    if (selectedKey && entries.some((entry) => entry.key === selectedKey && entry.relPath !== null)) {
      return;
    }
    const first = entries.find((entry) => entry.relPath !== null);
    setSelectedKey(first?.key ?? null);
  }, [split, tab, entries, selectedKey]);

  const activeEntry = entries.find((entry) => entry.key === selectedKey && entry.relPath !== null) ?? null;

  const emptyTitle =
    tab === "untouched"
      ? "全部目录均已覆盖"
      : tab === "verified"
        ? "暂无验证文件"
        : tab === "claims"
          ? "暂无候选漏洞"
          : tab === "facts"
            ? "暂无关键发现"
            : "暂无分析记录";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-4 py-2">
        {TABS.map((item) => {
          const active = item.id === tab;
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={active}
              onClick={() => {
                setTab(item.id);
                setSelectedKey(null);
              }}
              className={cx(
                "flint-focus inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] whitespace-nowrap transition-[background-color,color] duration-150",
                active ? "bg-active font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
              )}
            >
              {item.label}
              <span className="font-mono text-[11px] tabular-nums text-faint">{counts[item.id]}</span>
            </button>
          );
        })}
      </div>

      {entries.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <EmptyState icon={<NotebookPen className="size-6" />} title={emptyTitle} />
        </div>
      ) : tab === "untouched" ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="flex flex-wrap gap-2">
            {entries.map((entry) => (
              <span
                key={entry.key}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-subtle px-2.5 py-1.5 font-mono text-[12px] text-muted"
              >
                <FolderX className="size-3.5 shrink-0 text-faint" />
                {compactHostPaths(entry.title)}
              </span>
            ))}
          </div>
        </div>
      ) : split ? (
        <div className="grid min-h-0 flex-1 grid-cols-[340px_minmax(0,1fr)] divide-x divide-line">
          <div className="min-h-0 overflow-y-auto p-2">
            <ul className="space-y-0.5">
              {entries.map((entry) => {
                const active = entry.key === activeEntry?.key;
                const Icon =
                  tab === "verified"
                    ? Scale
                    : tab === "notes"
                      ? NotebookPen
                      : tab === "claims"
                        ? FileText
                        : FileCode2;
                return (
                  <li key={entry.key}>
                    <button
                      type="button"
                      aria-current={active ? "true" : undefined}
                      onClick={() => setSelectedKey(entry.key)}
                      className={cx(
                        "flint-focus-inset flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors duration-150",
                        active ? "bg-active" : "hover:bg-hover",
                      )}
                    >
                      <Icon className="mt-0.5 size-3.5 shrink-0 text-faint" />
                      <span className="min-w-0 flex-1">
                        <span
                          className={cx(
                            "block truncate text-[12.5px]",
                            entry.retired ? "text-muted line-through" : "text-ink",
                          )}
                        >
                          {compactHostPaths(entry.title)}
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-[11px] text-faint">
                          {entry.subtitle}
                        </span>
                      </span>
                      {entry.badge ? (
                        <Pill tone={entry.tone ?? "neutral"} mono className="mt-0.5 shrink-0">
                          {entry.badge}
                        </Pill>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>

          <div className="flex min-h-0 flex-col">
            {activeEntry?.relPath ? (
              <>
                <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-6">
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted">
                    {activeEntry.relPath}
                  </span>
                  {activeEntry.badge ? (
                    <Pill tone={activeEntry.tone ?? "neutral"} mono className="shrink-0">
                      {activeEntry.badge}
                    </Pill>
                  ) : null}
                  <CopyButton value={activeEntry.relPath} label="复制路径" size="xs" />
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  {activeEntry.retiredNotice ? (
                    <div className="border-b border-line bg-warn-tint px-6 py-2 text-[12px] text-warn">
                      {activeEntry.retiredNotice}
                    </div>
                  ) : null}
                  <FileViewer runId={detail.summary.runId} relPath={activeEntry.relPath} />
                </div>
              </>
            ) : (
              <div className="flex min-h-0 flex-1 items-center justify-center">
                <EmptyState title="选择左侧文件查看内容" />
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            <ul className="space-y-0.5">
              {entries.map((entry) => {
                const Icon =
                  tab === "verified"
                    ? Scale
                    : tab === "notes"
                      ? NotebookPen
                      : tab === "claims"
                        ? FileText
                        : FileCode2;
                return (
                  <li key={entry.key}>
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      onClick={() => setSelectedKey(entry.key)}
                      className="flint-focus-inset flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors duration-150 hover:bg-hover"
                    >
                      <Icon className="mt-0.5 size-3.5 shrink-0 text-faint" />
                      <span className="min-w-0 flex-1">
                        <span
                          className={cx(
                            "block truncate text-[12.5px]",
                            entry.retired ? "text-muted line-through" : "text-ink",
                          )}
                        >
                          {compactHostPaths(entry.title)}
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-[11px] text-faint">
                          {entry.subtitle}
                        </span>
                      </span>
                      {entry.badge ? (
                        <Pill tone={entry.tone ?? "neutral"} mono className="mt-0.5 shrink-0">
                          {entry.badge}
                        </Pill>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>

          <Drawer
            open={activeEntry !== null}
            onClose={() => setSelectedKey(null)}
            title={activeEntry?.title ?? ""}
            widthClass="max-w-3xl"
          >
            {activeEntry?.relPath ? (
              <div>
                <div className="flex items-center gap-2 border-b border-line px-5 py-2.5">
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted">
                    {activeEntry.relPath}
                  </span>
                  {activeEntry.badge ? (
                    <Pill tone={activeEntry.tone ?? "neutral"} mono className="shrink-0">
                      {activeEntry.badge}
                    </Pill>
                  ) : null}
                </div>
                {activeEntry.retiredNotice ? (
                  <div className="border-b border-line bg-warn-tint px-5 py-2 text-[12px] text-warn">
                    {activeEntry.retiredNotice}
                  </div>
                ) : null}
                <FileViewer runId={detail.summary.runId} relPath={activeEntry.relPath} />
              </div>
            ) : null}
          </Drawer>
        </>
      )}
    </div>
  );
}
