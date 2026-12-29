import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentTraceItem } from "../api/contract.js";
import type { IAuditEventBus } from "../core-interfaces.js";
import type { FlintEvent, FlintEventPayload } from "../types.js";

/** The audit root is canonical. Reject aliases even between two board partitions. */
export function auditPath(root: string, relative: string): string {
  const parts = relative.split(/[\\/]/);
  if (
    !relative ||
    path.isAbsolute(relative) ||
    path.win32.isAbsolute(relative) ||
    parts.includes("..") ||
    relative.includes("\0")
  ) {
    throw new Error(`Unsafe audit path: ${relative}`);
  }
  let current = root;
  for (const part of parts) {
    if (!part || part === ".") continue;
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (
      stat &&
      (stat.isSymbolicLink() ||
        fs.realpathSync(current) !== current ||
        (stat.isFile() && stat.nlink !== 1))
    ) {
      throw new Error(`Unsafe link in audit path: ${relative}`);
    }
  }
  return current;
}

export interface SafeAtomicWriteOptions {
  /** If true and target is a real regular file (not a symlink/hardlink), archive it to `<stem>.prev-N<ext>` before replacing. */
  archivePrevious?: boolean;
  /** File mode for the newly created atomic file. Default: `0o600`. */
  mode?: number;
}

/**
 * Symlink-proof atomic file write inside `/audit` (closes dangling-symlink arbitrary host file creation).
 * 1. Canonicalizes `auditRoot` via `realpathSync` and validates every parent directory component via `auditPath`
 *    (rejecting symlinks, `..`, NUL, and multi-link aliases).
 * 2. Inspects target via `lstatSync` (NEVER `existsSync`/`access` which follow dangling symlinks!):
 *    - If target is a symlink or hardlink (`nlink > 1`), removes the untrusted link without following it
 *      (never archives a symlink, never writes through it!).
 *    - If `archivePrevious` and target is a genuine regular file (`nlink === 1`), moves it to `<stem>.prev-N<ext>`.
 * 3. Writes to an `O_CREAT | O_EXCL` (`flag: "wx"`) sibling temp file and atomically `renameSync`s into place.
 */
export function safeAtomicWriteAuditFileSync(
  auditRootInput: string,
  relPath: string,
  content: string,
  opts?: SafeAtomicWriteOptions,
): string {
  const auditRoot = fs.realpathSync(auditRootInput);
  const normalizedRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const dirRel = path.posix.dirname(normalizedRel);
  const baseName = path.posix.basename(normalizedRel);
  if (!baseName || baseName === "." || baseName === ".." || baseName.includes("\0")) {
    throw new Error(`Unsafe audit filename: ${relPath}`);
  }

  const parentDir = dirRel && dirRel !== "." ? auditPath(auditRoot, dirRel) : auditRoot;
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  // Re-validate parent directory after creation to guard against TOCTOU symlink swaps
  if (dirRel && dirRel !== ".") {
    auditPath(auditRoot, dirRel);
  }

  const target = path.join(parentDir, baseName);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat) {
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) {
      // Unlink untrusted link directly instead of following or archiving it
      fs.unlinkSync(target);
    } else if (stat.isDirectory()) {
      throw new Error(`Unsafe audit write target is a directory: ${relPath}`);
    } else if (opts?.archivePrevious && stat.isFile()) {
      const ext = path.extname(baseName);
      const stem = path.basename(baseName, ext);
      for (let i = 1; i <= 99; i += 1) {
        const archived = path.join(parentDir, `${stem}.prev-${i}${ext}`);
        const archStat = fs.lstatSync(archived, { throwIfNoEntry: false });
        if (!archStat) {
          fs.renameSync(target, archived);
          break;
        }
      }
    }
  }

  const tmp = path.join(parentDir, `.${baseName}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", mode: opts?.mode ?? 0o600 });
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return target;
}

export async function safeAtomicWriteAuditFile(
  auditRootInput: string,
  relPath: string,
  content: string,
  opts?: SafeAtomicWriteOptions,
): Promise<string> {
  return safeAtomicWriteAuditFileSync(auditRootInput, relPath, content, opts);
}

export interface PersistedEventScanOptions {
  /** Fast raw-line substring pre-filter: skips matching event types BEFORE JSON.parse! */
  skipTypes?: string[];
  /** Optional raw-line substring filter: only parses lines containing at least one token. */
  requireAnySubstrings?: string[];
  /** Optional callback receiving total non-empty line count (including skipped lines). */
  onRawLine?: () => void;
}

export function* persistedEvents(
  file: string,
  opts?: PersistedEventScanOptions,
): Generator<FlintEvent> {
  if (!fs.existsSync(file)) return;
  const skipNeedles = opts?.skipTypes?.map((t) => `"type":"${t}"`) ?? [];
  const reqNeedles = opts?.requireAnySubstrings ?? [];

  // Chunked reads keep startup and paginated history bounded even on 300MB+ event logs.
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const size = fs.readSync(fd, chunk);
      const lines = (pending + decoder.decode(chunk.subarray(0, size), { stream: size > 0 })).split("\n");
      pending = size ? lines.pop()! : "";
      for (const line of lines) {
        if (!line) continue;
        opts?.onRawLine?.();
        if (skipNeedles.length > 0) {
          let skip = false;
          for (let i = 0; i < skipNeedles.length; i += 1) {
            if (line.includes(skipNeedles[i])) {
              skip = true;
              break;
            }
          }
          if (skip) continue;
        }
        if (reqNeedles.length > 0) {
          let matched = false;
          for (let i = 0; i < reqNeedles.length; i += 1) {
            if (line.includes(reqNeedles[i])) {
              matched = true;
              break;
            }
          }
          if (!matched) continue;
        }
        let event: FlintEvent;
        try {
          event = JSON.parse(line);
        } catch {
          // A crash can leave a partial record before the next restart boundary.
          continue;
        }
        if (Number.isSafeInteger(event?.seq) && typeof event.type === "string") yield event;
      }
      if (!size) break;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Fast last-seq reader: reads only the final 64KB tail of events.jsonl instead of parsing 300MB. */
function readLastSeqFast(file: string): number {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.size === 0) return 0;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const readSize = Math.min(stat.size, 64 * 1024);
    const buf = Buffer.allocUnsafe(readSize);
    fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    const lines = buf.toString("utf8").split("\n").reverse();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { seq?: number };
        if (Number.isSafeInteger(parsed?.seq)) return parsed.seq!;
      } catch {
        // Partial trailing line; keep scanning backwards
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  let seq = 0;
  for (const event of persistedEvents(file)) seq = Math.max(seq, event.seq);
  return seq;
}

/**
 * Coalesces consecutive thinking/text deltas + pairs tool_start/tool_end + extracts milestones
 * for a single agent into a clean, turn-indexed trace. Works fast even on 300MB+ legacy event logs!
 */
export function buildAgentTrace(events: Iterable<FlintEvent>, agentId: string): AgentTraceItem[] {
  const items: AgentTraceItem[] = [];
  let seqId = 0;
  let turnIndex = 1;
  let sawToolInTurn = false;

  const pushMilestone = (
    ts: string,
    title: string,
    extra: Partial<Pick<AgentTraceItem, "detail" | "anchors" | "relPath" | "isError">> = {},
  ) => {
    items.push({
      id: `m-${++seqId}`,
      turnIndex,
      kind: "milestone",
      ts,
      title,
      ...extra,
    });
  };

  const appendText = (kind: "thinking" | "text", delta: string, ts: string) => {
    if (!delta) return;
    const last = items[items.length - 1];
    if (last && last.kind === kind && last.turnIndex === turnIndex) {
      last.text = `${last.text ?? ""}${delta}`;
      return;
    }
    if (kind === "thinking" && sawToolInTurn) {
      turnIndex += 1;
      sawToolInTurn = false;
    }
    items.push({
      id: `${kind[0]}-${++seqId}`,
      turnIndex,
      kind,
      ts,
      text: delta,
    });
  };

  for (const ev of events) {
    switch (ev.type) {
      case "agent_thinking_delta":
        if (ev.agentId === agentId) appendText("thinking", ev.delta, ev.ts);
        break;
      case "agent_text_delta":
        if (ev.agentId === agentId) appendText("text", ev.delta, ev.ts);
        break;
      case "agent_tool_start":
        if (ev.agentId !== agentId) break;
        sawToolInTurn = true;
        items.push({
          id: `t-${++seqId}`,
          turnIndex,
          kind: "tool",
          ts: ev.ts,
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          argsPreview: ev.argsPreview,
          done: false,
        });
        break;
      case "agent_tool_end": {
        if (ev.agentId !== agentId) break;
        let matched = false;
        if (ev.toolCallId) {
          for (let i = items.length - 1; i >= 0; i -= 1) {
            const item = items[i];
            if (item.kind === "tool" && item.toolCallId === ev.toolCallId && !item.done) {
              item.done = true;
              item.isError = ev.isError;
              item.resultPreview = ev.resultPreview;
              matched = true;
              break;
            }
          }
        }
        if (!matched) {
          for (let i = items.length - 1; i >= 0; i -= 1) {
            const item = items[i];
            if (item.kind === "tool" && item.toolName === ev.toolName && !item.done) {
              item.done = true;
              item.isError = ev.isError;
              item.resultPreview = ev.resultPreview;
              matched = true;
              break;
            }
          }
        }
        if (!matched) {
          items.push({
            id: `t-${++seqId}`,
            turnIndex,
            kind: "tool",
            ts: ev.ts,
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            argsPreview: "",
            resultPreview: ev.resultPreview,
            isError: ev.isError,
            done: true,
          });
        }
        break;
      }
      case "fact_written":
        if (ev.fact.authorId === agentId) {
          pushMilestone(ev.ts, `记录关键发现 · ${ev.fact.title}`, {
            relPath: ev.fact.relPath,
            anchors: ev.fact.anchors,
          });
        }
        break;
      case "fact_superseded":
        if (ev.supersededBy === agentId || agentId === "lead") {
          pushMilestone(ev.ts, `退役过期事实 · ${ev.factId}`, {
            detail: `${ev.reason} (by ${ev.supersededBy})`,
          });
        }
        break;
      case "claim_submitted":
        if (ev.claim.authorId === agentId) {
          pushMilestone(ev.ts, `提交候选漏洞 · ${ev.claim.id} ${ev.claim.title}`, {
            relPath: ev.claim.relPath,
            anchors: ev.claim.anchors,
          });
        }
        break;
      case "claim_duplicated":
        if (agentId === "lead") {
          pushMilestone(ev.ts, `合并重复漏洞 · ${ev.claimId} → ${ev.duplicateOf}`, {
            detail: ev.reason,
          });
        }
        break;
      case "note_written":
        if (ev.agentId === agentId) {
          pushMilestone(ev.ts, "更新分析笔记", { relPath: ev.relPath });
        }
        break;
      case "adversary_verdict":
        if (ev.result.agentId === agentId) {
          pushMilestone(ev.ts, `独立复核裁决 · ${ev.result.claimId} (${ev.result.verdict})`, {
            detail: ev.result.summary,
            relPath: ev.result.reportPath,
            anchors: ev.result.counterEvidenceAnchors,
          });
        }
        break;
      case "verification_result":
        if (ev.result.agentId === agentId) {
          pushMilestone(ev.ts, `动态验证结论 · ${ev.result.claimId} (${ev.result.verdict})`, {
            detail: ev.result.summary,
            relPath: ev.result.reportPath,
          });
        }
        break;
      case "runtime_ready":
        if (ev.runtime.agentId === agentId || agentId === "lead") {
          const ok = ev.runtime.status === "ready" && ev.runtime.bootVerifiedOffline;
          pushMilestone(
            ev.ts,
            ok
              ? `运行时环境就绪 · ${ev.runtime.profile}`
              : `运行时环境构建受阻 · ${ev.runtime.profile}`,
            {
              detail: [
                ev.runtime.image || undefined,
                ev.runtime.serviceUrl || undefined,
                ev.runtime.summary || undefined,
              ]
                .filter(Boolean)
                .join(" · "),
              relPath: ev.runtime.bootScriptRelPath ?? ev.runtime.bootLogPath ?? ev.runtime.buildLogPath,
              isError: !ok,
            },
          );
        }
        break;
      case "prompt_delivered":
        if (ev.targetAgentId === agentId) {
          pushMilestone(ev.ts, `收到指令 (${ev.behavior})`, { detail: ev.message });
        }
        break;
      case "watchdog_alert":
        if (ev.agentId === agentId) {
          pushMilestone(ev.ts, `看门狗告警 (${ev.reason})`, { detail: ev.detail, isError: true });
        }
        break;
      case "agent_completed":
        if (ev.agentId === agentId) {
          pushMilestone(ev.ts, "节点执行完成", { detail: ev.summary });
        }
        break;
      case "agent_failed":
        if (ev.agentId === agentId) {
          pushMilestone(ev.ts, "节点执行失败", { detail: ev.error, isError: true });
        }
        break;
      case "agent_cancelled":
        if (ev.agentId === agentId) {
          pushMilestone(ev.ts, "节点已取消", { detail: ev.reason, isError: true });
        }
        break;
      case "run_resumed":
        if (agentId === "lead") {
          pushMilestone(ev.ts, "继续运行", {
            detail: `沿用 ${ev.existingFacts} 条关键发现、${ev.existingClaims} 条候选漏洞`,
          });
        }
        break;
      case "coverage_review":
        if (agentId === "lead") {
          pushMilestone(
            ev.ts,
            ev.hasGaps ? "独立盲区复审 · 发现潜在盲区" : "独立盲区复审 · 覆盖充分",
            { detail: `[${ev.model}] ${ev.opinion}` },
          );
        }
        break;
      case "run_failed":
        if (agentId === "lead") {
          pushMilestone(ev.ts, "审计失败", { detail: ev.error, isError: true });
        }
        break;
      case "run_aborted":
        if (agentId === "lead") {
          pushMilestone(ev.ts, "审计中止", { detail: ev.reason });
        }
        break;
      default:
        break;
    }
  }

  return items;
}

export function readAgentTraceFromFile(file: string, agentId: string): AgentTraceItem[] {
  const needles = [
    `"agentId":"${agentId}"`,
    `"authorId":"${agentId}"`,
    `"targetAgentId":"${agentId}"`,
  ];
  if (agentId === "lead") {
    needles.push(
      `"type":"run_failed"`,
      `"type":"run_aborted"`,
      `"type":"run_resumed"`,
      `"type":"coverage_review"`,
      `"type":"claim_duplicated"`,
      `"type":"fact_superseded"`,
    );
  }
  return buildAgentTrace(persistedEvents(file, { requireAnySubstrings: needles }), agentId);
}

interface PendingDeltaBuffer {
  event: Extract<FlintEvent, { type: "agent_text_delta" | "agent_thinking_delta" }>;
}

const DELTA_COALESCE_FLUSH_CHARS = 8192;

export class AuditEventBus implements IAuditEventBus {
  readonly runId: string;
  readonly eventsFilePath: string;
  private seq = 0;
  private needsNewline = false;
  private readonly listeners = new Set<(event: FlintEvent) => void>();
  /**
   * Buffers consecutive 1-token text/thinking deltas per (agentId, type) before persisting
   * to `events.jsonl`, shrinking 2-hour audit logs from ~300MB to ~10MB while keeping
   * in-memory live WebSocket streaming 100% immediate & token-by-token.
   */
  private readonly pendingDeltas = new Map<string, PendingDeltaBuffer>();

  constructor(auditDir: string, runId: string) {
    this.runId = runId;
    fs.mkdirSync(auditDir, { recursive: true, mode: 0o700 });
    this.eventsFilePath = auditPath(fs.realpathSync(auditDir), "events.jsonl");
    this.seq = readLastSeqFast(this.eventsFilePath);
    const size = fs.statSync(this.eventsFilePath, { throwIfNoEntry: false })?.size;
    if (size) {
      const fd = fs.openSync(this.eventsFilePath, "r");
      try {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        this.needsNewline = last[0] !== 10;
      } finally {
        fs.closeSync(fd);
      }
    }
  }

  private writeLines(events: FlintEvent[]): void {
    if (events.length === 0) return;
    const payload = events.map((ev) => JSON.stringify(ev)).join("\n");
    const fd = fs.openSync(
      this.eventsFilePath,
      fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fs.writeFileSync(fd, `${this.needsNewline ? "\n" : ""}${payload}\n`);
    } finally {
      fs.closeSync(fd);
    }
    this.needsNewline = false;
  }

  flush(agentId?: string): void {
    if (this.pendingDeltas.size === 0) return;
    const toFlush: FlintEvent[] = [];
    for (const [key, buf] of this.pendingDeltas.entries()) {
      if (!agentId || buf.event.agentId === agentId) {
        toFlush.push(buf.event);
        this.pendingDeltas.delete(key);
      }
    }
    toFlush.sort((a, b) => a.seq - b.seq);
    this.writeLines(toFlush);
  }

  emit<T extends FlintEventPayload>(payload: T): FlintEvent {
    const event = {
      ...payload,
      runId: this.runId,
      ts: new Date().toISOString(),
      seq: this.seq + 1,
    } as FlintEvent;
    this.seq = event.seq;

    if (event.type === "agent_text_delta" || event.type === "agent_thinking_delta") {
      // Flush opposite delta kind for this agent so thinking/text order stays exact on disk
      const otherKind = event.type === "agent_text_delta" ? "agent_thinking_delta" : "agent_text_delta";
      const otherKey = `${event.agentId}:${otherKind}`;
      const other = this.pendingDeltas.get(otherKey);
      if (other) {
        this.pendingDeltas.delete(otherKey);
        this.writeLines([other.event]);
      }

      const key = `${event.agentId}:${event.type}`;
      const cur = this.pendingDeltas.get(key);
      if (cur) {
        cur.event = { ...cur.event, delta: cur.event.delta + event.delta, seq: event.seq, ts: event.ts };
        if (cur.event.delta.length >= DELTA_COALESCE_FLUSH_CHARS) {
          this.pendingDeltas.delete(key);
          this.writeLines([cur.event]);
        }
      } else {
        this.pendingDeltas.set(key, { event });
      }
    } else {
      // Flush buffered deltas for the relevant agent (or all agents on run lifecycle events)
      const targetAgent =
        "agentId" in event && typeof event.agentId === "string"
          ? event.agentId
          : undefined;
      if (
        event.type === "run_completed" ||
        event.type === "run_failed" ||
        event.type === "run_aborted"
      ) {
        this.flush();
      } else if (targetAgent) {
        this.flush(targetAgent);
      }
      this.writeLines([event]);
    }

    for (const listener of this.listeners) listener(event);
    return event;
  }

  subscribe(listener: (event: FlintEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  readAll(offset = 0, limit = Infinity) {
    this.flush();
    const start = Math.max(0, Math.trunc(offset));
    const events: FlintEvent[] = [];
    let total = 0;
    for (const event of persistedEvents(this.eventsFilePath)) {
      if (total >= start && events.length < limit) events.push(event);
      total += 1;
    }
    return { events, nextOffset: Math.min(start + events.length, total), total };
  }

  getLastSeq(): number {
    return this.seq;
  }
}
