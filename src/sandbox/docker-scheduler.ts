import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type SandboxInfraErrorCode =
  | "container_create_failed"
  | "container_start_timeout"
  | "container_start_failed"
  | "docker_daemon_unavailable"
  | "container_unhealthy";

/**
 * Typed infrastructure error for Docker/sandbox failures where the user command
 * did NOT execute normally (e.g., daemon congestion, startup timeout, unhealthy container).
 * Distinct from command execution timeouts (`timeout:N`) so neither Pi SDK nor Lead
 * misclassifies host Docker contention as a target code timeout or target `ENV_BLOCKED`.
 */
export class SandboxInfraError extends Error {
  readonly isSandboxInfraError = true as const;
  constructor(
    readonly code: SandboxInfraErrorCode,
    message: string,
  ) {
    super(`[Flint Sandbox Infra: ${code}] ${message}`);
    this.name = "SandboxInfraError";
  }
}

export function isSandboxInfraError(err: unknown): err is SandboxInfraError {
  return (
    err instanceof SandboxInfraError ||
    (typeof err === "object" &&
      err !== null &&
      "isSandboxInfraError" in err &&
      (err as { isSandboxInfraError?: unknown }).isSandboxInfraError === true)
  );
}

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * Abort-aware FIFO concurrency semaphore.
 * If a caller aborts while waiting in queue, it is removed immediately without leaking a slot.
 */
export class AsyncSemaphore {
  private activeCount = 0;
  private readonly queue: Waiter[] = [];

  constructor(private readonly maxConcurrency: number) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new Error(`Invalid semaphore concurrency: ${maxConcurrency}`);
    }
  }

  get active(): number {
    return this.activeCount;
  }

  get queued(): number {
    return this.queue.length;
  }

  get capacity(): number {
    return this.maxConcurrency;
  }

  async acquire(opts?: { signal?: AbortSignal; onWaitStart?: (position: number) => void }): Promise<() => void> {
    if (opts?.signal?.aborted) {
      throw new Error("aborted");
    }

    if (this.activeCount < this.maxConcurrency) {
      this.activeCount += 1;
      return this.makeRelease();
    }

    opts?.onWaitStart?.(this.queue.length + 1);

    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: () => {
          waiter.cleanup();
          resolve();
        },
        reject: (err) => {
          waiter.cleanup();
          reject(err);
        },
        cleanup: () => {
          if (opts?.signal) {
            opts.signal.removeEventListener("abort", onAbort);
          }
        },
      };

      const onAbort = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) {
          this.queue.splice(idx, 1);
          waiter.reject(new Error("aborted"));
        }
      };

      if (opts?.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
      this.queue.push(waiter);
    });

    return this.makeRelease();
  }

  async run<T>(
    fn: () => Promise<T>,
    opts?: { signal?: AbortSignal; onWaitStart?: (position: number) => void },
  ): Promise<T> {
    const release = await this.acquire(opts);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        next.resolve();
      } else {
        this.activeCount = Math.max(0, this.activeCount - 1);
      }
    };
  }
}

export interface HostDockerSchedulerOptions {
  maxConcurrentPrepares?: number;
  maxConcurrentCommits?: number;
  maxConcurrentStarts?: number;
}

export interface HostDockerPressureSnapshot {
  activePrepares: number;
  queuedPrepares: number;
  maxPrepares: number;
  activeCommits: number;
  queuedCommits: number;
  maxCommits: number;
  activeStarts: number;
  queuedStarts: number;
  maxStarts: number;
  recentStartMedianMs: number;
  recentStartMaxMs: number;
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/**
 * Process-global (cross-run) Docker host admission controller.
 * Separates heavy build installs (`prepareLane`), disk-intensive `docker commit` (`commitLane`, default 1),
 * and cold container startups (`startLane`) so concurrent multi-project runs on a shared Docker daemon
 * (including SATA HDD `/mnt/sata/docker`) never enter N-way overlay2/images.Store lock thrashing.
 */
export class HostDockerScheduler {
  readonly prepareLane: AsyncSemaphore;
  readonly commitLane: AsyncSemaphore;
  readonly startLane: AsyncSemaphore;
  private readonly startLatenciesMs: number[] = [];

  constructor(opts?: HostDockerSchedulerOptions) {
    this.prepareLane = new AsyncSemaphore(
      opts?.maxConcurrentPrepares ?? parsePositiveIntEnv("FLINT_DOCKER_MAX_CONCURRENT_PREPARES", 2),
    );
    this.commitLane = new AsyncSemaphore(
      opts?.maxConcurrentCommits ?? parsePositiveIntEnv("FLINT_DOCKER_MAX_CONCURRENT_COMMITS", 1),
    );
    this.startLane = new AsyncSemaphore(
      opts?.maxConcurrentStarts ?? parsePositiveIntEnv("FLINT_DOCKER_MAX_CONCURRENT_STARTS", 4),
    );
  }

  recordStartLatency(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.startLatenciesMs.push(Math.round(ms));
    if (this.startLatenciesMs.length > 24) {
      this.startLatenciesMs.shift();
    }
  }

  getPressure(): HostDockerPressureSnapshot {
    let median = 0;
    let max = 0;
    if (this.startLatenciesMs.length > 0) {
      const sorted = [...this.startLatenciesMs].sort((a, b) => a - b);
      median = sorted[Math.floor(sorted.length / 2)] ?? 0;
      max = sorted[sorted.length - 1] ?? 0;
    }
    return {
      activePrepares: this.prepareLane.active,
      queuedPrepares: this.prepareLane.queued,
      maxPrepares: this.prepareLane.capacity,
      activeCommits: this.commitLane.active,
      queuedCommits: this.commitLane.queued,
      maxCommits: this.commitLane.capacity,
      activeStarts: this.startLane.active,
      queuedStarts: this.startLane.queued,
      maxStarts: this.startLane.capacity,
      recentStartMedianMs: median,
      recentStartMaxMs: max,
    };
  }

  formatPressureSummary(): string {
    const p = this.getPressure();
    const busy =
      p.activeCommits > 0 ||
      p.queuedCommits > 0 ||
      p.queuedPrepares > 0 ||
      p.queuedStarts > 0 ||
      p.recentStartMedianMs >= 5000;
    if (!busy) return "";
    const parts = [
      `commits=${p.activeCommits}/${p.maxCommits}${p.queuedCommits > 0 ? ` (+${p.queuedCommits} queued)` : ""}`,
      `prepares=${p.activePrepares}/${p.maxPrepares}${p.queuedPrepares > 0 ? ` (+${p.queuedPrepares} queued)` : ""}`,
      `starts=${p.activeStarts}/${p.maxStarts}${p.queuedStarts > 0 ? ` (+${p.queuedStarts} queued)` : ""}`,
    ];
    if (p.recentStartMedianMs > 0) {
      parts.push(
        `container_start_p50=${(p.recentStartMedianMs / 1000).toFixed(1)}s (max ${(p.recentStartMaxMs / 1000).toFixed(1)}s)`,
      );
    }
    return parts.join(", ");
  }
}

export const hostDockerScheduler = new HostDockerScheduler();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function isNoSuchContainerError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? `${err.message} ${String((err as { stderr?: unknown }).stderr ?? "")}`
      : String(err);
  return /no such (?:container|object)/i.test(msg);
}

/**
 * Deterministically removes a container by ID or name and confirms it no longer exists.
 * Retries under transient Docker daemon/disk congestion so neither `Created` orphans nor
 * running ghost containers survive abort/timeout/cleanup.
 */
export async function removeContainerConfirmed(
  idOrName: string,
  opts?: { attempts?: number; timeoutMs?: number },
): Promise<boolean> {
  if (!idOrName) return true;
  const attempts = Math.max(1, opts?.attempts ?? 3);
  const timeoutMs = Math.max(5000, opts?.timeoutMs ?? 20_000);

  for (let i = 0; i < attempts; i += 1) {
    try {
      await execFileAsync("docker", ["rm", "-f", idOrName], { timeout: timeoutMs });
    } catch (err) {
      if (isNoSuchContainerError(err)) return true;
    }

    try {
      await execFileAsync("docker", ["inspect", "--format", "{{.Id}}", idOrName], { timeout: 10_000 });
      // Still exists — retry with brief backoff
    } catch (err) {
      if (isNoSuchContainerError(err)) return true;
    }

    if (i + 1 < attempts) {
      await sleep(700 * (i + 1));
    }
  }
  return false;
}

/**
 * Sweeps stale Flint containers (`Created` or exited/dead containers from crashed/aborted runs)
 * while strictly excluding any currently live run IDs.
 */
export async function reclaimOrphanedFlintContainers(opts?: {
  excludeRunIds?: Iterable<string>;
  includeLegacyCreated?: boolean;
}): Promise<{ removed: number; failed: number }> {
  const excluded = new Set<string>(opts?.excludeRunIds ?? []);
  const targets = new Set<string>();

  // 1. All label-managed containers whose run_id is not active
  try {
    const { stdout } = await execFileAsync(
      "docker",
      [
        "ps",
        "-a",
        "--filter",
        "label=flint.managed=true",
        "--format",
        "{{.ID}}\t{{.Label \"flint.run_id\"}}\t{{.State}}",
      ],
      { timeout: 15_000 },
    );
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [id, runId, state] = trimmed.split("\t");
      if (!id) continue;
      if (runId && excluded.has(runId)) continue;
      if (state === "created" || state === "exited" || state === "dead" || !runId) {
        targets.add(id);
      }
    }
  } catch {
    return { removed: 0, failed: 0 };
  }

  // 2. Optionally sweep legacy unlabeled Flint containers stuck in `Created` state
  if (opts?.includeLegacyCreated) {
    try {
      const { stdout } = await execFileAsync(
        "docker",
        [
          "ps",
          "-a",
          "--filter",
          "status=created",
          "--filter",
          "name=flint-",
          "--format",
          "{{.ID}}\t{{.Label \"flint.run_id\"}}",
        ],
        { timeout: 15_000 },
      );
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [id, runId] = trimmed.split("\t");
        if (!id) continue;
        if (runId && excluded.has(runId)) continue;
        targets.add(id);
      }
    } catch {
      // non-fatal
    }
  }

  let removed = 0;
  let failed = 0;
  for (const id of targets) {
    const ok = await removeContainerConfirmed(id, { attempts: 2, timeoutMs: 15_000 });
    if (ok) removed += 1;
    else failed += 1;
  }
  return { removed, failed };
}
