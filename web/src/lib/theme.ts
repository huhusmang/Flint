import { useCallback, useEffect, useState } from "react";

export type Theme = "light" | "dark";

const STORAGE_KEY = "flint.theme";

function readStoredTheme(): Theme {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    /* storage unavailable: fall back to the default daylight theme */
  }
  return "light";
}

function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
}

let current: Theme = readStoredTheme();
applyTheme(current);

const listeners = new Set<(theme: Theme) => void>();

function subscribe(listener: (theme: Theme) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setTheme(next: Theme): void {
  if (next === current) return;
  current = next;
  applyTheme(next);
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* ignore persistence failure */
  }
  for (const listener of listeners) listener(next);
}

export function useTheme(): { theme: Theme; setTheme: (theme: Theme) => void; toggle: () => void } {
  const [theme, setLocal] = useState<Theme>(current);

  useEffect(() => {
    setLocal(current);
    return subscribe(setLocal);
  }, []);

  const toggle = useCallback(() => setTheme(current === "dark" ? "light" : "dark"), []);

  return { theme, setTheme, toggle };
}
