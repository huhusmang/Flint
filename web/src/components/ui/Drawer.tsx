import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { IconButton, cx } from "./primitives";

const EXIT_MS = 220;

export function Drawer({
  open,
  onClose,
  title,
  children,
  footer,
  widthClass = "max-w-xl",
  busy = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  widthClass?: string;
  busy?: boolean;
}) {
  const { t } = useI18n();
  const [mounted, setMounted] = useState(open);
  const [entered, setEntered] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (open) {
      setMounted(true);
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

  useEffect(() => {
    if (!mounted || !open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]:not([inert])');
      if (event.defaultPrevented || dialogs[dialogs.length - 1] !== panelRef.current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (!busy) onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((element) => element.getClientRects().length > 0);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [mounted, open, busy, onClose]);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => previous?.focus();
  }, [open]);

  useEffect(() => {
    if (open && entered) closeRef.current?.focus();
  }, [open, entered]);

  if (!mounted) return null;

  const state = entered ? "open" : "closed";

  return createPortal(
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        data-state={state}
        className="flint-backdrop absolute inset-0 bg-backdrop"
        onClick={busy ? undefined : onClose}
        aria-hidden="true"
      />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        inert={!open}
        aria-busy={busy}
        aria-label={title}
        data-state={state}
        className={cx(
          "flint-drawer-panel relative z-10 flex h-full w-full flex-col border-l border-line bg-canvas shadow-pop",
          widthClass,
        )}
      >
        <header className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-line px-5">
          <h2 className="truncate text-[15px] font-semibold text-ink">{title}</h2>
          <IconButton ref={closeRef} label={t("action.close")} size="sm" disabled={busy} onClick={onClose}>
            <X className="size-4" />
          </IconButton>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        {footer ? (
          <footer className="shrink-0 border-t border-line bg-subtle px-5 py-3">{footer}</footer>
        ) : null}
      </aside>
    </div>,
    document.body,
  );
}
