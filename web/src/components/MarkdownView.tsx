import { Fragment, useMemo, type ReactNode } from "react";
import { useI18n } from "../lib/i18n";
import { AnchorChip } from "./AnchorChip";
import { CodeBlock } from "./CodeBlock";
import { cx } from "./ui/primitives";

/**
 * Dependency-free Markdown renderer for agent-authored blackboard prose.
 * Everything is built as React nodes — no raw HTML injection of any kind, so
 * untrusted `/repo` or `/audit` content can never inject markup or script.
 */

type Align = "left" | "center" | "right";

interface ListItemNode {
  text: string;
  depth: number;
}

type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "code"; language: string; code: string }
  | { kind: "list"; ordered: boolean; items: ListItemNode[] }
  | { kind: "quote"; text: string }
  | { kind: "table"; header: string[]; align: Align[]; rows: string[][] }
  | { kind: "rule" };

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const RULE_RE = /^\s*(\*{3,}|-{3,}|_{3,})\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const FENCE_RE = /^(\s*)(```+|~~~+)\s*([\w.+-]*)\s*$/;
const QUOTE_RE = /^\s*>\s?/;
const TABLE_DIVIDER_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const INLINE_SOURCE =
  "(`[^`\\n]+`)|(\\*\\*[^*\\n]+\\*\\*)|(__[^_\\n]+__)|(\\*[^*\\n]+\\*)|((?<![\\w])_[^_\\n]+_(?![\\w]))|(~~[^~\\n]+~~)|(\\[[^\\]\\n]+\\]\\([^)\\s]+\\))";

const ANCHOR_SOURCE =
  "(^|[\\s(\\[{<\"'`,=])((?:[\\w.@+-]+/)*[\\w.@+-]+\\.[A-Za-z0-9]{1,10}):(\\d+)(?:-(\\d+))?";

const ANCHOR_FULL_RE = /^((?:[\w.@+-]+\/)*[\w.@+-]+\.[A-Za-z0-9]{1,10}):(\d+)(?:-(\d+))?$/;

function matchListItem(line: string): { ordered: boolean; text: string; depth: number } | null {
  const match = LIST_RE.exec(line);
  if (!match) return null;
  const indent = match[1] ?? "";
  const marker = match[2] ?? "";
  return {
    ordered: /\d/.test(marker),
    depth: Math.min(3, Math.floor(indent.length / 2)),
    text: (match[3] ?? "").trim(),
  };
}

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function startsNewBlock(line: string): boolean {
  return (
    HEADING_RE.test(line) ||
    FENCE_RE.test(line) ||
    QUOTE_RE.test(line) ||
    RULE_RE.test(line) ||
    matchListItem(line) !== null
  );
}

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const markerChar = (fence[2] ?? "```")[0] ?? "`";
      const closing = new RegExp(`^\\s*${markerChar}{3,}\\s*$`);
      const body: string[] = [];
      index += 1;
      while (index < lines.length) {
        const current = lines[index] ?? "";
        if (closing.test(current)) {
          index += 1;
          break;
        }
        body.push(current);
        index += 1;
      }
      blocks.push({ kind: "code", language: fence[3] ?? "", code: body.join("\n") });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: (heading[1] ?? "#").length,
        text: (heading[2] ?? "").trim(),
      });
      index += 1;
      continue;
    }

    if (RULE_RE.test(line)) {
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }

    const divider = lines[index + 1];
    if (line.includes("|") && divider !== undefined && TABLE_DIVIDER_RE.test(divider)) {
      const header = splitRow(line);
      const align: Align[] = splitRow(divider).map((cell) =>
        cell.startsWith(":") && cell.endsWith(":")
          ? "center"
          : cell.endsWith(":")
            ? "right"
            : "left",
      );
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length) {
        const current = lines[index] ?? "";
        if (!current.trim() || !current.includes("|")) break;
        rows.push(splitRow(current));
        index += 1;
      }
      blocks.push({ kind: "table", header, align, rows });
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const body: string[] = [];
      while (index < lines.length && QUOTE_RE.test(lines[index] ?? "")) {
        body.push((lines[index] ?? "").replace(QUOTE_RE, ""));
        index += 1;
      }
      blocks.push({ kind: "quote", text: body.join("\n") });
      continue;
    }

    const firstItem = matchListItem(line);
    if (firstItem) {
      const items: ListItemNode[] = [];
      while (index < lines.length) {
        const current = lines[index] ?? "";
        const item = matchListItem(current);
        if (item) {
          items.push({ text: item.text, depth: item.depth });
          index += 1;
          continue;
        }
        const previous = items[items.length - 1];
        if (previous && current.trim() && /^\s{2,}/.test(current)) {
          items[items.length - 1] = { ...previous, text: `${previous.text} ${current.trim()}` };
          index += 1;
          continue;
        }
        break;
      }
      blocks.push({ kind: "list", ordered: firstItem.ordered, items });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? "";
      if (!current.trim() || startsNewBlock(current)) break;
      paragraph.push(current);
      index += 1;
    }
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
    else index += 1;
  }

  return blocks;
}

function parseAnchor(text: string): { path: string; line: number; endLine?: number } | null {
  const match = ANCHOR_FULL_RE.exec(text.trim());
  if (!match) return null;
  return {
    path: match[1] ?? "",
    line: Number(match[2]),
    endLine: match[3] ? Number(match[3]) : undefined,
  };
}

function renderTextWithAnchors(text: string, keyPrefix: string): ReactNode[] {
  const regex = new RegExp(ANCHOR_SOURCE, "g");
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let found = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const boundary = match[1] ?? "";
    const start = match.index;
    const leading = text.slice(lastIndex, start + boundary.length);
    if (leading) nodes.push(<Fragment key={`${keyPrefix}-a${found}`}>{leading}</Fragment>);
    nodes.push(
      <AnchorChip
        key={`${keyPrefix}-c${found}`}
        path={match[2] ?? ""}
        line={Number(match[3])}
        endLine={match[4] ? Number(match[4]) : undefined}
      />,
    );
    lastIndex = start + match[0].length;
    found += 1;
  }

  if (lastIndex < text.length) {
    nodes.push(<Fragment key={`${keyPrefix}-tail`}>{text.slice(lastIndex)}</Fragment>);
  }
  return nodes;
}

function safeHref(url: string): string | null {
  const trimmed = url.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  return null;
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const regex = new RegExp(INLINE_SOURCE, "g");
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let token = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(...renderTextWithAnchors(text.slice(lastIndex, match.index), `${keyPrefix}-t${token}`));
    }
    const raw = match[0];
    const key = `${keyPrefix}-i${token}`;

    if (raw.startsWith("`")) {
      const code = raw.slice(1, -1);
      const anchor = parseAnchor(code);
      nodes.push(
        anchor ? (
          <AnchorChip key={key} path={anchor.path} line={anchor.line} endLine={anchor.endLine} />
        ) : (
          <code
            key={key}
            className="rounded bg-hover px-1 py-0.5 font-mono text-[12px] text-ink"
          >
            {code}
          </code>
        ),
      );
    } else if (raw.startsWith("**") || raw.startsWith("__")) {
      nodes.push(
        <strong key={key} className="font-semibold text-ink">
          {renderInline(raw.slice(2, -2), key)}
        </strong>,
      );
    } else if (raw.startsWith("~~")) {
      nodes.push(
        <del key={key} className="text-muted">
          {renderInline(raw.slice(2, -2), key)}
        </del>,
      );
    } else if (raw.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(raw);
      const label = linkMatch?.[1] ?? raw;
      const href = linkMatch?.[2] ? safeHref(linkMatch[2]) : null;
      nodes.push(
        href ? (
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noreferrer noopener"
            className="flint-focus text-info underline decoration-line-hover underline-offset-2 hover:decoration-info"
          >
            {label}
          </a>
        ) : (
          <Fragment key={key}>{label}</Fragment>
        ),
      );
    } else {
      nodes.push(
        <em key={key} className="italic">
          {renderInline(raw.slice(1, -1), key)}
        </em>,
      );
    }

    lastIndex = match.index + raw.length;
    token += 1;
  }

  if (lastIndex < text.length) {
    nodes.push(...renderTextWithAnchors(text.slice(lastIndex), `${keyPrefix}-tail`));
  }
  return nodes;
}

const HEADING_CLASSES: Record<number, string> = {
  1: "mt-6 mb-2.5 text-[18px] font-semibold tracking-[-0.015em] text-ink",
  2: "mt-6 mb-2 text-[16px] font-semibold tracking-[-0.01em] text-ink",
  3: "mt-5 mb-1.5 text-[14.5px] font-semibold text-ink",
  4: "mt-4 mb-1.5 text-[13.5px] font-medium text-ink",
  5: "mt-4 mb-1 text-[12.5px] font-medium text-muted",
  6: "mt-3 mb-1 text-[12.5px] font-medium text-faint",
};

function renderBlock(block: Block, key: string): ReactNode {
  switch (block.kind) {
    case "heading": {
      const Tag = `h${Math.min(6, Math.max(1, block.level))}` as "h1";
      return (
        <Tag className={HEADING_CLASSES[block.level] ?? HEADING_CLASSES[3]}>
          {renderInline(block.text, key)}
        </Tag>
      );
    }
    case "paragraph":
      return (
        <p className="my-2.5 whitespace-pre-line leading-[1.7]">{renderInline(block.text, key)}</p>
      );
    case "code":
      return <CodeBlock code={block.code} language={block.language} className="my-3" />;
    case "quote":
      return (
        <blockquote className="my-3 border-l border-line-control pl-3.5 text-muted">
          {renderInline(block.text, key)}
        </blockquote>
      );
    case "rule":
      return <hr className="my-5 border-line" />;
    case "list":
      return (
        <ul className={cx("my-2 space-y-1 pl-4", block.ordered ? "list-decimal" : "list-disc")}>
          {block.items.map((item, itemIndex) => (
            <li
              key={`${key}-li${itemIndex}`}
              className="leading-relaxed"
              style={{ marginLeft: item.depth * 14 }}
            >
              {renderInline(item.text, `${key}-li${itemIndex}`)}
            </li>
          ))}
        </ul>
      );
    case "table": {
      const columns = Math.max(
        block.header.length,
        block.rows.reduce((max, row) => Math.max(max, row.length), 0),
      );
      return (
        <div className="my-3.5 overflow-x-auto rounded-lg border border-line">
          <table className="w-full border-collapse text-[12.5px]">
            <thead className="bg-subtle">
              <tr>
                {Array.from({ length: columns }, (_, column) => (
                  <th
                    key={`${key}-th${column}`}
                    className="border-b border-line px-3 py-2 font-medium text-muted"
                    style={{ textAlign: block.align[column] ?? "left" }}
                  >
                    {renderInline(block.header[column] ?? "", `${key}-th${column}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={`${key}-tr${rowIndex}`} className="border-b border-line last:border-b-0">
                  {Array.from({ length: columns }, (_, column) => (
                    <td
                      key={`${key}-td${rowIndex}-${column}`}
                      className="px-3 py-2 align-top"
                      style={{ textAlign: block.align[column] ?? "left" }}
                    >
                      {renderInline(row[column] ?? "", `${key}-td${rowIndex}-${column}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    default:
      return null;
  }
}

export function MarkdownView({
  content,
  className,
  emptyLabel,
}: {
  content: string;
  className?: string;
  emptyLabel?: string;
}) {
  const { t } = useI18n();
  const blocks = useMemo(() => parseBlocks(content), [content]);
  if (!content.trim()) return <p className="text-[12.5px] text-faint">{emptyLabel ?? t("md.empty")}</p>;
  return (
    <div className={cx("flint-prose", className)}>
      {blocks.map((block, index) => (
        <Fragment key={index}>{renderBlock(block, `b${index}`)}</Fragment>
      ))}
    </div>
  );
}
