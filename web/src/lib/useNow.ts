import { useEffect, useState } from "react";

/**
 * Ticking wall clock for live durations. It only runs while something is actually
 * in flight, so an idle workbench never re-renders once per second.
 */
export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [active, intervalMs]);

  return now;
}
