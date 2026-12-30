import { Download, FileText } from "lucide-react";
import { MarkdownView } from "../../components/MarkdownView";
import { Button, CopyButton, EmptyState } from "../../components/ui/primitives";
import { shortId } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import { compactHostPaths } from "../../lib/paths";

export function ReportPanel({
  markdown,
  runId,
  live,
}: {
  markdown: string;
  runId: string;
  live: boolean;
}) {
  const { t } = useI18n();
  const safe = compactHostPaths(markdown);

  const exportReport = () => {
    const blob = new Blob([safe], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `flint-report-${shortId(runId, 12)}.md`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  if (!markdown.trim()) {
    return (
      <EmptyState
        icon={<FileText className="size-6" />}
        title={live ? t("live.report.generating") : t("live.report.empty")}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center justify-end gap-1 border-b border-line px-4">
        <CopyButton value={safe} label={t("live.report.copyAll")} />
        <Button size="sm" variant="ghost" icon={<Download className="size-3.5" />} onClick={exportReport}>
          {t("live.report.export")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="px-6 py-5 2xl:px-8">
          <MarkdownView content={safe} />
        </div>
      </div>
    </div>
  );
}
