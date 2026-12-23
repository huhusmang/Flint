import { useEffect, useState, type ReactNode } from "react";
import { CommandPalette } from "./CommandPalette";
import { NAV_SHORTCUTS, NavRail } from "./NavRail";
import { ToastViewport } from "./ui/ToastViewport";
import { useApp } from "../lib/store";

const COLLAPSE_KEY = "flint.nav.collapsed";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function AppShell({ children }: { children: ReactNode }) {
  const { actions } = useApp();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      const view = NAV_SHORTCUTS.find((item) => item.shortcut === event.key);
      if (view) {
        event.preventDefault();
        actions.navigate(view.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [actions]);

  const toggleCollapse = () => {
    setCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(COLLAPSE_KEY, next ? "1" : "0");
      } catch {
        /* ignore persistence failure */
      }
      return next;
    });
  };

  return (
    <div className="flex h-full w-full overflow-hidden bg-canvas text-ink">
      <NavRail collapsed={collapsed} onToggleCollapse={toggleCollapse} />
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">{children}</main>
      <ToastViewport />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
    </div>
  );
}
