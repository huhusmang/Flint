import { useCallback, useSyncExternalStore } from "react";
import { commonEn, commonZh } from "./locales/common";
import { drawersEn, drawersZh } from "./locales/drawers";
import { liveEn, liveZh } from "./locales/live";
import { settingsEn, settingsZh } from "./locales/settings";
import { workbenchEn, workbenchZh } from "./locales/workbench";

export type Locale = "en" | "zh";

const STORAGE_KEY = "flint.locale";

const EN = {
  ...commonEn,
  ...drawersEn,
  ...workbenchEn,
  ...liveEn,
  ...settingsEn,
} as const;

export type MessageKey = keyof typeof EN;

const ZH: Record<MessageKey, string> = {
  ...commonZh,
  ...drawersZh,
  ...workbenchZh,
  ...liveZh,
  ...settingsZh,
};

function detectInitialLocale(): Locale {
  if (typeof window !== "undefined") {
    try {
      const param = new URLSearchParams(window.location.search).get("lang")?.toLowerCase();
      if (param === "en" || param === "zh") {
        try {
          window.localStorage.setItem(STORAGE_KEY, param);
        } catch {
          /* ignore */
        }
        return param;
      }
    } catch {
      /* ignore */
    }
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored === "en" || stored === "zh") return stored;
    } catch {
      /* ignore */
    }
    try {
      const nav = (window.navigator.language || "").toLowerCase();
      if (nav.startsWith("zh")) return "zh";
    } catch {
      /* ignore */
    }
  }
  return "en";
}

function applyDocumentLang(locale: Locale): void {
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  }
}

let currentLocale: Locale = detectInitialLocale();
applyDocumentLang(currentLocale);

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getLocale(): Locale {
  return currentLocale;
}

export function isZh(): boolean {
  return currentLocale === "zh";
}

export function intlLocale(): string {
  return currentLocale === "zh" ? "zh-CN" : "en-US";
}

export function setLocale(next: Locale): void {
  if (next === currentLocale) return;
  currentLocale = next;
  applyDocumentLang(next);
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* ignore persistence failure */
  }
  for (const listener of listeners) listener();
}

export function toggleLocale(): void {
  setLocale(currentLocale === "zh" ? "en" : "zh");
}

export function t(key: MessageKey, params?: Record<string, string | number>): string {
  const dict = currentLocale === "zh" ? ZH : EN;
  const template = dict[key] ?? EN[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribe, getLocale, getLocale);
}

export function useI18n() {
  const locale = useLocale();
  const translate = useCallback(
    (key: MessageKey, params?: Record<string, string | number>) => t(key, params),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [locale],
  );
  return {
    locale,
    isZh: locale === "zh",
    setLocale,
    toggleLocale,
    t: translate,
  };
}

/** Creates a lightweight Proxy-backed Record that always resolves labels for the active locale. */
export function liveRecord<K extends string>(
  resolve: (key: K) => string,
  keys: readonly K[],
): Record<K, string> {
  const target = {} as Record<K, string>;
  for (const k of keys) target[k] = "";
  return new Proxy(target, {
    get(_t, prop) {
      if (typeof prop === "string") return resolve(prop as K);
      return undefined;
    },
    ownKeys() {
      return [...keys];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop === "string" && keys.includes(prop as K)) {
        return { enumerable: true, configurable: true, value: resolve(prop as K) };
      }
      return undefined;
    },
  });
}
