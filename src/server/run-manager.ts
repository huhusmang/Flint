import fs from "node:fs/promises";
import path from "node:path";
import type {
  AgentTraceItem,
  AgentTraceResponse,
  AskClaimRequest,
  AskClaimResponse,
  RunDetail,
  RunSummary,
  StartRunRequest,
  StartRunResponse,
  SteerRequest,
  SteerResponse,
} from "../api/contract.js";
import { buildAgentTrace, persistedEvents, readAgentTraceFromFile } from "../blackboard/events.js";
import { reclaimOrphanedFlintContainers } from "../sandbox/docker-scheduler.js";
import type {
  IAuditEventBus,
  IAuditOrchestrator,
  IBlackboardStore,
  IFlintRunner,
} from "../core-interfaces.js";
import type {
  AgentTaskRecord,
  AuditConfig,
  FlintEvent,
  LeadWorkState,
  VerificationRecord,
} from "../types.js";

type RunnerRun = Awaited<ReturnType<IFlintRunner["startAudit"]>>;

interface PriorWaveBaseline {
  agents: AgentTaskRecord[];
  lead?: {
    startedAt?: string;
    turns: number;
    costUsd: number;
    pricingKnown?: boolean;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    activeDurationSec: number;
    recentActions: AgentTaskRecord["recentActions"];
  };
}

interface LiveRunEntry {
  runId: string;
  auditDir: string;
  orchestrator: IAuditOrchestrator;
  eventBus: IAuditEventBus;
  blackboard: IBlackboardStore;
  config: Partial<AuditConfig>;
  startedAt: string;
  updatedAt: string;
  priorBaseline?: PriorWaveBaseline;
  unsubscribe: () => void;
}

export class RunManagerError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "RunManagerError";
  }
}

export class RunManager {
  private readonly liveRuns = new Map<string, LiveRunEntry>();
  /** Synchronous per-runId operation lock preventing concurrent resume / fresh-round / verifyClaim races. */
  private readonly pendingRunOps = new Set<string>();
  private readonly eventListeners = new Set<(runId: string, event: FlintEvent) => void>();
  private readonly runsUpdatedListeners = new Set<(runs: RunSummary[]) => void>();
  private readonly eventsCache = new Map<string, { fingerprint: string; events: FlintEvent[] }>();
  private readonly traceCache = new Map<string, { fingerprint: string; items: AgentTraceItem[] }>();
  private runsUpdateQueue: Promise<void> = Promise.resolve();

  constructor(private readonly runner: IFlintRunner) {
    // Reclaim orphaned `Created`/exited Flint containers left over from crashed/aborted prior runs on server startup.
    if (!process.env.VITEST) {
      void reclaimOrphanedFlintContainers({
        excludeRunIds: this.liveRuns.keys(),
        includeLegacyCreated: true,
      }).catch(() => {});
    }
  }

  async listRuns(): Promise<RunSummary[]> {
    const [live, persisted] = await Promise.all([
      Promise.all([...this.liveRuns.values()].map((entry) => this.getLiveSummary(entry))),
      this.runner.listPersistedRuns(),
    ]);
    const runs = new Map<string, RunSummary>();
    for (const run of live) runs.set(run.runId, run);
    for (const run of persisted) {
      if (!runs.has(run.runId)) runs.set(run.runId, run);
    }
    return [...runs.values()].sort((a, b) => {
      const timeDelta = timestamp(b.updatedAt || b.startedAt) - timestamp(a.updatedAt || a.startedAt);
      return timeDelta || b.runId.localeCompare(a.runId);
    });
  }

  async getRunDetail(runId: string): Promise<RunDetail | null> {
    const live = this.liveRuns.get(runId);
    if (live) {
      if (!isActiveState(live.orchestrator.getLeadWorkState())) {
        const persisted = await this.runner.inspectRunDir(live.auditDir).catch(() => null);
        if (persisted) return persisted;
      }
      return this.getLiveDetail(live);
    }
    const persisted = await this.findPersistedRun(runId);
    return persisted ? this.runner.inspectRunDir(persisted.auditDir) : null;
  }

  async getRunEvents(
    runId: string,
    offset = 0,
    limit = 500,
    excludeDeltas = false,
    excludeTelemetry = false,
  ): Promise<{ events: FlintEvent[]; nextOffset: number; total: number } | null> {
    validatePagination(offset, limit);
    const skipTypes: string[] = [];
    if (excludeDeltas) skipTypes.push("agent_text_delta", "agent_thinking_delta");
    if (excludeTelemetry) skipTypes.push("telemetry_updated");
    const skipSet = new Set(skipTypes);

    const live = this.liveRuns.get(runId);
    if (live) {
      if (skipSet.size === 0) return live.eventBus.readAll(offset, limit);
      const all = live.eventBus.readAll(0, Number.MAX_SAFE_INTEGER).events;
      const filtered = all.filter((e) => !skipSet.has(e.type));
      return {
        events: filtered.slice(offset, offset + limit),
        nextOffset: Math.min(offset + limit, filtered.length),
        total: filtered.length,
      };
    }

    const persisted = await this.findPersistedRun(runId);
    if (!persisted) return null;
    const auditDir = await realpathOrNull(persisted.auditDir);
    if (!auditDir) return { events: [], nextOffset: offset, total: 0 };

    let eventsPath: string;
    try {
      eventsPath = await fs.realpath(path.join(auditDir, "events.jsonl"));
      assertContained(auditDir, eventsPath);
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) return { events: [], nextOffset: offset, total: 0 };
      throw error;
    }

    const stat = await fs.stat(eventsPath);
    const cacheKey = `${eventsPath}|d=${excludeDeltas ? 1 : 0}|t=${excludeTelemetry ? 1 : 0}`;
    const fingerprint = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    const cached = this.eventsCache.get(cacheKey);
    let events: FlintEvent[];
    if (cached && cached.fingerprint === fingerprint) {
      events = cached.events;
    } else {
      events = [];
      for (const ev of persistedEvents(eventsPath, { skipTypes })) {
        events.push(ev);
      }
      if (excludeDeltas) {
        this.eventsCache.set(cacheKey, { fingerprint, events });
        if (this.eventsCache.size > 32) {
          const oldest = this.eventsCache.keys().next().value;
          if (oldest) this.eventsCache.delete(oldest);
        }
      }
    }

    return {
      events: events.slice(offset, offset + limit),
      nextOffset: Math.min(offset + limit, events.length),
      total: events.length,
    };
  }

  async getAgentTrace(runId: string, agentId: string): Promise<AgentTraceResponse | null> {
    const live = this.liveRuns.get(runId);
    if (live) {
      const all = live.eventBus.readAll(0, Number.MAX_SAFE_INTEGER).events;
      const items = buildAgentTrace(all, agentId);
      return { runId, agentId, totalItems: items.length, items };
    }

    const persisted = await this.findPersistedRun(runId);
    if (!persisted) return null;
    const auditDir = await realpathOrNull(persisted.auditDir);
    if (!auditDir) return { runId, agentId, totalItems: 0, items: [] };

    let eventsPath: string;
    try {
      eventsPath = await fs.realpath(path.join(auditDir, "events.jsonl"));
      assertContained(auditDir, eventsPath);
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) return { runId, agentId, totalItems: 0, items: [] };
      throw error;
    }

    const stat = await fs.stat(eventsPath);
    const cacheKey = `${eventsPath}|a=${agentId}`;
    const fingerprint = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    const cached = this.traceCache.get(cacheKey);
    let items: AgentTraceItem[];
    if (cached && cached.fingerprint === fingerprint) {
      items = cached.items;
    } else {
      items = readAgentTraceFromFile(eventsPath, agentId);
      this.traceCache.set(cacheKey, { fingerprint, items });
      if (this.traceCache.size > 64) {
        const oldest = this.traceCache.keys().next().value;
        if (oldest) this.traceCache.delete(oldest);
      }
    }

    return { runId, agentId, totalItems: items.length, items };
  }

  async startRun(req: StartRunRequest): Promise<StartRunResponse> {
    const run = await this.runner.startAudit(req);
    return this.registerRun(run, req);
  }

  private async withExclusiveRunOp<T>(runId: string, opName: string, fn: () => Promise<T>): Promise<T> {
    if (this.pendingRunOps.has(runId)) {
      throw new RunManagerError(
        `Another operation is already in progress for run ${runId}; retry ${opName} after it settles.`,
        409,
      );
    }
    this.pendingRunOps.add(runId);
    try {
      return await fn();
    } finally {
      this.pendingRunOps.delete(runId);
    }
  }

  async resumeRun(runId: string, opts?: { instruction?: string }): Promise<StartRunResponse> {
    return this.withExclusiveRunOp(runId, "resume", async () => {
      const existingLive = this.liveRuns.get(runId);
      if (existingLive && isActiveState(existingLive.orchestrator.getLeadWorkState())) {
        throw new RunManagerError("Run is already active; abort or wait for completion before resuming.", 409);
      }
      const auditDir = await this.requireAuditDir(runId);
      const priorBaseline = await this.capturePriorBaseline(runId, auditDir);
      const run = opts
        ? await this.runner.resumeAudit(auditDir, opts)
        : await this.runner.resumeAudit(auditDir);
      return this.registerRun(run, undefined, priorBaseline);
    });
  }

  async freshRoundRun(runId: string, overrides?: Partial<StartRunRequest>): Promise<StartRunResponse> {
    return this.withExclusiveRunOp(runId, "fresh-round", async () => {
      const existingLive = this.liveRuns.get(runId);
      if (existingLive && isActiveState(existingLive.orchestrator.getLeadWorkState())) {
        throw new RunManagerError("Run is already active; abort or wait for completion before starting a fresh round.", 409);
      }
      const auditDir = await this.requireAuditDir(runId);
      const priorBaseline = await this.capturePriorBaseline(runId, auditDir);
      const run = await this.runner.startFreshRound(auditDir, overrides);
      return this.registerRun(run, overrides, priorBaseline);
    });
  }

  async abortRun(runId: string, reason?: string): Promise<boolean> {
    const live = this.liveRuns.get(runId);
    if (!live) return false;
    await live.orchestrator.abort(reason ?? "Aborted by user");
    live.updatedAt = new Date().toISOString();
    this.queueRunsUpdated();
    return true;
  }

  async steerRun(runId: string, req: SteerRequest): Promise<SteerResponse> {
    const live = this.liveRuns.get(runId);
    if (!live) throw new RunManagerError("Run not found or is not live", 404);
    const behavior = req.behavior ?? "steer";
    try {
      const result = await live.orchestrator.deliverHumanPrompt(req.message, behavior, req.targetAgentId);
      return { ok: true, ...result };
    } catch (error) {
      throw new RunManagerError(error instanceof Error ? error.message : String(error), 400);
    }
  }

  async cancelAgent(runId: string, agentId: string, reason?: string): Promise<boolean> {
    const live = this.liveRuns.get(runId);
    if (!live) return false;
    return live.orchestrator.cancelAgent(agentId, reason ?? "Cancelled by user");
  }

  async readBlackboardFile(
    runId: string,
    relPath: string,
  ): Promise<{ relPath: string; content: string } | null> {
    validateRelativeFilePath(relPath);
    const live = this.liveRuns.get(runId);
    const auditDir = live?.auditDir ?? (await this.findPersistedRun(runId))?.auditDir;
    if (!auditDir) throw new RunManagerError("Run not found", 404);

    const root = await fs.realpath(auditDir);
    let target: string;
    try {
      target = await fs.realpath(path.resolve(root, relPath));
      assertContained(root, target);
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) return null;
      if (error instanceof RunManagerError) throw error;
      throw error;
    }

    if (live) {
      try {
        return await live.blackboard.readSafeFile(relPath);
      } catch (error) {
        if (isErrorCode(error, "ENOENT")) return null;
        throw error;
      }
    }
    return { relPath, content: await fs.readFile(target, "utf8") };
  }

  async askClaim(runId: string, claimId: string, req: AskClaimRequest): Promise<AskClaimResponse> {
    const auditDir = await this.requireAuditDir(runId);
    const entry = await this.runner.askClaim(auditDir, claimId, req.question, req.role);
    return { claimId, entry };
  }

  async verifyClaim(runId: string, claimId: string): Promise<VerificationRecord> {
    return this.withExclusiveRunOp(runId, "verify", async () => {
      const existingLive = this.liveRuns.get(runId);
      if (existingLive && isActiveState(existingLive.orchestrator.getLeadWorkState())) {
        throw new RunManagerError(
          "Run is currently active; wait for completion or abort before running on-demand verification.",
          409,
        );
      }
      const auditDir = await this.requireAuditDir(runId);
      return this.runner.verifyClaim(auditDir, claimId);
    });
  }

  subscribeEvents(listener: (runId: string, event: FlintEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  subscribeRunsUpdated(listener: (runs: RunSummary[]) => void): () => void {
    this.runsUpdatedListeners.add(listener);
    return () => this.runsUpdatedListeners.delete(listener);
  }

  async shutdown(options: { abortRuns?: boolean } = {}): Promise<void> {
    try {
      if (options.abortRuns) {
        await Promise.all(
          [...this.liveRuns.values()]
            .filter((entry) => isActiveState(entry.orchestrator.getLeadWorkState()))
            .map((entry) => entry.orchestrator.abort("Flint server shutting down")),
        );
      }
    } finally {
      for (const entry of this.liveRuns.values()) entry.unsubscribe();
      this.liveRuns.clear();
      this.eventListeners.clear();
      this.runsUpdatedListeners.clear();
      await this.runsUpdateQueue;
    }
  }

  private async capturePriorBaseline(
    runId: string,
    auditDir: string,
  ): Promise<PriorWaveBaseline | undefined> {
    let detail = await this.runner.inspectRunDir(auditDir).catch(() => null);
    if (!detail) {
      const existingLive = this.liveRuns.get(runId);
      if (existingLive) {
        detail = await this.getLiveDetail(existingLive).catch(() => null);
      }
    }
    if (!detail) return undefined;

    const priorAgents = detail.agents
      .filter((a) => a.agentId !== "lead")
      .map((a) => ({ ...a, recentActions: [...(a.recentActions ?? [])] }));
    const priorLead = detail.agents.find((a) => a.agentId === "lead");
    const elapsedFallback = detail.telemetry.elapsedSec || detail.summary.elapsedSec || 0;
    const priorLeadActiveSec =
      typeof priorLead?.activeDurationSec === "number"
        ? priorLead.activeDurationSec
        : elapsedFallback;

    return {
      agents: priorAgents,
      ...(priorLead
        ? {
            lead: {
              startedAt: priorLead.startedAt ?? detail.summary.startedAt,
              turns: priorLead.turns ?? 0,
              costUsd: priorLead.costUsd ?? 0,
              pricingKnown: priorLead.pricingKnown,
              inputTokens: priorLead.inputTokens ?? 0,
              outputTokens: priorLead.outputTokens ?? 0,
              cacheReadTokens: priorLead.cacheReadTokens ?? 0,
              cacheWriteTokens: priorLead.cacheWriteTokens ?? 0,
              activeDurationSec: priorLeadActiveSec,
              recentActions: [...(priorLead.recentActions ?? [])],
            },
          }
        : {}),
    };
  }

  private mergeAgentsWithBaseline(entry: LiveRunEntry): AgentTaskRecord[] {
    const liveAgents = entry.orchestrator.getAgents();
    const baseline = entry.priorBaseline;
    if (!baseline) return liveAgents;

    const subagentsById = new Map<string, AgentTaskRecord>();
    for (const agent of baseline.agents) {
      subagentsById.set(agent.agentId, {
        ...agent,
        recentActions: [...(agent.recentActions ?? [])],
      });
    }

    let liveLead: AgentTaskRecord | undefined;
    for (const agent of liveAgents) {
      if (agent.agentId === "lead") {
        liveLead = agent;
      } else {
        subagentsById.set(agent.agentId, {
          ...agent,
          recentActions: [...(agent.recentActions ?? [])],
        });
      }
    }

    const result: AgentTaskRecord[] = [];
    if (liveLead) {
      const priorLead = baseline.lead;
      if (priorLead) {
        const active = isActiveState(entry.orchestrator.getLeadWorkState());
        const waveStart = liveLead.waveStartedAt ?? liveLead.startedAt;
        const finishedWaveSec =
          !active && waveStart && liveLead.finishedAt
            ? Math.max(0, Math.floor((Date.parse(liveLead.finishedAt) - Date.parse(waveStart)) / 1000))
            : 0;
        const pricingKnown =
          priorLead.pricingKnown === false || liveLead.pricingKnown === false
            ? false
            : (liveLead.pricingKnown ?? priorLead.pricingKnown);
        result.push({
          ...liveLead,
          startedAt: priorLead.startedAt ?? liveLead.startedAt,
          waveStartedAt: active ? waveStart : undefined,
          activeDurationSec: active
            ? priorLead.activeDurationSec
            : priorLead.activeDurationSec + finishedWaveSec,
          turns: priorLead.turns + (liveLead.turns ?? 0),
          costUsd: priorLead.costUsd + (liveLead.costUsd ?? 0),
          pricingKnown,
          inputTokens: priorLead.inputTokens + (liveLead.inputTokens ?? 0),
          outputTokens: priorLead.outputTokens + (liveLead.outputTokens ?? 0),
          cacheReadTokens: priorLead.cacheReadTokens + (liveLead.cacheReadTokens ?? 0),
          cacheWriteTokens: priorLead.cacheWriteTokens + (liveLead.cacheWriteTokens ?? 0),
          recentActions: [...priorLead.recentActions, ...(liveLead.recentActions ?? [])].slice(-50),
        });
      } else {
        result.push({ ...liveLead });
      }
    }
    result.push(...subagentsById.values());
    return result;
  }

  private async registerRun(
    run: RunnerRun,
    request?: Partial<StartRunRequest>,
    priorBaseline?: PriorWaveBaseline,
  ): Promise<StartRunResponse> {
    const previous = this.liveRuns.get(run.runId);
    previous?.unsubscribe();

    const now = new Date().toISOString();
    const entry: LiveRunEntry = {
      runId: run.runId,
      auditDir: run.auditDir,
      orchestrator: run.orchestrator,
      eventBus: run.eventBus,
      blackboard: run.blackboard,
      config: {
        runId: run.runId,
        auditDir: run.auditDir,
        repoPath: request?.repoPath,
        budgetUsd: request?.budgetUsd,
        wallClockMinutes: request?.wallClockMinutes,
        maxConcurrentAgents: request?.maxConcurrentAgents,
        enableDynamicVerification: request?.enableDynamicVerification,
        freshRound: request?.freshRound,
      },
      startedAt: priorBaseline?.lead?.startedAt ?? now,
      updatedAt: now,
      priorBaseline,
      unsubscribe: () => undefined,
    };

    entry.unsubscribe = run.eventBus.subscribe((event) => {
      entry.updatedAt = new Date().toISOString();
      for (const listener of this.eventListeners) {
        try {
          listener(run.runId, event);
        } catch {
          // A transport listener must not interrupt the audit event bus.
        }
      }
      if (event.type === "run_completed" || event.type === "run_failed" || event.type === "run_aborted") {
        this.queueRunsUpdated();
      }
    });
    this.liveRuns.set(run.runId, entry);

    try {
      const meta = await run.blackboard.loadRunMeta();
      if (meta?.config) entry.config = { ...entry.config, ...meta.config };
      if (meta?.startedAt && (!entry.startedAt || timestamp(meta.startedAt) < timestamp(entry.startedAt))) {
        entry.startedAt = meta.startedAt;
      }
      if (meta?.updatedAt) entry.updatedAt = meta.updatedAt;
    } catch {
      // Some lightweight runner implementations do not persist metadata eagerly.
    }

    const finalize = async (): Promise<void> => {
      entry.updatedAt = new Date().toISOString();
      if (
        this.liveRuns.get(run.runId) === entry &&
        !isActiveState(entry.orchestrator.getLeadWorkState())
      ) {
        const persisted = await this.runner.inspectRunDir(entry.auditDir).catch(() => null);
        if (persisted && this.liveRuns.get(run.runId) === entry) {
          entry.unsubscribe();
          this.liveRuns.delete(run.runId);
        }
      }
      this.queueRunsUpdated();
    };
    void run.done.then(finalize, finalize);
    this.queueRunsUpdated();
    return {
      runId: run.runId,
      auditDir: run.auditDir,
      status: run.orchestrator.getLeadWorkState(),
    };
  }

  private async getLiveSummary(entry: LiveRunEntry): Promise<RunSummary> {
    const meta = await entry.blackboard.loadRunMeta().catch(() => null);
    return this.buildLiveSummary(entry, meta);
  }

  private buildLiveSummary(
    entry: LiveRunEntry,
    meta: Awaited<ReturnType<IBlackboardStore["loadRunMeta"]>>,
  ): RunSummary {
    const telemetry = entry.orchestrator.getTelemetry();
    const status = entry.orchestrator.getLeadWorkState();
    const config = meta?.config ?? entry.config;
    const liveError =
      status === "failed" || status === "aborted"
        ? (entry.orchestrator.getAgent("lead")?.error?.trim() || meta?.error?.trim() || undefined)
        : undefined;
    return {
      runId: entry.runId,
      repoPath: meta?.repoPath ?? config.repoPath ?? "",
      repoGitBranch: meta?.repoGitBranch,
      repoGitHead: meta?.repoGitHead,
      auditDir: entry.auditDir,
      status,
      ...(liveError ? { error: liveError } : {}),
      startedAt: meta?.startedAt ?? entry.startedAt,
      updatedAt: entry.updatedAt,
      freshRound: meta?.freshRound ?? config.freshRound ?? false,
      sameFamilyWarning: telemetry.sameFamilyWarning,
      totalCostUsd: telemetry.totalCostUsd,
      budgetUsd: telemetry.budgetUsd,
      totalTokens:
        (telemetry.totalInputTokens ?? 0) +
        (telemetry.totalOutputTokens ?? 0) +
        (telemetry.totalCacheReadTokens ?? 0) +
        (telemetry.totalCacheWriteTokens ?? 0) || undefined,
      hasUnpricedUsage: telemetry.hasUnpricedUsage,
      factsCount: telemetry.factsCount,
      claimsCount: telemetry.claims.total,
      staticPassCount: telemetry.claims.passed,
      confirmedCount: telemetry.verified.confirmed,
      refutedCount: telemetry.verified.refuted,
      envBlockedCount: telemetry.verified.envBlocked,
      ...(telemetry.elapsedSec > 0 ? { elapsedSec: telemetry.elapsedSec } : {}),
      activeAgents: telemetry.activeAgents,
      queuedAgents: telemetry.queuedAgents,
      isLive: isActiveState(status),
    };
  }

  private async getLiveDetail(entry: LiveRunEntry): Promise<RunDetail> {
    const [meta, facts, claims, notes, reportMarkdown, events] = await Promise.all([
      entry.blackboard.loadRunMeta().catch(() => null),
      entry.blackboard.listFacts(true),
      entry.blackboard.listClaims(true),
      entry.blackboard.listNotes(false),
      entry.blackboard.readReport().catch(() => ""),
      Promise.resolve().then(() => entry.eventBus.readAll(0, 0)),
    ]);
    return {
      summary: this.buildLiveSummary(entry, meta),
      config: meta?.config ?? entry.config,
      telemetry: entry.orchestrator.getTelemetry(),
      agents: this.mergeAgentsWithBaseline(entry),
      facts,
      claims,
      notes,
      reportMarkdown,
      eventsCount: events.total,
    };
  }

  private async findPersistedRun(runId: string): Promise<RunSummary | undefined> {
    const runs = await this.runner.listPersistedRuns();
    return runs.find((run) => run.runId === runId);
  }

  private async requireAuditDir(runId: string): Promise<string> {
    const live = this.liveRuns.get(runId);
    if (live) return live.auditDir;
    const persisted = await this.findPersistedRun(runId);
    if (!persisted) throw new RunManagerError("Run not found", 404);
    return persisted.auditDir;
  }

  private queueRunsUpdated(): void {
    this.runsUpdateQueue = this.runsUpdateQueue.then(async () => {
      if (this.runsUpdatedListeners.size === 0) return;
      let runs: RunSummary[];
      try {
        runs = await this.listRuns();
      } catch {
        return;
      }
      for (const listener of this.runsUpdatedListeners) {
        try {
          listener(runs);
        } catch {
          // A disconnected WebSocket listener must not break future updates.
        }
      }
    });
  }
}

function isActiveState(status: LeadWorkState): boolean {
  return status !== "completed" && status !== "failed" && status !== "aborted";
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function validatePagination(offset: number, limit: number): void {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 0) {
    throw new RunManagerError("offset and limit must be non-negative integers", 400);
  }
}

function validateRelativeFilePath(relPath: string): void {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) {
    throw new RunManagerError("A valid relative file path is required", 400);
  }
  if (path.isAbsolute(relPath) || path.win32.isAbsolute(relPath)) {
    throw new RunManagerError("Absolute paths are not allowed", 403);
  }
  if (relPath.split("/").includes("..")) {
    throw new RunManagerError("Path traversal is not allowed", 403);
  }
}

function assertContained(root: string, target: string): void {
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new RunManagerError("Path escapes the audit directory", 403);
  }
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return null;
    throw error;
  }
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
