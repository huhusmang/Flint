import type { AgentTaskRecord, ChildTaskStatus } from "../types.js";
import { isTransientProviderGenerationFault } from "../session/context-limits.js";

export interface QueuedTaskExecution {
  record: AgentTaskRecord;
  /** Lower number = dequeued earlier when a concurrency slot frees (stable FIFO within same priority; never preempts running tasks). Default: 50. */
  priority?: number;
  run: (signal: AbortSignal) => Promise<string>;
  cancelActive?: () => Promise<void>;
}

export interface TaskQueueCallbacks {
  onQueued?: (record: AgentTaskRecord) => void;
  onStarted?: (record: AgentTaskRecord) => void;
  onCompleted?: (record: AgentTaskRecord, summary: string) => void;
  onFailed?: (record: AgentTaskRecord, error: string) => void;
  onCancelled?: (record: AgentTaskRecord, reason: string) => void;
}

interface InternalSlot {
  exec: QueuedTaskExecution;
  priority: number;
  seq: number;
  abortController: AbortController;
  resolveDone: (record: AgentTaskRecord) => void;
  donePromise: Promise<AgentTaskRecord>;
  cancelledReason?: string;
}

const TRANSIENT_ERROR_RE = /\b(429|502|503|504|rate.?limit|overloaded|econnreset|etimedout|socket hang up)\b/i;

export async function withExponentialBackoff<T>(
  fn: () => Promise<T>,
  opts: { maxAttempts?: number; baseDelayMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 4;
  const baseDelayMs = opts.baseDelayMs ?? 800;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (opts.signal?.aborted) {
      throw new Error("aborted");
    }
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        attempt >= maxAttempts ||
        (!TRANSIENT_ERROR_RE.test(msg) && !isTransientProviderGenerationFault(msg)) ||
        opts.signal?.aborted
      ) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 250);
      const delay = baseDelayMs * 2 ** (attempt - 1) + jitter;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delay);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
  throw lastError;
}

/**
 * Multica-inspired explicit concurrency slot queue:
 * Lifecycle: queued -> running -> completed | failed | cancelled
 * - Enforces `maxConcurrent` active child tasks without rejecting bursts.
 * - Immediately backfills freed slots upon completion, failure, or cancellation.
 * - Cancelling a `queued` task transitions it immediately in 0ms with $0 cost.
 */
export class TaskQueue {
  private readonly maxConcurrent: number;
  private readonly callbacks: TaskQueueCallbacks;
  private readonly slots = new Map<string, InternalSlot>();
  private readonly pendingQueue: InternalSlot[] = [];
  private readonly runningSet = new Set<string>();
  private enqueueSeq = 0;

  constructor(maxConcurrent: number, callbacks: TaskQueueCallbacks = {}) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.callbacks = callbacks;
  }

  enqueue(exec: QueuedTaskExecution): Promise<AgentTaskRecord> {
    let resolveDone!: (record: AgentTaskRecord) => void;
    const donePromise = new Promise<AgentTaskRecord>((resolve) => {
      resolveDone = resolve;
    });

    exec.record.status = "queued";
    const priority = typeof exec.priority === "number" && Number.isFinite(exec.priority) ? exec.priority : 50;
    const slot: InternalSlot = {
      exec,
      priority,
      seq: ++this.enqueueSeq,
      abortController: new AbortController(),
      resolveDone,
      donePromise,
    };

    this.slots.set(exec.record.agentId, slot);
    // Stable priority insertion: smaller priority runs first; ties stay strict FIFO.
    let insertAt = this.pendingQueue.length;
    for (let i = 0; i < this.pendingQueue.length; i += 1) {
      if (slot.priority < this.pendingQueue[i].priority) {
        insertAt = i;
        break;
      }
    }
    this.pendingQueue.splice(insertAt, 0, slot);
    this.callbacks.onQueued?.(exec.record);

    this.drain();
    return donePromise;
  }

  getRecord(agentId: string): AgentTaskRecord | undefined {
    return this.slots.get(agentId)?.exec.record;
  }

  getAllRecords(): AgentTaskRecord[] {
    return [...this.slots.values()].map((s) => s.exec.record);
  }

  getActiveCount(): number {
    return this.runningSet.size;
  }

  getQueuedCount(): number {
    return this.pendingQueue.length;
  }

  hasUnsettledWork(): boolean {
    return this.runningSet.size > 0 || this.pendingQueue.length > 0;
  }

  isCancelling(agentId: string): boolean {
    const slot = this.slots.get(agentId);
    return Boolean(slot && (slot.cancelledReason || slot.abortController.signal.aborted));
  }

  waitFor(agentId: string): Promise<AgentTaskRecord | undefined> {
    const slot = this.slots.get(agentId);
    return slot ? slot.donePromise : Promise.resolve(undefined);
  }

  async waitAllSettled(): Promise<void> {
    await Promise.all([...this.slots.values()].map((s) => s.donePromise));
  }

  async cancel(agentId: string, reason: string): Promise<boolean> {
    const slot = this.slots.get(agentId);
    if (!slot) return false;

    const status = slot.exec.record.status;
    if (status === "completed" || status === "failed" || status === "cancelled" || slot.cancelledReason) {
      return false;
    }

    slot.cancelledReason = reason;

    // Case 1: Still queued -> 0ms, $0 cancellation!
    const qIdx = this.pendingQueue.indexOf(slot);
    if (qIdx >= 0) {
      this.pendingQueue.splice(qIdx, 1);
      this.transitionTerminal(slot, "cancelled", undefined, reason);
      this.drain();
      return true;
    }

    // Case 2: Currently running -> abort signal + session cancel hook
    slot.abortController.abort();
    if (slot.exec.cancelActive) {
      await slot.exec.cancelActive().catch(() => {});
    }
    return true;
  }

  async cancelAll(reason: string): Promise<void> {
    // Cancel queued first so they never get promoted during drain
    const queuedIds = this.pendingQueue.map((s) => s.exec.record.agentId);
    for (const id of queuedIds) {
      await this.cancel(id, reason);
    }
    const runningIds = [...this.runningSet];
    await Promise.all(runningIds.map((id) => this.cancel(id, reason)));
  }

  private drain(): void {
    while (this.runningSet.size < this.maxConcurrent && this.pendingQueue.length > 0) {
      const slot = this.pendingQueue.shift()!;
      if (slot.exec.record.status !== "queued") continue;

      const { record } = slot.exec;
      record.status = "running";
      record.startedAt = new Date().toISOString();
      this.runningSet.add(record.agentId);
      this.callbacks.onStarted?.(record);

      void this.executeSlot(slot);
    }
  }

  private async executeSlot(slot: InternalSlot): Promise<void> {
    const { exec, abortController } = slot;
    try {
      const summary = await exec.run(abortController.signal);
      if (slot.cancelledReason || abortController.signal.aborted) {
        this.transitionTerminal(slot, "cancelled", undefined, slot.cancelledReason ?? "Cancelled");
      } else {
        this.transitionTerminal(slot, "completed", summary);
      }
    } catch (err) {
      if (slot.cancelledReason || abortController.signal.aborted) {
        this.transitionTerminal(slot, "cancelled", undefined, slot.cancelledReason ?? "Cancelled");
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        this.transitionTerminal(slot, "failed", undefined, msg);
      }
    } finally {
      this.runningSet.delete(exec.record.agentId);
      this.drain();
    }
  }

  private transitionTerminal(
    slot: InternalSlot,
    status: Extract<ChildTaskStatus, "completed" | "failed" | "cancelled">,
    summary?: string,
    errorOrReason?: string,
  ): void {
    const rec = slot.exec.record;
    if (rec.status === "completed" || rec.status === "failed" || rec.status === "cancelled") {
      return;
    }
    rec.status = status;
    rec.finishedAt = new Date().toISOString();
    if (status === "completed") {
      rec.summary = summary ?? "";
      this.callbacks.onCompleted?.(rec, rec.summary);
    } else if (status === "cancelled") {
      rec.error = errorOrReason ?? "Cancelled";
      this.callbacks.onCancelled?.(rec, rec.error);
    } else {
      rec.error = errorOrReason ?? "Unknown error";
      this.callbacks.onFailed?.(rec, rec.error);
    }
    slot.resolveDone(rec);
  }
}
