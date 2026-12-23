import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { errorMessage, isAbortError } from "./errors";
import type { RunDetail } from "../types/contract";

/** On-demand run detail for views that inspect a run other than the live one. */
export function useRunDetail(runId: string | null): {
  detail: RunDetail | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
} {
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!runId) {
      setDetail(null);
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api
      .getRun(runId, controller.signal)
      .then((next) => {
        setDetail(next);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause));
        setLoading(false);
      });
    return () => controller.abort();
  }, [runId, token]);

  const reload = useCallback(() => setToken((current) => current + 1), []);

  return { detail, loading, error, reload };
}
