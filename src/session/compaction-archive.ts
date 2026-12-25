import fs from "node:fs";
import path from "node:path";
import { sanitizePathSegment } from "../sandbox/docker.js";

/**
 * Lossless pre-compaction transcript archiver for Pi SDK sessions.
 *
 * Wired purely via Pi's native `session_before_compact` + `session_compact` + `context`
 * hooks (never replaces Pi's native compaction algorithm or `fromHook=false` file-ops carryover).
 *
 * Security & Virtual Workspace Invariants:
 * - Archives live under `<auditDir>/logs/compact/<safeAgentId>/<seq>-<timestamp>.md`.
 * - Every archive body and pointer block uses strictly virtual paths (`/repo`, `/audit`, `/work`,
 *   `/skills/...`); host absolute paths are scrubbed before writing to disk.
 * - Per-agent read isolation is enforced by `operations.ts` (and RO bind-mount in sandboxes):
 *   an agent may read/grep ONLY its own compaction archive directory and can NEVER write to it.
 */

export const COMPACTION_ARCHIVES_TAG = "compaction_archives";

export interface CompactionArchiveRef {
  /** Virtual path visible to the agent, e.g. `/audit/logs/compact/inv-1/0001-2026-...md` */
  virtualPath: string;
  /** Number of messages dumped in this compaction archive. */
  messageCount: number;
}

export interface CompactionArchiveWriteResult extends CompactionArchiveRef {
  hostPath: string;
  bytes: number;
}

const BINARY_FIELD_KEYS = new Set(["data", "image", "base64", "file_data", "bytes"]);

function looksLikeInlineBinary(key: string, val: string): boolean {
  if (val.length <= 4_000) return false;
  if (val.startsWith("data:") && val.includes(";base64,")) return true;
  return BINARY_FIELD_KEYS.has(key) && /^[A-Za-z0-9+/=\-_]+$/.test(val.slice(0, 256));
}

function safeFence(content: string): string {
  let maxRun = 2;
  for (const m of content.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  return "`".repeat(maxRun + 1);
}

function formatBlock(content: string, scrub: (text: string) => string): string {
  const clean = scrub(content);
  const fence = safeFence(clean);
  return `${fence}\n${clean}\n${fence}\n\n`;
}

function stringifyPayload(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") {
    return looksLikeInlineBinary("", value)
      ? `[binary data omitted from archive: ${value.length} chars]`
      : value;
  }
  try {
    return JSON.stringify(
      value,
      (k, v) =>
        typeof v === "string" && looksLikeInlineBinary(k, v)
          ? `[binary data omitted from archive: ${v.length} chars]`
          : v,
      2,
    );
  } catch {
    return String(value);
  }
}

function renderMessage(msg: any, index: number, scrub: (text: string) => string): string {
  if (!msg || typeof msg !== "object") return "";
  const role = String(msg.role ?? "unknown").toUpperCase();
  const ts =
    typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)
      ? ` · ${new Date(msg.timestamp).toISOString()}`
      : "";
  const chunks: string[] = [`## [${index}] ${role}${ts}\n\n`];

  if (msg.role === "compactionSummary" && typeof msg.summary === "string") {
    chunks.push(formatBlock(msg.summary, scrub));
    return chunks.join("");
  }

  if (msg.role === "branchSummary" && typeof msg.summary === "string") {
    chunks.push(formatBlock(msg.summary, scrub));
    return chunks.join("");
  }

  if (msg.role === "bashExecution") {
    if (typeof msg.command === "string") {
      chunks.push(`command:\n\n${formatBlock(msg.command, scrub)}`);
    }
    if (typeof msg.output === "string" && msg.output.length > 0) {
      chunks.push(`output (exit=${msg.exitCode ?? "n/a"}):\n\n${formatBlock(msg.output, scrub)}`);
    }
    return chunks.join("");
  }

  if (msg.role === "toolResult") {
    const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
    const callId = typeof msg.toolCallId === "string" ? `, call \`${msg.toolCallId}\`` : "";
    const status = msg.isError ? ", ERROR" : "";
    chunks.push(`### tool result: ${toolName}${callId}${status}\n\n`);
  }

  if (typeof msg.content === "string") {
    if (msg.content.length > 0) {
      chunks.push(formatBlock(msg.content, scrub));
    }
    return chunks.join("");
  }

  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        chunks.push(formatBlock(block.text, scrub));
      } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) {
        chunks.push(`### thinking\n\n${formatBlock(block.thinking, scrub)}`);
      } else if (block.type === "toolCall") {
        const name = typeof block.name === "string" ? block.name : "tool";
        const id = typeof block.id === "string" ? ` (call \`${block.id}\`)` : "";
        chunks.push(`### tool call: ${name}${id}\n\n`);
        if (block.arguments !== undefined) {
          chunks.push(formatBlock(stringifyPayload(block.arguments), scrub));
        }
      } else if (block.type === "image") {
        chunks.push(`[image omitted from archive${block.mimeType ? `: ${String(block.mimeType)}` : ""}]\n\n`);
      } else {
        chunks.push(`### ${String(block.type ?? "part")}\n\n${formatBlock(stringifyPayload(block), scrub)}`);
      }
    }
    return chunks.join("");
  }

  chunks.push(formatBlock(stringifyPayload(msg), scrub));
  return chunks.join("");
}

/**
 * Renders the full lossless Markdown archive of compacted messages.
 */
export function renderCompactionArchiveMarkdown(input: {
  agentId: string;
  seq: number;
  createdAt: Date;
  messages: readonly unknown[];
  previous: readonly CompactionArchiveRef[];
  toVirtualDisplay?: (text: string) => string;
}): string {
  const scrub = input.toVirtualDisplay ?? ((t: string) => t);
  const headerLines = [
    `# Compaction Archive #${input.seq} — ${input.agentId}`,
    "",
    `Archived ${input.createdAt.toISOString()}: full lossless transcript of ${input.messages.length} compacted message(s) in chronological order.`,
    "Sections use `## [n] ROLE` headings; use `grep` for exact paths, symbols, or error strings, or `read` with `offset`/`limit`.",
  ];
  if (input.previous.length > 0) {
    headerLines.push("Earlier compaction archives for this session:");
    for (const prev of input.previous) {
      headerLines.push(`- \`${prev.virtualPath}\` (${prev.messageCount} messages)`);
    }
  }
  headerLines.push("", "---", "");

  const parts: string[] = [headerLines.join("\n") + "\n"];
  for (let i = 0; i < input.messages.length; i += 1) {
    parts.push(renderMessage(input.messages[i], i + 1, scrub));
  }
  return parts.join("");
}

function nextArchiveSeq(dir: string): number {
  let max = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = /^(\d+)-/.exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch {
    // Directory does not exist yet
  }
  return max + 1;
}

/**
 * Best-effort lossless write of compacted messages to `<auditDir>/logs/compact/<safeAgentId>/<seq>-<ts>.md`.
 * Never throws so compaction is never blocked by archive I/O.
 */
export function writeCompactionArchive(input: {
  auditDir: string;
  agentId: string;
  messages: readonly unknown[];
  previous?: readonly CompactionArchiveRef[];
  toVirtualDisplay?: (text: string) => string;
}): CompactionArchiveWriteResult | null {
  if (!input.messages.length) return null;
  try {
    const safeAgent = sanitizePathSegment(input.agentId);
    const agentCompactDir = path.join(input.auditDir, "logs", "compact", safeAgent);
    fs.mkdirSync(agentCompactDir, { recursive: true });

    const seq = nextArchiveSeq(agentCompactDir);
    const createdAt = new Date();
    const stamp = createdAt.toISOString().replace(/[:.]/g, "-");
    const fileName = `${String(seq).padStart(4, "0")}-${stamp}.md`;
    const hostPath = path.join(agentCompactDir, fileName);
    const virtualPath = `/audit/logs/compact/${safeAgent}/${fileName}`;

    const markdown = renderCompactionArchiveMarkdown({
      agentId: input.agentId,
      seq,
      createdAt,
      messages: input.messages,
      previous: input.previous ?? [],
      toVirtualDisplay: input.toVirtualDisplay,
    });

    fs.writeFileSync(hostPath, markdown, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return {
      virtualPath,
      hostPath,
      messageCount: input.messages.length,
      bytes: Buffer.byteLength(markdown, "utf8"),
    };
  } catch {
    return null;
  }
}

const ARCHIVES_BLOCK_RE = new RegExp(
  `<${COMPACTION_ARCHIVES_TAG}>[\\s\\S]*?</${COMPACTION_ARCHIVES_TAG}>`,
  "g",
);

export function stripCompactionArchiveBlocks(summary: string): string {
  return summary.replace(ARCHIVES_BLOCK_RE, "").trim();
}

export function dedupeCompactionArchiveRefs(
  refs: readonly CompactionArchiveRef[],
): CompactionArchiveRef[] {
  const seen = new Set<string>();
  const out: CompactionArchiveRef[] = [];
  for (const ref of refs) {
    if (!ref.virtualPath || seen.has(ref.virtualPath)) continue;
    seen.add(ref.virtualPath);
    out.push(ref);
  }
  return out;
}

export function renderCompactionArchiveBlock(refs: readonly CompactionArchiveRef[]): string {
  const unique = dedupeCompactionArchiveRefs(refs);
  if (unique.length === 0) return "";
  const latest = unique[unique.length - 1];
  const lines = unique.map(
    (r, idx) =>
      `- \`${r.virtualPath}\` (${r.messageCount} messages)${idx === unique.length - 1 ? " — latest" : ""}`,
  );
  return [
    `<${COMPACTION_ARCHIVES_TAG}>`,
    `Full lossless transcripts of the compacted history are archived read-only (${unique.length} file${unique.length === 1 ? "" : "s"}, oldest first):`,
    ...lines,
    `This summary is lossy. Whenever you need an exact file path, line anchor, command output, or error message from earlier turns, use \`grep\` or \`read\` (with offset/limit) on \`${latest.virtualPath}\` instead of guessing.`,
    `</${COMPACTION_ARCHIVES_TAG}>`,
  ].join("\n");
}

/**
 * Idempotently appends the `<compaction_archives>` pointer block to a compaction summary.
 */
export function withCompactionArchiveBlock(
  summary: string,
  refs: readonly CompactionArchiveRef[],
): string {
  const body = stripCompactionArchiveBlocks(summary);
  const block = renderCompactionArchiveBlock(refs);
  if (!block) return body;
  return body ? `${body}\n\n${block}` : block;
}
