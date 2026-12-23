import { useCopy } from "../lib/useCopy";
import { cx } from "./ui/primitives";

/** `file:line` anchor chip — click to copy the exact anchor an agent cited. */
export function AnchorChip({
  path,
  line,
  endLine,
  className,
}: {
  path: string;
  line: number;
  endLine?: number;
  className?: string;
}) {
  const { copied, copy } = useCopy();
  const label = endLine ? `${path}:${line}-${endLine}` : `${path}:${line}`;
  return (
    <button
      type="button"
      onClick={() => copy(label)}
      aria-label={`复制锚点 ${label}`}
      title={copied ? "已复制锚点" : `复制锚点 ${label}`}
      className={cx(
        "flint-focus inline-flex max-w-full items-center rounded-md px-1.5 py-0.5 font-mono text-[11.5px] leading-none",
        "transition-[background-color,color] duration-150",
        copied ? "bg-ok-tint text-ok" : "bg-hover text-muted hover:text-ink",
        className,
      )}
    >
      <span className="truncate">{label}</span>
    </button>
  );
}
