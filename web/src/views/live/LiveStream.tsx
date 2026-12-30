import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Compass,
  Flag,
  FlaskConical,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Scale,
  Search,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { AnchorList } from "../../components/AnchorList";
import { MarkdownView } from "../../components/MarkdownView";
import {
  AgentStatusPill,
  EmptyState,
  ErrorNotice,
  IconButton,
  LeadStatePill,
  Skeleton,
  cx,
} from "../../components/ui/primitives";
import { api } from "../../lib/api";
import { ROLE_LABELS, agentDisplayTitle } from "../../lib/derive";
import { errorMessage, isAbortError, scrubHostPaths } from "../../lib/errors";
import {
  agentTokenTotal,
  baseName,
  formatAgentRuntime,
  formatTime,
  formatTokens,
  formatUsd,
  isAgentActive,
} from "../../lib/format";
import { compactHostPaths } from "../../lib/paths";
import { t, useI18n } from "../../lib/i18n";
import type { StreamItem } from "../../lib/store";
import { useMediaQuery } from "../../lib/useMediaQuery";
import { useNow } from "../../lib/useNow";
import type { AgentTraceItem } from "../../types/contract";
import type { AgentAction, AgentTaskRecord, RoleName } from "../../types/domain";

function actionLabel(kind: AgentAction["kind"], translate: typeof t = t): string {
  return translate(`live.stream.action.${kind}` as const);
}

const SUMMARY_FIELDS = [
  "command",
  "cmd",
  "script",
  "path",
  "filePath",
  "file",
  "pattern",
  "query",
  "regex",
  "title",
  "brief",
  "prompt",
];

const PATH_TOOLS = /^(read|write|edit|find|glob|ls|view)$/;

type ToolArgs = Record<string, unknown>;

/** `argsPreview` is server-truncated, so parsing is best-effort and never throws. */
function parseArgs(preview: string): ToolArgs | null {
  const trimmed = preview.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as ToolArgs;
    return null;
  } catch {
    return null;
  }
}

function readField(args: ToolArgs, names: string[]): string | null {
  for (const name of names) {
    const value = args[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function roleLabelOf(value: string | null): string | null {
  const role = (["lead", "investigator", "adversary", "verifier"] as RoleName[]).find(
    (item) => item === value,
  );
  return role ? ROLE_LABELS[role] : null;
}

/** Decode JSON string escapes; truncated previews have no closing quote, so this is fragment-safe. */
function unescapeFragment(value: string, keepNewlines = false): string {
  return value.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (match, code: string) => {
    if (code.startsWith("u")) return String.fromCharCode(Number.parseInt(code.slice(1), 16));
    if (code === "n" || code === "r") return keepNewlines ? "\n" : " ";
    if (code === "t") return keepNewlines ? "\t" : " ";
    if (code === '"' || code === "\\" || code === "/") return code;
    return match;
  });
}

/** Regex salvage for truncated JSON: pull the first meaningful field, terminated or not. */
function salvageEntry(preview: string): { name: string; raw: string } | null {
  for (const name of SUMMARY_FIELDS) {
    const match = new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(preview);
    const raw = match?.[1]?.replace(/…\s*$/, "") ?? "";
    if (raw.trim()) return { name, raw };
  }
  return null;
}

function salvageField(preview: string): string | null {
  const entry = salvageEntry(preview);
  if (!entry) return null;
  const value = unescapeFragment(entry.raw).trim();
  return value || null;
}

function summarizeToolArgs(toolName: string, preview: string): string {
  if (!preview.trim()) return "";
  const args = parseArgs(preview);
  const tool = toolName.toLowerCase();

  if (!args) return salvageField(preview) ?? preview.replace(/\s+/g, " ").trim();

  if (tool === "bash" || tool === "shell" || tool === "exec") {
    return readField(args, ["command", "cmd", "script"]) ?? salvageField(preview) ?? "";
  }

  if (tool === "spawn_agent") {
    const role = roleLabelOf(readField(args, ["role"]));
    const title = readField(args, ["title", "brief"]);
    if (role && title) return `[${role}] ${title}`;
    return title ?? role ?? salvageField(preview) ?? "";
  }

  if (tool === "read" || tool === "write" || tool === "edit") {
    return readField(args, ["path", "filePath", "file", "target"]) ?? salvageField(preview) ?? "";
  }

  if (tool === "grep" || tool === "search") {
    return readField(args, ["pattern", "query", "regex"]) ?? salvageField(preview) ?? "";
  }

  if (tool === "find" || tool === "glob" || tool === "ls") {
    return readField(args, ["pattern", "glob", "path"]) ?? salvageField(preview) ?? "";
  }

  return readField(args, SUMMARY_FIELDS) ?? salvageField(preview) ?? "";
}

function formatArgs(preview: string): string {
  const args = parseArgs(preview);
  if (args) return JSON.stringify(args, null, 2);
  const entry = salvageEntry(preview);
  if (!entry) return preview;
  const truncated = preview.trimEnd().endsWith("…");
  const value = unescapeFragment(entry.raw, true).trim();
  return `${entry.name}\n${value}${truncated ? " …" : ""}`;
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** `read session.ts` / `grep daemon.manage` / `bash poc.sh` — never a full path. */
function toolLeafLabel(toolName: string, argsPreview: string): string {
  const summary = compactHostPaths(summarizeToolArgs(toolName, argsPreview));
  const pathLike = PATH_TOOLS.test(toolName.toLowerCase()) && !summary.includes(" ");
  return truncate(`${toolName} ${pathLike ? baseName(summary) : summary}`.trim(), 34);
}

/* --------------------------------- model --------------------------------- */

interface ItemBase {
  key: string;
  turnIndex: number;
  ts?: string;
}

type InspectorItem =
  | (ItemBase & { kind: "thinking"; text: string })
  | (ItemBase & { kind: "text"; text: string })
  | (ItemBase & {
      kind: "tool";
      toolName: string;
      argsPreview: string;
      resultPreview?: string;
      isError?: boolean;
      done: boolean;
    })
  | (ItemBase & {
      kind: "milestone";
      title: string;
      detail?: string;
      anchors?: string[];
      relPath?: string;
      isError?: boolean;
    });

function fromTrace(item: AgentTraceItem): InspectorItem {
  const base: ItemBase = { key: `trace:${item.id}`, turnIndex: item.turnIndex, ts: item.ts };
  switch (item.kind) {
    case "thinking":
      return { ...base, kind: "thinking", text: item.text ?? "" };
    case "text":
      return { ...base, kind: "text", text: item.text ?? "" };
    case "tool":
      return {
        ...base,
        kind: "tool",
        toolName: item.toolName ?? "",
        argsPreview: item.argsPreview ?? "",
        resultPreview: item.resultPreview,
        isError: item.isError,
        done: item.done === true,
      };
    default:
      return {
        ...base,
        kind: "milestone",
        title: item.title ?? "",
        detail: item.detail,
        anchors: item.anchors,
        relPath: item.relPath,
        isError: item.isError,
      };
  }
}

function fromLive(item: StreamItem, turnIndex: number): InspectorItem {
  const base: ItemBase = { key: `live:${item.id}`, turnIndex };
  if (item.kind === "tool") {
    return {
      ...base,
      ts: item.ts,
      kind: "tool",
      toolName: item.toolName,
      argsPreview: item.argsPreview,
      resultPreview: item.resultPreview,
      isError: item.isError,
      done: item.done,
    };
  }
  return { ...base, kind: item.kind, text: item.text };
}

type FilterId = "all" | "tool" | "artifact" | "error";

const FILTER_IDS: readonly FilterId[] = ["all", "tool", "artifact", "error"];

function matchesFilter(item: InspectorItem, filter: FilterId): boolean {
  if (filter === "all") return true;
  if (filter === "tool") return item.kind === "tool";
  if (filter === "artifact") return item.kind === "milestone";
  return "isError" in item && item.isError === true;
}

function leafLabel(item: InspectorItem, translate: typeof t = t): string {
  switch (item.kind) {
    case "thinking":
      return translate("live.stream.leafThinking", { preview: truncate(item.text, 26) });
    case "text":
      return translate("live.stream.leafReply", { preview: truncate(item.text, 26) });
    case "tool":
      return toolLeafLabel(item.toolName, item.argsPreview);
    default:
      return truncate(item.title, 30);
  }
}

function LeafMarker({ item }: { item: InspectorItem }) {
  if (item.kind === "tool") {
    if (!item.done) return <Loader2 className="size-3 shrink-0 animate-spin text-muted" />;
    return item.isError ? (
      <AlertCircle className="size-3 shrink-0 text-danger" />
    ) : (
      <Check className="size-3 shrink-0 text-ok" />
    );
  }
  if (item.kind === "milestone") {
    return (
      <span
        aria-hidden="true"
        className={cx("size-1.5 shrink-0 rounded-full", item.isError ? "bg-danger" : "bg-info")}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cx("size-1.5 shrink-0 rounded-full", item.kind === "thinking" ? "bg-faint" : "bg-muted")}
    />
  );
}

/* ---------------------------------- rows ---------------------------------- */

function ThinkingRow({
  text,
  open,
  onToggle,
}: {
  text: string;
  open: boolean;
  onToggle: () => void;
}) {
  const { t: translate } = useI18n();
  const safe = compactHostPaths(text);
  const firstLine = safe.replace(/\s+/g, " ").trim();

  return (
    <div className="rounded-lg border border-transparent transition-colors duration-150 hover:border-line">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flint-focus-inset flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors duration-150 hover:bg-hover"
      >
        <ChevronRight
          className={cx("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")}
        />
        <span className="shrink-0 text-[11.5px] font-medium text-faint">
          {translate("live.stream.thinking")}
        </span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-faint">{firstLine}</span>
      </button>
      {open ? (
        <div className="border-t border-line px-3 py-2">
          <p className="text-[12px] leading-relaxed break-words whitespace-pre-wrap text-muted">{safe}</p>
        </div>
      ) : null}
    </div>
  );
}

function ToolCard({
  item,
  open,
  onToggle,
}: {
  item: Extract<InspectorItem, { kind: "tool" }>;
  open: boolean;
  onToggle: () => void;
}) {
  const { t: translate } = useI18n();
  const summary = compactHostPaths(summarizeToolArgs(item.toolName, item.argsPreview));
  const formattedArgs = compactHostPaths(formatArgs(item.argsPreview));

  return (
    <div
      className={cx(
        "overflow-hidden rounded-lg border bg-elevated",
        item.isError ? "border-danger/25" : "border-line",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flint-focus-inset flex w-full items-center gap-2 px-2.5 py-2 text-left transition-colors duration-150 hover:bg-hover"
      >
        <ChevronRight
          className={cx("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")}
        />
        <Wrench className={cx("size-3 shrink-0", item.isError ? "text-danger" : "text-faint")} />
        <span className="shrink-0 font-mono text-[12px] text-ink">{item.toolName}</span>
        {item.done ? (
          item.isError ? (
            <AlertCircle className="size-3.5 shrink-0 text-danger" />
          ) : (
            <Check className="size-3.5 shrink-0 text-ok" />
          )
        ) : (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-muted" />
        )}
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted">{summary}</span>
        {item.ts ? (
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-faint">{formatTime(item.ts)}</span>
        ) : null}
      </button>

      {open ? (
        <div className="space-y-2 border-t border-line px-2.5 py-2">
          {item.argsPreview ? (
            <div>
              <p className="mb-1 text-[11px] text-faint">{translate("live.stream.toolArgs")}</p>
              <pre className="max-h-56 overflow-auto rounded-md bg-subtle px-2 py-1.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-muted">
                {formattedArgs}
              </pre>
            </div>
          ) : (
            <p className="text-[11.5px] text-faint">{translate("live.stream.noArgsPreview")}</p>
          )}
          {item.resultPreview ? (
            <div>
              <p className="mb-1 text-[11px] text-faint">{translate("live.stream.toolResult")}</p>
              <pre
                className={cx(
                  "max-h-56 overflow-auto rounded-md bg-subtle px-2 py-1.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words",
                  item.isError ? "text-danger" : "text-muted",
                )}
              >
                {compactHostPaths(item.resultPreview)}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function MilestoneRow({ item }: { item: Extract<InspectorItem, { kind: "milestone" }> }) {
  return (
    <div
      className={cx(
        "rounded-lg border px-3 py-2",
        item.isError ? "border-danger/25 bg-danger-tint" : "border-line bg-subtle",
      )}
    >
      <div className="flex items-center gap-2">
        <Flag className={cx("size-3.5 shrink-0", item.isError ? "text-danger" : "text-faint")} />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
          {compactHostPaths(item.title)}
        </span>
        {item.ts ? (
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-faint">{formatTime(item.ts)}</span>
        ) : null}
      </div>
      {item.detail ? (
        <p className="mt-1 line-clamp-3 text-[12px] leading-relaxed break-words whitespace-pre-wrap text-muted">
          {compactHostPaths(item.detail)}
        </p>
      ) : null}
      {item.anchors && item.anchors.length > 0 ? (
        <div className="mt-1.5">
          <AnchorList anchors={item.anchors} max={6} />
        </div>
      ) : null}
      {item.relPath ? (
        <p className="mt-1 truncate font-mono text-[11px] text-faint">{compactHostPaths(item.relPath)}</p>
      ) : null}
    </div>
  );
}

/* --------------------------------- view ---------------------------------- */

const ROLE_ICON: Record<RoleName, LucideIcon> = {
  lead: Compass,
  investigator: Search,
  adversary: Scale,
  provisioner: Box,
  verifier: FlaskConical,
};

export function LiveStream({
  agent,
  runId,
  live,
  items,
}: {
  agent: AgentTaskRecord;
  runId: string;
  live: boolean;
  items: StreamItem[];
}) {
  const { t: translate } = useI18n();
  const wide = useMediaQuery("(min-width: 1100px)");
  const [treeOpen, setTreeOpen] = useState(true);
  const autoCollapsed = useRef(false);
  const [filter, setFilter] = useState<FilterId>("all");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>({});
  const [collapsedTurns, setCollapsedTurns] = useState<Record<number, boolean>>({});
  const [briefOpen, setBriefOpen] = useState(false);
  const [token, setToken] = useState(0);
  const [trace, setTrace] = useState<{ items: AgentTraceItem[]; baseline: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pinned, setPinned] = useState(true);

  const scrollRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const jumpingUntilRef = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  useEffect(() => {
    if (wide || autoCollapsed.current) return;
    autoCollapsed.current = true;
    setTreeOpen(false);
  }, [wide]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setTrace(null);
    setActiveKey(null);
    setOpenOverrides({});
    setCollapsedTurns({});
    setBriefOpen(false);
    api
      .getAgentTrace(runId, agent.agentId, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setTrace({ items: response.items, baseline: itemsRef.current.length });
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause));
        setLoading(false);
      });
    return () => controller.abort();
  }, [runId, agent.agentId, token]);

  const merged = useMemo<InspectorItem[]>(() => {
    if (!trace) return items.map((item) => fromLive(item, 1));
    const base = trace.items.map(fromTrace);
    if (!live) return base;
    const lastTurn = base.length > 0 ? base[base.length - 1].turnIndex : 1;
    return [...base, ...items.slice(trace.baseline).map((item) => fromLive(item, lastTurn))];
  }, [trace, items, live]);

  const visible = useMemo(
    () => merged.filter((item) => matchesFilter(item, filter)),
    [merged, filter],
  );

  const turns = useMemo(() => {
    const map = new Map<number, InspectorItem[]>();
    for (const item of visible) {
      const list = map.get(item.turnIndex);
      if (list) list.push(item);
      else map.set(item.turnIndex, [item]);
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]);
  }, [visible]);

  const jumpTo = useCallback((key: string) => {
    jumpingUntilRef.current = Date.now() + 1000;
    setPinned(false);
    setActiveKey(key);
    setFlashKey(key);
    setOpenOverrides((current) => (current[key] === true ? current : { ...current, [key]: true }));
    window.requestAnimationFrame(() => {
      const container = scrollRef.current;
      const element = rowRefs.current.get(key);
      if (!container || !element) return;
      const cRect = container.getBoundingClientRect();
      const eRect = element.getBoundingClientRect();
      const targetTop = container.scrollTop + (eRect.top - cRect.top) - 24;
      container.scrollTo({ top: Math.max(0, targetTop), behavior: "instant" });
    });
    window.setTimeout(() => setFlashKey((current) => (current === key ? null : current)), 1400);
  }, []);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !pinned) return;
    element.scrollTop = element.scrollHeight;
  }, [visible.length, pinned]);

  const onScroll = () => {
    if (Date.now() < jumpingUntilRef.current) return;
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    setPinned(distance < 48);
  };

  const jumpToLatest = () => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    setPinned(true);
  };

  const Icon = ROLE_ICON[agent.role];
  const tokens = agentTokenTotal(agent);
  const now = useNow(isAgentActive(agent));
  const fallback = agent.recentActions ?? [];
  const runtime = formatAgentRuntime(agent, now);
  const hasBrief = Boolean(agent.brief && !(agent.role === "lead" && /^Audit\s+/i.test(agent.brief)));
  const allTurnsCollapsed = turns.length > 0 && turns.every(([turn]) => collapsedTurns[turn] === true);
  const toggleAllTurns = () => {
    if (allTurnsCollapsed) {
      setCollapsedTurns({});
      return;
    }
    const next: Record<number, boolean> = {};
    for (const [turn] of turns) next[turn] = true;
    setCollapsedTurns(next);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4">
        {!treeOpen ? (
          <IconButton
            label={translate("live.stream.expandNav")}
            size="sm"
            onClick={() => setTreeOpen(true)}
          >
            <PanelLeftOpen className="size-3.5" />
          </IconButton>
        ) : null}
        <Icon className="size-4 shrink-0 text-faint" />
        <span className="min-w-0 truncate text-[13px] font-medium text-ink">
          {compactHostPaths(agentDisplayTitle(agent))}
        </span>
        <span className="shrink-0">
          {agent.role === "lead" ? (
            <LeadStatePill state={agent.workState ?? "working"} />
          ) : (
            <AgentStatusPill status={agent.status} />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-faint" title={agent.model}>
          {agent.model || agent.provider || "—"}
        </span>
        {runtime !== "—" ? (
          <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-faint">{runtime}</span>
        ) : null}
        {agent.turns > 0 ? (
          <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-faint">
            {translate(agent.turns === 1 ? "live.turnSingular" : "live.turnPlural", {
              count: agent.turns,
            })}
          </span>
        ) : null}
        {tokens > 0 ? (
          <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-faint">
            {formatTokens(tokens)} tok
          </span>
        ) : null}
        {agent.costUsd > 0 ? (
          <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-ink">
            {formatUsd(agent.costUsd)}
          </span>
        ) : null}
      </div>

      <div className="flex min-h-0 flex-1">
        {treeOpen ? (
          <aside className="flex w-[236px] shrink-0 flex-col border-r border-line">
            <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2.5">
              <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-muted">
                {translate("live.stream.navTitle")}
              </span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-faint">{visible.length}</span>
              {turns.length > 0 ? (
                <IconButton
                  label={
                    allTurnsCollapsed
                      ? translate("live.stream.expandAllTurns")
                      : translate("live.stream.collapseAllTurns")
                  }
                  size="sm"
                  onClick={toggleAllTurns}
                >
                  {allTurnsCollapsed ? (
                    <ChevronsUpDown className="size-3.5" />
                  ) : (
                    <ChevronsDownUp className="size-3.5" />
                  )}
                </IconButton>
              ) : null}
              <IconButton
                label={translate("live.stream.collapseNav")}
                size="sm"
                onClick={() => setTreeOpen(false)}
              >
                <PanelLeftClose className="size-3.5" />
              </IconButton>
            </div>

            <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5">
              {FILTER_IDS.map((chipId) => {
                const active = chipId === filter;
                return (
                  <button
                    key={chipId}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter(chipId)}
                    className={cx(
                      "flint-focus h-6 rounded-full px-2 text-[11.5px] whitespace-nowrap transition-[background-color,color] duration-150",
                      active ? "bg-active font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
                    )}
                  >
                    {translate(`live.stream.filter.${chipId}` as const)}
                  </button>
                );
              })}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {turns.length === 0 ? (
                <p className="px-2 py-6 text-center text-[12px] text-faint">
                  {translate("live.stream.noMatchingSteps")}
                </p>
              ) : (
                turns.map(([turn, list]) => {
                  const collapsed = collapsedTurns[turn] === true;
                  return (
                    <div key={turn} className="mb-1">
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        onClick={() =>
                          setCollapsedTurns((current) => ({ ...current, [turn]: !current[turn] }))
                        }
                        className="flint-focus-inset flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11.5px] text-faint transition-colors duration-150 hover:bg-hover hover:text-ink"
                      >
                        {collapsed ? (
                          <ChevronRight className="size-3 shrink-0" />
                        ) : (
                          <ChevronDown className="size-3 shrink-0" />
                        )}
                        <span className="min-w-0 flex-1 truncate">
                          {translate("live.stream.turnHeading", { turn })}
                        </span>
                        <span className="shrink-0 font-mono text-[11px] tabular-nums">{list.length}</span>
                      </button>

                      {collapsed ? null : (
                        <ul className="space-y-0.5 pl-3">
                          {list.map((item) => (
                            <li key={item.key}>
                              <button
                                type="button"
                                aria-current={activeKey === item.key ? "true" : undefined}
                                onClick={() => jumpTo(item.key)}
                                className={cx(
                                  "flint-focus-inset flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11.5px] transition-colors duration-150",
                                  activeKey === item.key
                                    ? "bg-active text-ink"
                                    : "text-muted hover:bg-hover hover:text-ink",
                                )}
                              >
                                <LeafMarker item={item} />
                                <span className="min-w-0 flex-1 truncate">{leafLabel(item, translate)}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        ) : null}

        <div className="relative min-w-0 min-h-0 flex-1">
          <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-y-auto overflow-x-hidden px-5 py-4">
            {agent.role !== "lead" && agent.status === "cancelled" && agent.error ? (
              <div className="mb-3 rounded-lg border border-line bg-subtle px-3 py-2 text-[12px] leading-relaxed text-muted">
                <span className="font-medium text-ink">{translate("live.cancelledByLead")}</span>
                <span className="mx-1.5 text-faint">·</span>
                <span>{scrubHostPaths(agent.error)}</span>
              </div>
            ) : null}

            {agent.role !== "lead" && agent.status === "failed" && agent.error ? (
              <div className="mb-3 rounded-lg border border-danger/25 bg-danger-tint px-3 py-2 text-[12px] leading-relaxed text-danger">
                {scrubHostPaths(agent.error)}
              </div>
            ) : null}

            {hasBrief ? (
              <div className="mb-3 rounded-lg border border-line bg-subtle">
                <button
                  type="button"
                  aria-expanded={briefOpen}
                  onClick={() => setBriefOpen((current) => !current)}
                  className="flint-focus-inset flex w-full items-center gap-1.5 px-3 py-2 text-left text-[12px] text-muted transition-colors duration-150 hover:text-ink"
                >
                  <ChevronRight
                    className={cx("size-3.5 shrink-0 text-faint transition-transform duration-150", briefOpen && "rotate-90")}
                  />
                  <span className="shrink-0 font-medium text-ink">{translate("live.stream.taskBrief")}</span>
                  {!briefOpen ? (
                    <span className="min-w-0 flex-1 truncate text-faint">{compactHostPaths(agent.brief)}</span>
                  ) : null}
                </button>
                {briefOpen ? (
                  <p className="border-t border-line px-3 py-2.5 text-[12.5px] leading-relaxed break-words whitespace-pre-wrap text-muted">
                    {compactHostPaths(agent.brief)}
                  </p>
                ) : null}
              </div>
            ) : null}

            {error ? (
              <ErrorNotice message={error} onRetry={() => setToken((current) => current + 1)} />
            ) : loading && visible.length === 0 ? (
              <div className="space-y-2">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-9 w-full" />
                <Skeleton className="h-9 w-full" />
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-9 w-full" />
              </div>
            ) : visible.length === 0 ? (
              fallback.length > 0 ? (
                <div>
                  <p className="mb-2 text-[12px] text-faint">{translate("live.stream.fallbackNotice")}</p>
                  <ol>
                    {fallback.map((action, index) => (
                      <li
                        key={`${action.ts}:${index}`}
                        className="flex items-start gap-2.5 border-b border-line py-2 last:border-b-0"
                      >
                        <span className="mt-0.5 w-[62px] shrink-0 font-mono text-[11px] tabular-nums text-faint">
                          {formatTime(action.ts)}
                        </span>
                        <span className="shrink-0 rounded-full bg-hover px-2 text-[11.5px] leading-5 text-muted">
                          {actionLabel(action.kind, translate)}
                        </span>
                        <span className="min-w-0 flex-1 break-words font-mono text-[11.5px] leading-relaxed text-muted">
                          {compactHostPaths(action.detail)}
                        </span>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : (
                <EmptyState
                  title={translate("live.stream.emptyTitle")}
                  description={translate("live.stream.emptyDesc")}
                />
              )
            ) : (
              <div className="space-y-2">
                {turns.map(([turn, list]) => (
                  <div key={turn} className="space-y-2">
                    {turns.length > 1 ? (
                      <p className="pt-1 text-[11px] text-faint">
                        {translate("live.stream.turnHeading", { turn })}
                      </p>
                    ) : null}
                    {list.map((item) => (
                      <div
                        key={item.key}
                        ref={(element) => {
                          if (element) rowRefs.current.set(item.key, element);
                          else rowRefs.current.delete(item.key);
                        }}
                        className={cx(
                          "rounded-lg transition-shadow duration-300",
                          flashKey === item.key && "ring-1 ring-info/40",
                        )}
                      >
                        {item.kind === "thinking" ? (
                          <ThinkingRow
                            text={item.text}
                            open={openOverrides[item.key] === true}
                            onToggle={() =>
                              setOpenOverrides((current) => ({
                                ...current,
                                [item.key]: !(current[item.key] === true),
                              }))
                            }
                          />
                        ) : item.kind === "text" ? (
                          <MarkdownView
                            content={compactHostPaths(item.text)}
                            className="flint-prose-compact"
                          />
                        ) : item.kind === "tool" ? (
                          <ToolCard
                            item={item}
                            open={openOverrides[item.key] ?? (!item.done || Boolean(item.isError))}
                            onToggle={() =>
                              setOpenOverrides((current) => ({
                                ...current,
                                [item.key]: !(current[item.key] ?? (!item.done || Boolean(item.isError))),
                              }))
                            }
                          />
                        ) : (
                          <MilestoneRow item={item} />
                        )}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>

          {!pinned && visible.length > 0 ? (
            <button
              type="button"
              onClick={jumpToLatest}
              className="flint-focus absolute right-4 bottom-4 inline-flex items-center gap-1.5 rounded-full border border-line bg-elevated px-3 py-1.5 text-[12px] text-ink shadow-pop transition-colors duration-150 hover:bg-hover"
            >
              <ArrowDown className="size-3.5" />
              {translate("live.jumpToLatest")}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
