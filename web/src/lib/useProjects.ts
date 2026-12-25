import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { api } from "./api";
import { errorMessage, isAbortError } from "./errors";
import type { ProjectRecord } from "../types/contract";

export function useProjects(enabled = true): {
  projects: ProjectRecord[];
  loading: boolean;
  error: string | null;
  reload: () => void;
  setProjects: Dispatch<SetStateAction<ProjectRecord[]>>;
} {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api
      .listProjects(controller.signal)
      .then((next) => {
        setProjects(next);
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

  return { projects, loading, error, reload, setProjects };
}
