import { parseAnchor } from "../lib/anchors";
import { AnchorChip } from "./AnchorChip";

/** Renders agent-cited anchors as copyable `file:line` chips; unparsable ones stay verbatim. */
export function AnchorList({ anchors, max = 8 }: { anchors: string[] | undefined; max?: number }) {
  if (!anchors || anchors.length === 0) return null;
  const shown = anchors.slice(0, max);
  const rest = anchors.length - shown.length;

  return (
    <div className="flex flex-wrap items-center gap-1">
      {shown.map((anchor) => {
        const parsed = parseAnchor(anchor);
        return parsed ? (
          <AnchorChip key={anchor} path={parsed.path} line={parsed.line} endLine={parsed.endLine} />
        ) : (
          <span
            key={anchor}
            className="inline-flex max-w-full items-center rounded-md bg-hover px-1.5 py-0.5 font-mono text-[11.5px] leading-none text-faint"
          >
            <span className="truncate">{anchor}</span>
          </span>
        );
      })}
      {rest > 0 ? (
        <span className="px-1 font-mono text-[11px] tabular-nums text-faint">+{rest}</span>
      ) : null}
    </div>
  );
}
