/**
 * Absolute host paths must never reach the UI: they expose Flint's own storage
 * layout. Agent-authored content (briefs, summaries, tool previews, blackboard
 * files) is full of them, so it is compacted at the render boundary.
 */

/**
 * Replace-only — `.test()`/`.exec()` on this shared global regex would keep state.
 * The drive-letter branch needs a non-alphanumeric prefix so URL schemes
 * (`postgres://`, `http://`) are never mistaken for `C:\`.
 */
export const HOST_PATH_RE =
  /(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/]|\/(?:home|root|Users|tmp|var|opt|private|srv|mnt|Volumes)[\/\\])[^\s,;:)"'`<>*|]*/g;

/** Blackboard roots: the tail after one of them is how the UI names files everywhere else. */
const AUDIT_ROOT_RE =
  /(?:^|\/)(?:facts|claims|notes|verified|report|adversary|events\.jsonl|run-meta\.json|REPORT\.md)(?=\/|$)/;

/**
 * Rewrites absolute host paths to a display-safe tail. Whitespace is untouched,
 * so code blocks and markdown keep their layout. Container paths (`/repo`,
 * `/audit`) are not host paths and stay verbatim.
 */
export function compactHostPaths(text: string): string {
  if (!text) return text;
  return text.replace(HOST_PATH_RE, (match) => {
    const path = match.replace(/\\/g, "/");
    const root = AUDIT_ROOT_RE.exec(path);
    if (root) return path.slice(root.index + (root[0].startsWith("/") ? 1 : 0));
    const segments = path.split("/").filter(Boolean);
    return `…/${segments.slice(-2).join("/")}`;
  });
}
