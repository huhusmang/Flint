import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Search } from "lucide-react";
import { shortId } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { runProjectName } from "../lib/projectDisplay";
import { runStatusLabel } from "../lib/runMenu";
import { useApp } from "../lib/store";
import { useTheme } from "../lib/theme";
import { NAV_SHORTCUTS } from "./NavRail";
import { Kbd, cx } from "./ui/primitives";

interface CommandItem {
  id: string;
  label: string;
  hint?: string;
  /** Matched by the search field but never rendered. */
  keywords?: string;
  group: string;
  run: () => void;
}

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { state, actions } = useApp();
  const { locale, toggleLocale, t } = useI18n();
  const { toggle: toggleTheme } = useTheme();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const items = useMemo<CommandItem[]>(() => {
    const views: CommandItem[] = NAV_SHORTCUTS.map((view) => ({
      id: `view:${view.id}`,
      label: t(view.labelKey),
      hint: view.shortcut,
      group: t("cmd.group.views"),
      run: () => actions.navigate(view.id),
    }));
    const operations: CommandItem[] = [
      {
        id: "action:new-audit",
        label: t("cmd.action.newAudit"),
        group: t("cmd.group.actions"),
        run: () => actions.openNewAudit(),
      },
      {
        id: "action:refresh",
        label: t("cmd.action.refreshRuns"),
        group: t("cmd.group.actions"),
        run: () => void actions.refreshRuns(),
      },
      {
        id: "action:switch-lang",
        label: t("cmd.action.switchLang"),
        keywords: "language english chinese i18n locale",
        group: t("cmd.group.actions"),
        run: () => toggleLocale(),
      },
      {
        id: "action:toggle-theme",
        label: t("cmd.action.toggleTheme"),
        keywords: "theme dark light",
        group: t("cmd.group.actions"),
        run: () => toggleTheme(),
      },
    ];
    const runs: CommandItem[] = state.runs.map((run) => ({
      id: `run:${run.runId}`,
      label: runProjectName(run, state.projects),
      hint: `${runStatusLabel(run)} · ${shortId(run.runId, 8)}`,
      keywords: `${run.runId} ${runStatusLabel(run)}`,
      group: t("cmd.group.runs"),
      run: () => actions.openRun(run.runId, "live"),
    }));
    return [...views, ...operations, ...runs];
  }, [state.runs, state.projects, actions, locale, t, toggleLocale, toggleTheme]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(needle) ||
        (item.hint ?? "").toLowerCase().includes(needle) ||
        (item.keywords ?? "").toLowerCase().includes(needle) ||
        item.group.toLowerCase().includes(needle),
    );
  }, [items, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setIndex(0);
    inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    setIndex(0);
  }, [query]);

  if (!open) return null;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setIndex((current) => Math.min(Math.max(0, filtered.length - 1), current + 1));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setIndex((current) => Math.max(0, current - 1));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const item = filtered[index];
      if (item) {
        item.run();
        onClose();
      }
    }
  };

  let previousGroup = "";

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh]" onKeyDown={onKeyDown}>
      <div className="flint-command-backdrop absolute inset-0 bg-backdrop" onClick={onClose} aria-hidden="true" />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("cmd.dialogAria")}
        className="flint-command relative z-10 w-full max-w-lg overflow-hidden rounded-xl border border-line bg-canvas shadow-pop"
      >
        <div className="flex h-11 items-center gap-2 border-b border-line px-3.5">
          <Search className="size-4 shrink-0 text-faint" />
          <input
            ref={inputRef}
            value={query}
            aria-label={t("cmd.searchAria")}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("cmd.placeholder")}
            className="h-full w-full bg-transparent text-[13px] text-ink outline-none placeholder:text-faint"
          />
        </div>

        <div className="max-h-[52vh] overflow-y-auto py-1.5">
          {filtered.length === 0 ? (
            <p className="px-4 py-8 text-center text-[12.5px] text-faint">{t("cmd.empty")}</p>
          ) : (
            filtered.map((item, itemIndex) => {
              const showGroup = item.group !== previousGroup;
              previousGroup = item.group;
              const active = itemIndex === index;
              return (
                <div key={item.id}>
                  {showGroup ? (
                    <p className="px-3.5 pt-2 pb-1 text-[11.5px] font-medium text-faint">{item.group}</p>
                  ) : null}
                  <button
                    type="button"
                    onMouseEnter={() => setIndex(itemIndex)}
                    onClick={() => {
                      item.run();
                      onClose();
                    }}
                    className={cx(
                      "flint-focus-inset flex w-full items-center gap-3 px-3.5 py-1.5 text-left text-[13px] transition-colors duration-150",
                      active ? "bg-hover text-ink" : "text-muted",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {item.hint ? (
                      <span className="shrink-0 truncate font-mono text-[11px] text-faint">{item.hint}</span>
                    ) : null}
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-line bg-subtle px-3.5 py-2 text-[11.5px] text-faint">
          <span className="flex items-center gap-1.5">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            {t("cmd.footer.select")}
            <span className="mx-1">·</span>
            <Kbd>Enter</Kbd>
            {t("cmd.footer.run")}
            <span className="mx-1">·</span>
            <Kbd>Esc</Kbd>
            {t("cmd.footer.close")}
          </span>
          <span className="font-mono tabular-nums">{t("cmd.footer.count", { count: filtered.length })}</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
