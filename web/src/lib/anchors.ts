/** `file:line` anchor parsing shared by every surface that renders agent citations. */

export interface ParsedAnchor {
  path: string;
  line: number;
  endLine?: number;
}

const ANCHOR_RE = /^((?:[\w.@+-]+\/)*[\w.@+-]+\.[A-Za-z0-9]{1,10}):(\d+)(?:-(\d+))?$/;

export function parseAnchor(anchor: string): ParsedAnchor | null {
  const match = ANCHOR_RE.exec(anchor.trim());
  if (!match) return null;
  const path = match[1];
  const line = match[2];
  const endLine = match[3];
  if (!path || !line) return null;
  return {
    path,
    line: Number.parseInt(line, 10),
    endLine: endLine ? Number.parseInt(endLine, 10) : undefined,
  };
}
