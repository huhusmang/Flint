import { useI18n } from "../lib/i18n";
import { CopyButton, cx } from "./ui/primitives";

export function CodeBlock({
  code,
  language,
  maxHeightClass = "max-h-[420px]",
  className,
}: {
  code: string;
  language?: string;
  maxHeightClass?: string;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <div className={cx("overflow-hidden rounded-lg border border-line bg-subtle", className)}>
      <div className="flex h-7 items-center justify-between gap-2 border-b border-line px-2.5">
        <span className="truncate font-mono text-[11px] text-faint">{language || "text"}</span>
        <CopyButton value={code} label={t("action.copy")} />
      </div>
      <pre
        className={cx(
          "overflow-auto p-3 font-mono text-[12px] leading-relaxed text-ink",
          maxHeightClass,
        )}
      >
        <code>{code}</code>
      </pre>
    </div>
  );
}
