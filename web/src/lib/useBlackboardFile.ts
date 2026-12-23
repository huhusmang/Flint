import { useEffect, useState } from "react";
import { api } from "./api";
import { errorMessage, isAbortError } from "./errors";

/** Loads one `/audit` file through the server-side safe reader. */
export function useBlackboardFile(
  runId: string | null,
  relPath: string | null,
): { content: string | null; loading: boolean; error: string | null } {
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!runId || !relPath) {
      setContent(null);
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setContent(null);
    api
      .readBlackboardFile(runId, relPath, controller.signal)
      .then((file) => {
        setContent(file.content);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause));
        setLoading(false);
      });
    return () => controller.abort();
  }, [runId, relPath]);

  return { content, loading, error };
}
