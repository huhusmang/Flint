import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { errorMessage, isAbortError } from "./errors";
import type { ConfigResponse } from "../types/contract";

export function useConfig(enabled = true): {
  config: ConfigResponse | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
  setConfig: (next: ConfigResponse) => void;
} {
  const [config, setConfig] = useState<ConfigResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api
      .getConfig(controller.signal)
      .then((next) => {
        setConfig(next);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause));
        setLoading(false);
      });
    return () => controller.abort();
  }, [token, enabled]);

  const reload = useCallback(() => setToken((current) => current + 1), []);

  return { config, loading, error, reload, setConfig };
}
