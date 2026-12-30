import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { LiveDot, cx } from "./primitives";

export type PopoverDot = "ok" | "warn" | "danger" | "info" | "faint";

export interface PopoverItem {
  id: string;
  label: string;
  /** Right-aligned secondary text, e.g. a count or a latency. */
  hint?: string;
  description?: string;
  icon?: ReactNode;
  dot?: PopoverDot;
  dotPulse?: boolean;
  mono?: boolean;
  selected?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface PopoverGroup {
  id: string;
  label?: string;
  items: PopoverItem[];
}

export interface PopoverTriggerArgs {
  ref: RefObject<HTMLButtonElement | null>;
  open: boolean;
  toggle: () => void;
}

export interface PopoverMenuProps {
  label: string;
  groups: PopoverGroup[];
  children: (args: PopoverTriggerArgs) => ReactNode;
  width?: number;
  align?: "start" | "end";
  side?: "top" | "bottom";
  /** The search field only appears once the menu holds more items than this. */
  searchThreshold?: number;
  searchPlaceholder?: string;
  emptyLabel?: string;
  footer?: ReactNode | ((close: () => void) => ReactNode);
  className?: string;
}

const MARGIN = 8;
const GAP = 6;
const MIN_HEIGHT = 168;
const MAX_HEIGHT = 384;
const EXIT_MS = 150;

const DOT_TONE: Record<PopoverDot, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  danger: "bg-danger",
  info: "bg-info",
  faint: "bg-faint",
};

export function PopoverMenu({
  label,
  groups,
  children,
  width,
  align = "start",
  side = "bottom",
  searchThreshold = 8,
  searchPlaceholder,
  emptyLabel,
  footer,
  className,
}: PopoverMenuProps) {
  const { t } = useI18n();
  const resolvedSearchPlaceholder = searchPlaceholder ?? t("ui.menu.searchPlaceholder");
  const resolvedEmptyLabel = emptyLabel ?? t("ui.menu.empty");
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [entered, setEntered] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);

  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  const total = useMemo(() => groups.reduce((sum, group) => sum + group.items.length, 0), [groups]);
  const searchable = total > searchThreshold;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return groups;
    return groups
      .map((group) => ({
        ...group,
        items: group.items.filter((item) =>
          `${item.label} ${item.hint ?? ""} ${item.description ?? ""}`.toLowerCase().includes(needle),
        ),
      }))
      .filter((group) => group.items.length > 0);
  }, [groups, query]);

  const flat = useMemo(() => filtered.flatMap((group) => group.items), [filtered]);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) anchorRef.current?.focus();
  }, []);

  const toggle = useCallback(() => setOpen((current) => !current), []);

  const position = useCallback(() => {
    const anchor = anchorRef.current;
    const panel = panelRef.current;
    if (!anchor || !panel) return;

    const rect = anchor.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    const panelWidth = Math.min(width ?? Math.max(rect.width, 220), viewportWidth - MARGIN * 2);
    panel.style.width = `${Math.round(panelWidth)}px`;

    const below = viewportHeight - rect.bottom - MARGIN - GAP;
    const above = rect.top - MARGIN - GAP;
    const placeTop =
      side === "top" ? above >= MIN_HEIGHT || above > below : below < MIN_HEIGHT && above > below;
    const room = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, placeTop ? above : below));
    panel.style.maxHeight = `${Math.round(room)}px`;

    const panelHeight = panel.getBoundingClientRect().height;
    const top = placeTop
      ? Math.max(MARGIN, rect.top - GAP - panelHeight)
      : Math.min(rect.bottom + GAP, viewportHeight - MARGIN - panelHeight);
    const left = align === "end" ? rect.right - panelWidth : rect.left;

    panel.style.left = `${Math.round(Math.min(Math.max(MARGIN, left), viewportWidth - MARGIN - panelWidth))}px`;
    panel.style.top = `${Math.round(Math.max(MARGIN, top))}px`;
    panel.style.setProperty(
      "--flint-popover-origin",
      `${align === "end" ? "right" : "left"} ${placeTop ? "bottom" : "top"}`,
    );
  }, [align, side, width]);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setQuery("");
      const selectedIndex = groupsRef.current
        .flatMap((group) => group.items)
        .findIndex((item) => item.selected);
      setCursor(selectedIndex > 0 ? selectedIndex : 0);
      let outer = 0;
      let inner = 0;
      outer = window.requestAnimationFrame(() => {
        inner = window.requestAnimationFrame(() => setEntered(true));
      });
      return () => {
        window.cancelAnimationFrame(outer);
        window.cancelAnimationFrame(inner);
      };
    }
    setEntered(false);
    const timer = window.setTimeout(() => setMounted(false), EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open]);

  useLayoutEffect(() => {
    if (!mounted) return;
    position();
  }, [mounted, position, flat.length, query]);

  useEffect(() => {
    if (!mounted) return;
    const reposition = () => position();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [mounted, position]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, close]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      // Free-form fields inside the panel (footer inputs) keep their own keys.
      const foreignField =
        target instanceof HTMLElement &&
        target !== searchRef.current &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.closest("form")) &&
        panelRef.current?.contains(target);
      if (foreignField) {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close(true);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }
      if (event.key === "Tab") {
        close(false);
        return;
      }
      if (flat.length === 0) return;

      const step = (delta: number) => {
        setCursor((current) => {
          let next = current;
          for (let attempt = 0; attempt < flat.length; attempt += 1) {
            next = (next + delta + flat.length) % flat.length;
            if (!flat[next]?.disabled) return next;
          }
          return current;
        });
      };

      if (event.key === "ArrowDown") {
        event.preventDefault();
        step(1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        step(-1);
      } else if (event.key === "Home") {
        event.preventDefault();
        setCursor(0);
      } else if (event.key === "End") {
        event.preventDefault();
        setCursor(flat.length - 1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        const item = flat[cursor];
        if (item && !item.disabled) {
          item.onSelect();
          close(true);
        }
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, close, flat, cursor]);

  useEffect(() => {
    if (!open || !searchable) return;
    const frame = window.requestAnimationFrame(() => searchRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open, searchable]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[cursor]?.scrollIntoView({ block: "nearest" });
  }, [open, cursor]);

  return (
    <>
      {children({ ref: anchorRef, open, toggle })}
      {mounted
        ? createPortal(
            <div
              ref={panelRef}
              data-state={entered ? "open" : "closed"}
              style={{ left: 0, top: 0 }}
              className={cx(
                "flint-popover fixed z-[60] flex flex-col overflow-hidden rounded-xl border border-line bg-elevated shadow-pop",
                className,
              )}
            >
              {searchable ? (
                <div className="flex shrink-0 items-center gap-2 border-b border-line px-3">
                  <Search className="size-3.5 shrink-0 text-faint" />
                  <input
                    ref={searchRef}
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setCursor(0);
                    }}
                    placeholder={resolvedSearchPlaceholder}
                    aria-label={resolvedSearchPlaceholder}
                    className="h-9 w-full bg-transparent text-[13px] text-ink outline-none placeholder:text-faint"
                  />
                </div>
              ) : null}

              <div
                role="menu"
                aria-label={label}
                className="flint-scrollbar-none min-h-0 flex-1 overflow-y-auto p-1"
              >
                {filtered.length === 0 ? (
                  <p className="px-2.5 py-6 text-center text-[12.5px] text-faint">{resolvedEmptyLabel}</p>
                ) : null}

                {filtered.map((group) => (
                  <div key={group.id} className="mb-1 last:mb-0">
                    {group.label ? (
                      <p className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-faint">{group.label}</p>
                    ) : null}
                    {group.items.map((item) => {
                      const index = flat.indexOf(item);
                      return (
                        <button
                          key={item.id}
                          ref={(node) => {
                            itemRefs.current[index] = node;
                          }}
                          type="button"
                          role="menuitem"
                          disabled={item.disabled}
                          aria-current={item.selected ? "true" : undefined}
                          onMouseEnter={() => setCursor(index)}
                          onClick={() => {
                            item.onSelect();
                            close(true);
                          }}
                          className={cx(
                            "flint-focus-inset flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px]",
                            "transition-colors duration-150",
                            item.disabled
                              ? "cursor-not-allowed opacity-45"
                              : cursor === index
                                ? "bg-hover text-ink"
                                : "text-muted",
                          )}
                        >
                          {item.icon ? <span className="shrink-0 text-faint">{item.icon}</span> : null}
                          {item.dot ? (
                            item.dotPulse ? (
                              <LiveDot tone={item.dot === "faint" ? "neutral" : item.dot} pulse />
                            ) : (
                              <span
                                aria-hidden="true"
                                className={cx("size-1.5 shrink-0 rounded-full", DOT_TONE[item.dot])}
                              />
                            )
                          ) : null}
                          <span className="min-w-0 flex-1">
                            <span
                              className={cx(
                                "block truncate",
                                item.mono && "font-mono text-[12px]",
                                item.selected && "font-medium text-ink",
                              )}
                            >
                              {item.label}
                            </span>
                            {item.description ? (
                              <span className="mt-0.5 block truncate text-[11.5px] text-faint">
                                {item.description}
                              </span>
                            ) : null}
                          </span>
                          {item.hint ? (
                            <span className="shrink-0 font-mono text-[11px] tabular-nums text-faint">
                              {item.hint}
                            </span>
                          ) : null}
                          {item.selected ? (
                            <Check className="size-3.5 shrink-0 text-ink" />
                          ) : (
                            <span aria-hidden="true" className="size-3.5 shrink-0" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>

              {footer ? <div className="shrink-0 border-t border-line p-1">{typeof footer === "function" ? footer(() => close(true)) : footer}</div> : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/**
 * The single trigger grammar for every PopoverMenu: a 28px pill that reads as a
 * value, never as a native <select>.
 */
export function PopoverPill({
  triggerRef,
  open,
  onToggle,
  label,
  children,
  icon,
  mono,
  chevron = true,
  className,
}: {
  triggerRef: RefObject<HTMLButtonElement | null>;
  open: boolean;
  onToggle: () => void;
  label: string;
  children: ReactNode;
  icon?: ReactNode;
  mono?: boolean;
  chevron?: boolean;
  className?: string;
}) {
  return (
    <button
      ref={triggerRef}
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-haspopup="menu"
      aria-label={label}
      className={cx(
        "flint-focus inline-flex h-7 max-w-[240px] shrink-0 items-center gap-1.5 rounded-lg px-2 text-[12.5px] text-muted",
        "transition-colors duration-150 hover:bg-hover hover:text-ink",
        open && "bg-hover text-ink",
        className,
      )}
    >
      {icon ? <span className="shrink-0 text-faint">{icon}</span> : null}
      <span className={cx("min-w-0 truncate", mono && "font-mono text-[12px]")}>{children}</span>
      {chevron ? <ChevronDown className="size-3.5 shrink-0 text-faint" /> : null}
    </button>
  );
}
