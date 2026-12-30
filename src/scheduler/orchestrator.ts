import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  AgentTaskRecord,
  AuditConfig,
  ClaimRecord,
  DeliveryBehavior,
  FactRecord,
  LeadWorkState,
  RoleName,
  SkillInfo,
  TelemetrySnapshot,
} from "../types.js";
import type {
  IAuditEventBus,
  IAuditOrchestrator,
  IBlackboardStore,
  ITelemetryTracker,
  VerifierSandboxRuntime,
} from "../core-interfaces.js";
import type { AgentSession, AgentSessionFactory, SessionStreamEvent } from "../session/types.js";
import { inferModelFamily, isSameFamilyAdversary, resolveRoleConfig, stripSecretsFromRoles } from "../config.js";
import { ensureModelsCatalogFreshInBackground } from "../pricing.js";
import {
  BlackboardStore,
  parseAdversaryReport,
} from "../blackboard/store.js";
import {
  finalizeClaimVerification,
  reviewLocalFixPatchWithAdversary,
} from "../blackboard/verification-finalize.js";
import { persistedEvents } from "../blackboard/events.js";
import { generateAuditReport } from "../report.js";
import { TaskQueue, withExponentialBackoff } from "./queue.js";
import {
  createInvestigatorProbeHandler,
  createLeadToolHandlers,
  createProvisionerTools,
  createVerifierPrepareHandler,
  createVerifierReplayCheckHandler,
  type SpawnAgentParams,
} from "../tools/handlers.js";

export interface WatchdogConfig {
  checkIntervalMs?: number;
  idleStallMs?: number;
  toolSilentStallMs?: number;
  toolLongRunCheckMs?: number;
  consecutiveToolErrorThreshold?: number;
  consecutivePrepareErrorThreshold?: number;
  baseCooldownMs?: number;
  interruptConfirmMs?: number;
}

export interface AuditOrchestratorDeps {
  config: AuditConfig;
  blackboard: IBlackboardStore;
  eventBus: IAuditEventBus;
  telemetry: ITelemetryTracker;
  sessionFactory: AgentSessionFactory;
  sandboxRuntime?: VerifierSandboxRuntime;
  buildSystemPrompt: (opts: {
    role: RoleName;
    agentId: string;
    claimId?: string;
    isProbe?: boolean;
    isChallenger?: boolean;
  }) => string;
  getSkillsForRole: (role: RoleName) => SkillInfo[];
  isResume?: boolean;
  resumeBrief?: string;
  /** True when TelemetryTracker was seeded with prior-wave baselines so snapshots are already cumulative. */
  cumulativeTelemetry?: boolean;
  promptRepoPath?: string;
  watchdog?: WatchdogConfig;
  /** Debounce window (ms) for coalescing wake events steered into a running Lead. Default: 250ms. */
  activeWakeDebounceMs?: number;
  /** Max time (ms) to wait for cancelled children to finish cleanup when Lead fails. Default: 15000ms. */
  failStopTimeoutMs?: number;
}

type WatchdogAlertReason = "failure_loop" | "tool_stall" | "idle_stall";

interface WakeSignalItem {
  priority: "human" | "budget" | "watchdog" | "child";
  text: string;
}

interface LeadPendingSteer {
  text: string;
  isHuman: boolean;
  priority: WakeSignalItem["priority"];
}

interface ActiveToolTrack {
  toolCallId: string;
  toolName: string;
  argsPreview: string;
  startedAtMs: number;
  lastOutputAtMs: number;
  liveTailLines: string[];
}

interface ChildErrorEntry {
  ts: string;
  toolName: string;
  detail: string;
}

interface ActiveChildState {
  session?: AgentSession;
  record: AgentTaskRecord;
  capturedClaimVersion?: number;
  targetClaimRelPath?: string;
  pendingSteers: string[];
  pendingInterruptPrompt: string | null;
  softBudgetWarned: boolean;
  hardBudgetAborted: boolean;
  writtenRelPaths: Array<{
    kind: "fact" | "claim" | "note" | "verified" | "env_note";
    relPath: string;
  }>;
  startedAtMs: number;
  lastActivityAtMs: number;
  activeTools: Map<string, ActiveToolTrack>;
  toolFallbackSeq: number;
  consecutiveToolErrors: number;
  consecutivePrepareErrors: number;
  lastAlertedPrepareErrorCount: number;
  hasPrepareSucceeded: boolean;
  recentErrors: ChildErrorEntry[];
  artifactsWritten: string[];
  wroteClaim: boolean;
  currentTurnText: string;
  terminalTurnText: string;
  lastAssistantSnippet: string;
  toolCallCounts: Map<string, number>;
  lastStopReason?: string;
  watchdogCooldown: Record<WatchdogAlertReason, { count: number; nextAllowedAtMs: number }>;
}

/**
 * Pure diagnostic receipt builder when a subagent exits without writing a terminal prose answer.
 * Surfaces objective execution facts (turns, tool counts, stopReason, written artifacts, last error)
 * so Lead never mistakes an aborted/truncated empty exit for a clean completion.
 */
export function describeEmptyChildDelivery(input: {
  role: RoleName;
  turns: number;
  toolCallCounts: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  stopReason?: string;
  artifactsWritten: readonly string[];
  recentErrors?: ReadonlyArray<{ toolName: string; detail: string }>;
}): string {
  const entries =
    input.toolCallCounts instanceof Map
      ? [...input.toolCallCounts.entries()]
      : Object.entries(input.toolCallCounts);
  const totalTools = entries.reduce((sum, [, count]) => sum + count, 0);

  const parts: string[] = [
    `[INCOMPLETE — empty final response] Subagent (${input.role}) ended without writing a final answer.`,
  ];

  if (totalTools > 0) {
    const breakdown = entries
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, count]) => (count > 1 ? `${name}×${count}` : name))
      .join(", ");
    parts.push(`Executed ${totalTools} tool call(s) across ${input.turns} turn(s): ${breakdown}.`);
  } else {
    parts.push(`Executed 0 tool calls across ${input.turns} turn(s).`);
  }

  if (input.stopReason) {
    if (input.stopReason === "length") {
      parts.push("Finish reason: length (hit output token limit mid-response — consider re-running with a narrower scope).");
    } else {
      parts.push(`Finish reason: ${input.stopReason}.`);
    }
  }

  if (input.artifactsWritten.length > 0) {
    parts.push(`Written artifacts: ${input.artifactsWritten.join(", ")}.`);
  }

  const lastErr = input.recentErrors && input.recentErrors.length > 0
    ? input.recentErrors[input.recentErrors.length - 1]
    : undefined;
  if (lastErr) {
    const snippet = lastErr.detail.replace(/\s+/g, " ").trim();
    parts.push(`Last tool error (${lastErr.toolName}): ${snippet}.`);
  }

  parts.push("Treat as INCOMPLETE: inspect any written artifacts or follow up / re-dispatch with narrower instructions.");
  return parts.join(" ");
}

function seedChildCounterFromEvents(eventsFilePath: string): number {
  let maxId = 0;
  try {
    for (const ev of persistedEvents(eventsFilePath)) {
      const candidate =
        ev.type === "agent_queued"
          ? ev.agent.agentId
          : "agentId" in ev && typeof ev.agentId === "string"
            ? ev.agentId
            : undefined;
      if (!candidate) continue;
      const m = candidate.match(/^(?:inv|adv|env|ver)-(\d+)$/);
      if (m) maxId = Math.max(maxId, Number(m[1]));
    }
  } catch {
    // fresh audit dir without events.jsonl yet
  }
  return maxId;
}

const execFileAsync = promisify(execFile);

async function readRepoRevision(repoPath: string): Promise<{ repoGitHead?: string; repoGitBranch?: string }> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoPath, "rev-parse", "HEAD", "--abbrev-ref", "HEAD"], {
      timeout: 2000,
    });
    const [sha, branch] = stdout.trim().split("\n");
    return {
      repoGitHead: /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(sha) ? sha : undefined,
      repoGitBranch: branch && branch !== "HEAD" ? branch : undefined,
    };
  } catch {
    return { repoGitHead: undefined, repoGitBranch: undefined };
  }
}

function extractFlintPhase(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/\[flint\]\s+phase=([a-z0-9_-]+)/i);
    if (m) return m[1];
  }
  return undefined;
}

/**
 * Flint V1 Reactive Multi-Agent Orchestrator:
 * - T3 Code + Paseo reactive wakeup (`working` <-> `waiting_for_children` -> `completed`)
 * - Four wake sources (Human Steer highest priority, Child completion, Budget threshold, Idle check)
 * - Exact unread-steer tracking via `user_message_started` events (P1-11)
 * - Clean non-racing `interrupt` delivery via abort + next-loop prompt (P0-9)
 * - Hard budget enforcement refusing spawns and limiting Lead to 1 wrap-up turn (P1-2)
 * - Guaranteed artifact indexing in `finally` even for cancelled children (P1-3)
 * - Complete Adversary isolation (zero history, hidden notes/, ALL prompts forbidden, version-locked)
 * - Mandatory Verifier Deterministic Replay gate before `CONFIRMED` (P0-2)
 */
export class AuditOrchestrator implements IAuditOrchestrator {
  readonly runId: string;
  private readonly deps: AuditOrchestratorDeps;
  private readonly queue: TaskQueue;
  private readonly sameFamilyWarning: boolean;

  private leadWorkState: LeadWorkState = "idle";
  private leadSession: AgentSession | null = null;
  private activeCoverageReviewSession: AgentSession | null = null;
  private leadRecord: AgentTaskRecord;
  private readonly activeChildren = new Map<string, ActiveChildState>();
  private readonly inspectedInCurrentLeadTurn = new Set<string>();
  private leadTurnHasHumanDirective = false;
  private childCounter: number;
  private probeCounter = 0;

  private readonly wakeInbox: WakeSignalItem[] = [];
  private wakeResolver: (() => void) | null = null;
  private activeWakeFlushTimer: NodeJS.Timeout | null = null;
  private readonly activeWakeDebounceMs: number;
  private readonly failStopTimeoutMs: number;
  private leadPendingSteers: LeadPendingSteer[] = [];
  private leadPendingInterruptPrompt: string | null = null;
  private globalBudgetSoftWarned = false;
  private globalBudgetHardHit = false;
  private leadHardBudgetWrapUpDone = false;
  private coverageSelfCheckDone = false;
  private hasSpawnedInvestigatorThisRun = false;
  private aborted = false;
  private abortReason = "";
  private cachedClaims: ClaimRecord[] = [];
  private cachedFactsCount = 0;
  private telemetryTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private indexChain: Promise<void> = Promise.resolve();
  private lastTelemetryEmitMs = 0;
  private lastTelemetryKey = "";
  private lastSavedTouchedCount = 0;
  private waveStartedAtMs = Date.now();
  private readonly watchdogCfg: Required<WatchdogConfig>;

  constructor(deps: AuditOrchestratorDeps) {
    this.deps = deps;
    this.runId = deps.config.runId;
    this.sameFamilyWarning = isSameFamilyAdversary(deps.config.roles);
    this.activeWakeDebounceMs = Math.max(0, deps.activeWakeDebounceMs ?? 250);
    this.failStopTimeoutMs = Math.max(100, deps.failStopTimeoutMs ?? 15_000);
    this.watchdogCfg = {
      checkIntervalMs: deps.watchdog?.checkIntervalMs ?? 15_000,
      idleStallMs: deps.watchdog?.idleStallMs ?? 4 * 60_000,
      toolSilentStallMs: deps.watchdog?.toolSilentStallMs ?? 5 * 60_000,
      toolLongRunCheckMs: deps.watchdog?.toolLongRunCheckMs ?? 15 * 60_000,
      consecutiveToolErrorThreshold: deps.watchdog?.consecutiveToolErrorThreshold ?? 5,
      consecutivePrepareErrorThreshold: deps.watchdog?.consecutivePrepareErrorThreshold ?? 2,
      baseCooldownMs: deps.watchdog?.baseCooldownMs ?? 6 * 60_000,
      interruptConfirmMs: deps.watchdog?.interruptConfirmMs ?? 5_000,
    };
    // P2-4 FIX: Seed childCounter from persisted events so resumed/fresh rounds never collide with old agent IDs!
    this.childCounter = seedChildCounterFromEvents(deps.eventBus.eventsFilePath);

    const leadModel = deps.config.roles.lead.model;
    this.leadRecord = {
      agentId: "lead",
      role: "lead",
      title: "Chief Auditor (Lead)",
      brief: `Orchestrate white-box audit of ${deps.config.repoPath}`,
      status: "queued",
      workState: "idle",
      provider: leadModel.provider,
      model: leadModel.model,
      family: inferModelFamily(leadModel),
      createdAt: new Date().toISOString(),
      costUsd: 0,
      budgetLimitUsd: deps.config.budgetUsd > 0 ? deps.config.budgetUsd : undefined,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      contextUsageRatio: 0,
      turns: 0,
      recentActions: [],
    };

    this.queue = new TaskQueue(deps.config.maxConcurrentAgents, {
      onQueued: (record) => {
        this.deps.eventBus.emit({ type: "agent_queued", agent: { ...record } });
        this.emitTelemetry(true);
      },
      onStarted: (record) => {
        const child = this.activeChildren.get(record.agentId);
        if (child) {
          const now = Date.now();
          child.startedAtMs = now;
          child.lastActivityAtMs = now;
        }
        this.deps.eventBus.emit({
          type: "agent_started",
          agentId: record.agentId,
          role: record.role,
          model: record.model,
          family: record.family,
        });
        this.emitTelemetry(true);
      },
      onCompleted: (record, summary) => {
        this.deps.eventBus.emit({
          type: "agent_completed",
          agentId: record.agentId,
          role: record.role,
          summary,
          costUsd: record.costUsd,
          inputTokens: record.inputTokens,
          outputTokens: record.outputTokens,
          cacheReadTokens: record.cacheReadTokens,
          cacheWriteTokens: record.cacheWriteTokens,
          pricingKnown: record.pricingKnown,
          turns: record.turns,
        });
        const child = this.activeChildren.get(record.agentId);
        const wakeLines = [
          `[Child Completed] ${record.agentId} (${record.role}, model=${record.model}, cost=${record.pricingKnown === false ? "unpriced" : `$${record.costUsd.toFixed(3)}`})${record.claimId ? ` [claim=${record.claimId}]` : ""}:`,
          summary,
        ];
        if (child && child.artifactsWritten.length > 0) {
          wakeLines.push(`Artifacts written: ${child.artifactsWritten.join(", ")}`);
        }
        this.pushWake({
          priority: "child",
          text: wakeLines.join("\n"),
        });
        this.emitTelemetry(true);
      },
      onFailed: (record, error) => {
        this.deps.eventBus.emit({
          type: "agent_failed",
          agentId: record.agentId,
          role: record.role,
          error,
          costUsd: record.costUsd,
          inputTokens: record.inputTokens,
          outputTokens: record.outputTokens,
          cacheReadTokens: record.cacheReadTokens,
          cacheWriteTokens: record.cacheWriteTokens,
          pricingKnown: record.pricingKnown,
          turns: record.turns,
        });
        const child = this.activeChildren.get(record.agentId);
        const wakeLines = [
          `[Child Failed] ${record.agentId} (${record.role})${record.claimId ? ` [claim=${record.claimId}]` : ""}: ${error}`,
        ];
        if (child && child.artifactsWritten.length > 0) {
          wakeLines.push(`Salvaged artifacts written before failure: ${child.artifactsWritten.join(", ")}`);
        }
        if (child?.lastAssistantSnippet) {
          wakeLines.push(`Last progress note:\n${child.lastAssistantSnippet}`);
        }
        if (record.recentActions.length > 0) {
          const last3 = record.recentActions.slice(-3).map((a) => `${a.kind}: ${a.detail}`);
          wakeLines.push(`Last actions:\n${last3.map((line) => `  - ${line}`).join("\n")}`);
        }
        this.pushWake({
          priority: "child",
          text: wakeLines.join("\n"),
        });
        this.emitTelemetry(true);
      },
      onCancelled: (record, reason) => {
        this.deps.eventBus.emit({
          type: "agent_cancelled",
          agentId: record.agentId,
          role: record.role,
          reason,
          costUsd: record.costUsd,
          inputTokens: record.inputTokens,
          outputTokens: record.outputTokens,
          cacheReadTokens: record.cacheReadTokens,
          cacheWriteTokens: record.cacheWriteTokens,
          pricingKnown: record.pricingKnown,
          turns: record.turns,
        });
        const child = this.activeChildren.get(record.agentId);
        const wakeLines = [
          `[Child Cancelled] ${record.agentId} (${record.role})${record.claimId ? ` [claim=${record.claimId}]` : ""}: ${reason}`,
        ];
        if (child && child.artifactsWritten.length > 0) {
          wakeLines.push(`Salvaged artifacts written before cancellation: ${child.artifactsWritten.join(", ")}`);
        }
        if (child?.lastAssistantSnippet) {
          wakeLines.push(`Last progress note:\n${child.lastAssistantSnippet}`);
        }
        this.pushWake({
          priority: "child",
          text: wakeLines.join("\n"),
        });
        this.emitTelemetry(true);
      },
    });
  }

  getLeadWorkState(): LeadWorkState {
    return this.leadWorkState;
  }

  getAgents(): AgentTaskRecord[] {
    return [
      { ...this.leadRecord, workState: this.leadWorkState },
      ...this.queue.getAllRecords().map((r) => ({ ...r })),
    ];
  }

  getAgent(agentId: string): AgentTaskRecord | undefined {
    if (agentId === "lead") return { ...this.leadRecord, workState: this.leadWorkState };
    const r = this.queue.getRecord(agentId);
    return r ? { ...r } : undefined;
  }

  getTelemetry(): TelemetrySnapshot {
    return this.deps.telemetry.getSnapshot({
      activeAgents: this.queue.getActiveCount(),
      queuedAgents: this.queue.getQueuedCount(),
      factsCount: this.cachedFactsCount,
      claims: this.cachedClaims,
      sameFamilyWarning: this.sameFamilyWarning,
    });
  }

  private setLeadState(next: LeadWorkState, reason?: string): void {
    if (this.leadWorkState === next) return;
    this.leadWorkState = next;
    this.leadRecord.workState = next;
    if (next === "working" && this.leadRecord.status === "queued") {
      this.leadRecord.status = "running";
      this.leadRecord.startedAt = new Date().toISOString();
    } else if (next === "completed") {
      this.leadRecord.status = "completed";
      this.leadRecord.finishedAt = new Date().toISOString();
    } else if (next === "failed") {
      this.leadRecord.status = "failed";
      this.leadRecord.finishedAt = new Date().toISOString();
    } else if (next === "aborted") {
      this.leadRecord.status = "cancelled";
      this.leadRecord.finishedAt = new Date().toISOString();
    }
    this.deps.eventBus.emit({ type: "lead_state_changed", workState: next, reason });
  }

  private clearActiveWakeTimer(): void {
    if (this.activeWakeFlushTimer) {
      clearTimeout(this.activeWakeFlushTimer);
      this.activeWakeFlushTimer = null;
    }
  }

  private scheduleActiveLeadWakeFlush(): void {
    if (
      this.activeWakeFlushTimer ||
      this.aborted ||
      this.leadPendingInterruptPrompt ||
      this.leadWorkState !== "working" ||
      !this.leadSession?.isStreaming()
    ) {
      return;
    }
    this.activeWakeFlushTimer = setTimeout(() => {
      this.activeWakeFlushTimer = null;
      void this.flushActiveLeadWake();
    }, this.activeWakeDebounceMs);
    this.activeWakeFlushTimer.unref();
  }

  private async flushActiveLeadWake(): Promise<void> {
    if (
      this.aborted ||
      this.leadPendingInterruptPrompt ||
      this.leadWorkState !== "working" ||
      !this.leadSession?.isStreaming() ||
      this.wakeInbox.length === 0
    ) {
      return;
    }
    const highestPriority = this.wakeInbox[0].priority;
    const combined = this.drainWakeInbox();
    const entry: LeadPendingSteer = { text: combined, isHuman: false, priority: highestPriority };
    this.leadPendingSteers.push(entry);
    try {
      await this.leadSession.deliverPrompt(combined, "steer");
    } catch {
      // Leave in `leadPendingSteers` so turn-end recovery re-queues it safely without data loss.
    }
  }

  private pushWake(item: WakeSignalItem): void {
    const rank: Record<WakeSignalItem["priority"], number> = {
      human: 0,
      budget: 1,
      watchdog: 2,
      child: 3,
    };
    let insertAt = this.wakeInbox.length;
    for (let i = 0; i < this.wakeInbox.length; i += 1) {
      if (rank[item.priority] < rank[this.wakeInbox[i].priority]) {
        insertAt = i;
        break;
      }
    }
    this.wakeInbox.splice(insertAt, 0, item);
    if (this.wakeResolver) {
      const fn = this.wakeResolver;
      this.wakeResolver = null;
      fn();
    } else if (
      !this.aborted &&
      !this.leadPendingInterruptPrompt &&
      this.leadWorkState === "working" &&
      this.leadSession?.isStreaming()
    ) {
      this.scheduleActiveLeadWakeFlush();
    }
  }

  private waitForWake(timeoutMs = 15000): Promise<void> {
    if (this.wakeInbox.length > 0 || this.aborted || this.leadPendingInterruptPrompt) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.wakeResolver === onWake) this.wakeResolver = null;
        resolve();
      }, timeoutMs);
      const onWake = () => {
        clearTimeout(timer);
        resolve();
      };
      this.wakeResolver = onWake;
    });
  }

  private async refreshBoardCache(): Promise<void> {
    const [facts, claims] = await Promise.all([
      this.deps.blackboard.listFacts(false),
      this.deps.blackboard.listClaims(false),
    ]);
    this.cachedFactsCount = facts.length;
    this.cachedClaims = claims;
  }

  private formatCachedClaimsIndex(): string {
    if (this.cachedClaims.length === 0) return "(no claims submitted yet)";
    return this.cachedClaims
      .map((c) => {
        const statusLabel =
          c.status === "duplicate" && c.duplicateOf ? `duplicate->${c.duplicateOf}` : c.status;
        const sevLabel =
          c.originalSeverity && c.originalSeverity !== c.severity
            ? `${c.originalSeverity}->${c.severity}`
            : c.severity;
        const authorChild = c.authorId ? this.activeChildren.get(c.authorId) : undefined;
        const authorStillActive =
          c.status === "pending" &&
          authorChild !== undefined &&
          (authorChild.record.status === "running" || authorChild.record.status === "queued");
        const posture = [
          c.attackerClass,
          c.defaultConfig === false ? "non-default" : undefined,
          c.verification?.proofMode ? `proof=${c.verification.proofMode}` : undefined,
          c.verification?.sourceBasis === "after_local_fixes"
            ? `after_local_fixes(${c.verification.maskedByClaimId ?? "upstream"})`
            : undefined,
          c.verification?.blockReason === "masked"
            ? `masked(${c.verification.maskedByClaimId ?? "upstream"})`
            : undefined,
          authorStillActive ? `author=${c.authorId} running` : undefined,
        ]
          .filter(Boolean)
          .join("|");
        const meta = posture ? `${sevLabel}|${statusLabel}|${posture}` : `${sevLabel}|${statusLabel}`;
        return `- ${c.id} (v${c.version}) [${meta}] (${c.relPath}) ${c.title}`;
      })
      .join("\n");
  }

  private async persistTouchedFilesIfChanged(force = false): Promise<void> {
    if (!this.deps.blackboard.saveTouchedFiles || !this.deps.telemetry.getTouchedFiles) return;
    const files = this.deps.telemetry.getTouchedFiles();
    if (!force && files.length <= this.lastSavedTouchedCount) return;
    if (files.length === 0 && this.lastSavedTouchedCount === 0) return;
    this.lastSavedTouchedCount = files.length;
    await this.deps.blackboard.saveTouchedFiles(files).catch(() => {});
  }

  private getWaveElapsedSec(): number {
    if (typeof this.deps.telemetry.getWaveElapsedSec === "function") {
      return this.deps.telemetry.getWaveElapsedSec();
    }
    return Math.max(0, Math.floor((Date.now() - this.waveStartedAtMs) / 1000));
  }

  private emitTelemetry(force = false): TelemetrySnapshot {
    const snap = this.getTelemetry();
    this.checkGlobalBudget(snap);

    const now = Date.now();
    const key = [
      snap.totalCostUsd.toFixed(4),
      snap.totalInputTokens ?? 0,
      snap.totalOutputTokens ?? 0,
      snap.activeAgents,
      snap.queuedAgents,
      snap.touchedFilesCount,
      snap.factsCount,
      snap.claims.total,
      snap.claims.passed,
      snap.claims.rejected,
      snap.claims.needEvidence,
      snap.verified.confirmed,
      snap.verified.refuted,
      snap.verified.envBlocked,
    ].join("|");

    if (!force) {
      if (now - this.lastTelemetryEmitMs < 2000) return snap;
      if (key === this.lastTelemetryKey && now - this.lastTelemetryEmitMs < 30_000) return snap;
    }

    this.lastTelemetryEmitMs = now;
    this.lastTelemetryKey = key;
    this.deps.eventBus.emit({ type: "telemetry_updated", telemetry: snap });
    if (snap.touchedFilesCount > this.lastSavedTouchedCount) {
      void this.persistTouchedFilesIfChanged(false);
    }
    return snap;
  }

  private checkGlobalBudget(snap: TelemetrySnapshot): void {
    const costRatio = snap.budgetUsd > 0 ? snap.totalCostUsd / snap.budgetUsd : 0;
    const timeRatio = snap.wallClockSec > 0 ? snap.elapsedSec / snap.wallClockSec : 0;
    const ratio = Math.max(costRatio, timeRatio);
    if (ratio <= 0) return;

    const costDesc =
      snap.budgetUsd > 0
        ? `$${snap.totalCostUsd.toFixed(2)}/$${snap.budgetUsd.toFixed(2)}`
        : `$${snap.totalCostUsd.toFixed(2)}`;
    const timeDesc =
      snap.wallClockSec > 0
        ? `${snap.elapsedSec}s/${snap.wallClockSec}s`
        : `${snap.elapsedSec}s`;

    if (ratio >= 0.8 && !this.globalBudgetSoftWarned) {
      this.globalBudgetSoftWarned = true;
      this.deps.eventBus.emit({
        type: "budget_warning",
        scope: "global",
        ratio,
        costUsd: snap.totalCostUsd,
        limitUsd: snap.budgetUsd,
      });
      this.pushWake({
        priority: "budget",
        text: `[Budget Soft Threshold ${Math.round(ratio * 100)}%] Cost ${costDesc}, elapsed ${timeDesc}. Focus on finalizing highest-severity claims and preparing your final wrap-up.`,
      });
    }

    if (ratio >= 1.0 && !this.globalBudgetHardHit) {
      this.globalBudgetHardHit = true;
      this.deps.eventBus.emit({
        type: "budget_warning",
        scope: "global",
        ratio,
        costUsd: snap.totalCostUsd,
        limitUsd: snap.budgetUsd,
      });
      void this.queue.cancelAll("Global budget/wall-clock ceiling reached");
      this.pushWake({
        priority: "budget",
        text: `[Budget Hard Limit Reached] All child tasks have been stopped and new spawns are disabled. Summarize all vetted findings in this final turn and conclude immediately.`,
      });
    }
  }

  private recordAction(
    record: AgentTaskRecord,
    kind: AgentTaskRecord["recentActions"][number]["kind"],
    detail: string,
  ): void {
    record.recentActions.push({ ts: new Date().toISOString(), kind, detail });
    if (record.recentActions.length > 50) {
      record.recentActions.shift();
    }
  }

  private enqueueIndexWrite(
    agentId: string,
    authorModelFamily: string,
    item: { kind: "fact" | "claim" | "note" | "verified" | "env_note"; relPath: string },
  ): Promise<string | undefined> {
    let receipt: string | undefined;
    const next = this.indexChain
      .then(async () => {
        receipt = await this.indexWrittenArtifacts(agentId, authorModelFamily, [item]);
      })
      .catch(() => {});
    this.indexChain = next;
    return next.then(() => receipt);
  }

  private async indexWrittenArtifacts(
    agentId: string,
    authorModelFamily: string,
    writes: Array<{ kind: "fact" | "claim" | "note" | "verified" | "env_note"; relPath: string }>,
  ): Promise<string | undefined> {
    if (writes.length === 0) return undefined;
    if (!(this.deps.blackboard instanceof BlackboardStore)) {
      await this.refreshBoardCache();
      return undefined;
    }
    let boardChanged = false;
    let receipt: string | undefined;
    for (const w of writes) {
      try {
        if (w.kind === "fact") {
          const fact = await this.deps.blackboard.indexExternalFactWrite(w.relPath, agentId);
          receipt = `[Flint Blackboard] Registered fact ${fact.id} (${fact.relPath})`;
          boardChanged = true;
        } else if (w.kind === "claim") {
          const claim = await this.deps.blackboard.indexExternalClaimWrite(w.relPath, agentId, authorModelFamily);
          receipt = claim.withdrawnReason
            ? `[Flint Blackboard] Claim ${claim.id} marked withdrawn (${claim.withdrawnReason})`
            : `[Flint Blackboard] Registered claim ${claim.id} (v${claim.version}, ${claim.relPath}). Use "${claim.id}" for any follow-up or RESUBMIT_OF reference.`;
          boardChanged = true;
        } else if (w.kind === "note") {
          this.deps.eventBus.emit({ type: "note_written", agentId, relPath: w.relPath });
        }
      } catch {
        // Ignore already-indexed or invalid draft paths
      }
    }
    if (boardChanged) {
      await this.refreshBoardCache();
    }
    return receipt;
  }

  private async spawnChild(params: SpawnAgentParams): Promise<{
    agentId: string;
    status: AgentTaskRecord["status"];
    role: Exclude<RoleName, "lead">;
    model: string;
    family: string;
    summary?: string;
    error?: string;
  }> {
    const roleCfg = resolveRoleConfig(this.deps.config.roles, params.role);
    const family = inferModelFamily(roleCfg.model);

    // P1-2 FIX: Refuse new child spawns once global hard budget/wall-clock limit is hit!
    if (this.globalBudgetHardHit) {
      return {
        agentId: "rejected-budget",
        status: "cancelled",
        role: params.role,
        model: roleCfg.model.model,
        family,
        error: "Global budget/wall-clock hard limit reached. Do NOT spawn new agents; conclude the audit now.",
      };
    }

    // P0-2 FIX: Refuse provisioner/verifier spawns when dynamic verification or sandboxRuntime is disabled!
    if (
      (params.role === "verifier" || params.role === "provisioner") &&
      (!this.deps.config.enableDynamicVerification || !this.deps.sandboxRuntime)
    ) {
      return {
        agentId: "rejected-dynamic-disabled",
        status: "cancelled",
        role: params.role,
        model: roleCfg.model.model,
        family,
        error:
          "Dynamic verification is disabled for this run (or Docker sandbox runtime unavailable). Keep vetted claims as static PASS / ENV_BLOCKED.",
      };
    }

    // Provisioner single-flight guard per runtimeProfile (vulnerability-blind; never bound to a claimId)
    const runtimeProfile =
      params.role === "provisioner"
        ? (params.runtimeProfile?.trim() || "default")
        : params.runtimeProfile?.trim() || undefined;
    if (params.role === "provisioner") {
      const existingProvisioner = [...this.activeChildren.values()].find(
        (c) =>
          c.record.role === "provisioner" &&
          (c.record.runtimeProfile ?? "default") === runtimeProfile &&
          (c.record.status === "queued" || c.record.status === "running") &&
          !this.queue.isCancelling(c.record.agentId),
      );
      if (existingProvisioner) {
        return {
          agentId: existingProvisioner.record.agentId,
          status: "cancelled",
          role: params.role,
          model: roleCfg.model.model,
          family,
          error: `Runtime profile "${runtimeProfile}" already has an active provisioner (${existingProvisioner.record.agentId}, status=${existingProvisioner.record.status}). Wait for it to finish or inspect/cancel it instead of spawning a duplicate.`,
        };
      }
    }

    // V1.8 Claim-Scoped Dispatch Guard (pure physical state-machine invariants):
    // 1. `adversary` and `verifier` must bind to an existing non-duplicate, non-confirmed claim.
    // 2. At most ONE active (`queued` or `running`) specialist per `(role, claimId)` at any time.
    // 3. `verifier` requires an independent Adversary `PASS` verdict (allows retrying `env_blocked`
    //    claims that already passed Adversary, while blocking unreviewed / REJECT / NEED_EVIDENCE).
    // 4. `adversary` will not re-review an unchanged claim version that already has an Adversary verdict.
    let capturedClaimVersion: number | undefined;
    let targetClaimRelPath: string | undefined;
    if ((params.role === "adversary" || params.role === "verifier") && !params.claimId?.trim()) {
      return {
        agentId: "rejected-missing-claim",
        status: "cancelled",
        role: params.role,
        model: roleCfg.model.model,
        family,
        error: `Spawning "${params.role}" requires a valid \`claimId\`.`,
      };
    }
    if (params.claimId) {
      const claim = await this.deps.blackboard.getClaim(params.claimId, false);
      if (!claim && (params.role === "adversary" || params.role === "verifier")) {
        return {
          agentId: "rejected-unknown-claim",
          status: "cancelled",
          role: params.role,
          model: roleCfg.model.model,
          family,
          error: `Unknown claimId "${params.claimId}". Check existing claims index before spawning ${params.role}.`,
        };
      }
      if (claim && (params.role === "adversary" || params.role === "verifier")) {
        if (claim.status === "duplicate") {
          return {
            agentId: "rejected-duplicate-claim",
            status: "cancelled",
            role: params.role,
            model: roleCfg.model.model,
            family,
            error: `Claim ${claim.id} is already marked duplicate of ${claim.duplicateOf ?? "another claim"}; dispatch ${params.role} on the canonical claim instead.`,
          };
        }
        if (claim.status === "confirmed") {
          return {
            agentId: "rejected-already-confirmed",
            status: "cancelled",
            role: params.role,
            model: roleCfg.model.model,
            family,
            error: `Claim ${claim.id} is already CONFIRMED with passing deterministic replay; do not spawn a redundant ${params.role}.`,
          };
        }

        const existingActive = [...this.activeChildren.values()].find(
          (c) =>
            c.record.role === params.role &&
            c.record.claimId === claim.id &&
            (c.record.status === "queued" || c.record.status === "running") &&
            !this.queue.isCancelling(c.record.agentId),
        );
        if (existingActive) {
          return {
            agentId: existingActive.record.agentId,
            status: "cancelled",
            role: params.role,
            model: roleCfg.model.model,
            family,
            error: `Claim ${claim.id} already has an active ${params.role} (${existingActive.record.agentId}, status=${existingActive.record.status}). Use inspect_agent, send_agent_prompt, or cancel_agent on ${existingActive.record.agentId} instead of spawning a duplicate.`,
          };
        }

        if (params.role === "verifier" && claim.adversaryVerdict?.verdict !== "PASS") {
          return {
            agentId: "rejected-adversary-gate",
            status: "cancelled",
            role: params.role,
            model: roleCfg.model.model,
            family,
            error: `Claim ${claim.id} has not passed independent Adversary review (adversary verdict: ${claim.adversaryVerdict?.verdict ?? "none"}, claim status: ${claim.status}). Obtain Adversary PASS (or resubmit .v2 if NEED_EVIDENCE) before spawning a verifier.`,
          };
        }

        if (
          params.role === "adversary" &&
          claim.adversaryVerdict &&
          claim.adversaryVerdict.claimVersion === claim.version
        ) {
          return {
            agentId: "rejected-already-reviewed",
            status: "cancelled",
            role: params.role,
            model: roleCfg.model.model,
            family,
            error: `Claim ${claim.id} (v${claim.version}) already has an Adversary verdict (${claim.adversaryVerdict.verdict}). Submit a .v2 resubmission before requesting another adversarial review.`,
          };
        }
      }
      capturedClaimVersion = claim?.version;
      targetClaimRelPath = claim?.relPath;
    }

    this.childCounter += 1;
    const prefix =
      params.role === "investigator"
        ? "inv"
        : params.role === "adversary"
          ? "adv"
          : params.role === "provisioner"
            ? "env"
            : "ver";
    const agentId = `${prefix}-${this.childCounter}`;
    if (params.role === "investigator") {
      this.hasSpawnedInvestigatorThisRun = true;
    }

    const childBudgetLimit =
      this.deps.config.budgetUsd > 0 && this.deps.config.childBudgetShare > 0
        ? Math.max(
            0.15,
            Math.max(0.05, this.deps.config.budgetUsd - this.deps.telemetry.getTotalCostUsd()) *
              this.deps.config.childBudgetShare,
          )
        : undefined;

    const record: AgentTaskRecord = {
      agentId,
      parentId: "lead",
      role: params.role,
      title:
        params.title?.trim() ||
        (params.role === "provisioner"
          ? `provisioner ${runtimeProfile ?? "default"}`
          : `${params.role} ${params.claimId ?? `#${this.childCounter}`}`),
      brief: params.brief,
      status: "queued",
      provider: roleCfg.model.provider,
      model: roleCfg.model.model,
      family,
      claimId: params.role === "provisioner" ? undefined : params.claimId,
      runtimeProfile,
      factPaths: params.factPaths,
      challengeMode: params.role === "investigator" ? Boolean(params.challengeMode) : undefined,
      expectedObservable: params.expectedObservable?.trim() || undefined,
      stopCondition: params.stopCondition?.trim() || undefined,
      createdAt: new Date().toISOString(),
      costUsd: 0,
      budgetLimitUsd: childBudgetLimit,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      contextUsageRatio: 0,
      turns: 0,
      recentActions: [],
    };

    const nowMs = Date.now();
    const childState: ActiveChildState = {
      record,
      capturedClaimVersion,
      targetClaimRelPath,
      pendingSteers: [],
      pendingInterruptPrompt: null,
      softBudgetWarned: false,
      hardBudgetAborted: false,
      writtenRelPaths: [],
      startedAtMs: nowMs,
      lastActivityAtMs: nowMs,
      activeTools: new Map(),
      toolFallbackSeq: 0,
      consecutiveToolErrors: 0,
      consecutivePrepareErrors: 0,
      lastAlertedPrepareErrorCount: 0,
      hasPrepareSucceeded: false,
      recentErrors: [],
      artifactsWritten: [],
      wroteClaim: false,
      currentTurnText: "",
      terminalTurnText: "",
      lastAssistantSnippet: "",
      toolCallCounts: new Map(),
      watchdogCooldown: {
        failure_loop: { count: 0, nextAllowedAtMs: 0 },
        tool_stall: { count: 0, nextAllowedAtMs: 0 },
        idle_stall: { count: 0, nextAllowedAtMs: 0 },
      },
    };
    this.activeChildren.set(agentId, childState);

    const rolePriority =
      params.role === "provisioner"
        ? 5
        : params.role === "verifier"
          ? 10
          : params.role === "adversary"
            ? 20
            : params.challengeMode
              ? 40
              : 50;

    const donePromise = this.queue.enqueue({
      record,
      priority: rolePriority,
      cancelActive: async () => {
        if (childState.session) {
          await childState.session.abort().catch(() => {});
        }
      },
      run: async (signal) => this.executeChildTask(childState, signal),
    });

    if (params.mode === "wait") {
      const terminal = await donePromise;
      return {
        agentId,
        status: terminal.status,
        role: params.role,
        model: record.model,
        family,
        summary: terminal.summary,
        error: terminal.error,
      };
    }

    return {
      agentId,
      status: record.status,
      role: params.role,
      model: record.model,
      family,
    };
  }

  private async executeChildTask(child: ActiveChildState, signal: AbortSignal): Promise<string> {
    const { record } = child;
    const roleCfg = resolveRoleConfig(this.deps.config.roles, record.role);

    // If Lead dispatched a verifier bound to a specific ready runtime profile, pre-bind its image (0ms reuse)
    if (
      record.role === "verifier" &&
      record.claimId &&
      record.runtimeProfile &&
      this.deps.sandboxRuntime?.getRuntimeProfile
    ) {
      const rt = this.deps.sandboxRuntime.getRuntimeProfile(record.runtimeProfile);
      if (rt && rt.status === "ready" && rt.bootVerifiedOffline && rt.image) {
        await this.deps.sandboxRuntime
          .prepareSnapshot({
            baseImage: rt.image,
            useInternalNetwork: rt.useInternalNetwork,
            claimId: record.claimId,
            signal,
          })
          .catch(() => {});
      }
    }

    const customTools = [];
    if (record.role === "investigator") {
      customTools.push(
        createInvestigatorProbeHandler(async ({ question, scopePaths }) =>
          this.executeReadOnlyProbe(child, question, scopePaths, signal),
        ),
      );
    } else if (record.role === "provisioner" && this.deps.sandboxRuntime) {
      customTools.push(
        ...createProvisionerTools(
          this.deps.sandboxRuntime,
          record.agentId,
          record.runtimeProfile ?? "default",
        ),
      );
    } else if (record.role === "verifier" && this.deps.sandboxRuntime) {
      customTools.push(
        createVerifierPrepareHandler(this.deps.sandboxRuntime, record.claimId),
        createVerifierReplayCheckHandler(this.deps.sandboxRuntime, record.claimId),
      );
    }

    const hideNotesDir =
      record.role === "adversary" ||
      record.role === "provisioner" ||
      record.role === "verifier" ||
      Boolean(record.challengeMode) ||
      this.deps.config.freshRound;

    const session = await this.deps.sessionFactory({
      agentId: record.agentId,
      role: record.role,
      repoPath: this.deps.config.repoPath,
      auditDir: this.deps.config.auditDir,
      model: roleCfg.model,
      systemPrompt: this.deps.buildSystemPrompt({
        role: record.role,
        agentId: record.agentId,
        claimId: record.claimId,
        isChallenger: Boolean(record.challengeMode),
      }),
      skills: this.deps.getSkillsForRole(record.role),
      customTools,
      onFileTouched: (absPath) => this.deps.telemetry.recordFileTouched(absPath),
      sandboxMode: record.role === "verifier" ? "docker" : "static",
      dockerContainerId: record.claimId ?? record.agentId,
      targetClaimId: record.claimId,
      targetClaimRelPath: child.targetClaimRelPath,
      hideNotesDir,
      allowedNoteAgentId:
        record.role === "investigator" && !this.deps.config.freshRound && !record.challengeMode
          ? record.agentId
          : undefined,
      allowFactWrite: record.role === "investigator",
      allowClaimWrite: record.role === "investigator",
      allowVerifiedWrite: record.role === "adversary" || record.role === "verifier",
      allowEnvNotesWrite: record.role === "verifier" || record.role === "provisioner",
      onBlackboardWrite: async (kind, relPath) => {
        const normalized = relPath.replace(/\\/g, "/");
        if (!child.artifactsWritten.includes(normalized)) {
          child.artifactsWritten.push(normalized);
        }
        if (kind === "claim") {
          child.wroteClaim = true;
        }
        // Any blackboard write is a tool action; prose emitted earlier was mid-loop narration, not final delivery
        child.terminalTurnText = "";
        child.lastActivityAtMs = Date.now();
        this.resetChildWatchdogCooldown(child);
        this.recordAction(record, kind === "verified" ? "status" : kind, `wrote ${normalized}`);
        const receiptPromise = this.enqueueIndexWrite(record.agentId, record.family, { kind, relPath: normalized });
        if (kind === "claim" || kind === "fact") {
          return await receiptPromise;
        }
        return undefined;
      },
    });

    child.session = session;

    const unsub = session.subscribe((ev: SessionStreamEvent) => {
      // P1-11 FIX: Clear pending steers ONLY when Pi actually consumes that user message!
      if (ev.type === "user_message_started" && child.pendingSteers.length > 0) {
        child.pendingSteers = child.pendingSteers.filter((s) => !ev.text.includes(s));
      }
      this.handleSessionEvent(record, ev, child);
      if (ev.type === "usage") {
        void this.checkChildBudget(child);
      }
    });

    let finalText = "";
    try {
      let nextChildPrompt: string | null = await this.buildChildInitialPrompt(record);

      while (nextChildPrompt !== null && !signal.aborted && !child.hardBudgetAborted) {
        const promptToRun = nextChildPrompt;
        nextChildPrompt = null;
        try {
          finalText = await withExponentialBackoff(() => session.prompt(promptToRun), { signal });
        } catch (err) {
          // P0-9 FIX: If aborted specifically due to an `interrupt` prompt, run that interrupt cleanly!
          if (child.pendingInterruptPrompt && !signal.aborted && !child.hardBudgetAborted) {
            nextChildPrompt = child.pendingInterruptPrompt;
            child.pendingInterruptPrompt = null;
            child.pendingSteers.length = 0;
            continue;
          }
          throw err;
        }

        // Check if an interrupt arrived right as the turn finished
        if (child.pendingInterruptPrompt && !signal.aborted && !child.hardBudgetAborted) {
          nextChildPrompt = child.pendingInterruptPrompt;
          child.pendingInterruptPrompt = null;
          child.pendingSteers.length = 0;
          continue;
        }

        // P1-11 FIX: Re-deliver any unread steers via follow-up turn so guidance is NEVER silently lost!
        if (child.pendingSteers.length > 0 && !signal.aborted && !child.hardBudgetAborted) {
          const pending = child.pendingSteers.splice(0);
          const combined = pending.join("\n\n");
          this.deps.eventBus.emit({
            type: "prompt_delivered",
            targetAgentId: record.agentId,
            behavior: "queue",
            source: "lead",
            message: combined,
            fallbackToQueue: true,
          });
          nextChildPrompt = combined;
        }
      }

      // Wait for all real-time blackboard index writes to settle before finalizing verdicts
      await this.indexChain;
      if (child.writtenRelPaths.length > 0) {
        const batch = child.writtenRelPaths.splice(0);
        await this.indexWrittenArtifacts(record.agentId, record.family, batch);
      }

      const resolvedFinalText = finalText.trim() || child.terminalTurnText.trim();
      const emptyReceipt = resolvedFinalText
        ? undefined
        : describeEmptyChildDelivery({
            role: record.role,
            turns: record.turns,
            toolCallCounts: child.toolCallCounts,
            stopReason: child.lastStopReason,
            artifactsWritten: child.artifactsWritten,
            recentErrors: child.recentErrors,
          });

      if (record.role === "adversary" && record.claimId) {
        return await this.finalizeAdversaryOutput(child, resolvedFinalText, emptyReceipt);
      }
      if (record.role === "provisioner") {
        return await this.finalizeProvisionerOutput(child, resolvedFinalText, emptyReceipt);
      }
      if (record.role === "verifier" && record.claimId) {
        return await this.finalizeVerifierOutput(child, resolvedFinalText, signal, emptyReceipt);
      }

      if (resolvedFinalText) return resolvedFinalText;
      return emptyReceipt!;
    } finally {
      child.activeTools.clear();
      // ALWAYS wait for real-time indexing to finish even if the child was cancelled/aborted!
      await this.indexChain.catch(() => {});
      if (child.writtenRelPaths.length > 0) {
        const remaining = child.writtenRelPaths.splice(0);
        await this.indexWrittenArtifacts(record.agentId, record.family, remaining).catch(() => {});
      }
      if (record.role === "verifier" && record.claimId && this.deps.sandboxRuntime?.releaseClaimContainer) {
        await this.deps.sandboxRuntime.releaseClaimContainer(record.claimId, record.agentId).catch(() => {});
      }
      unsub();
      await session.dispose().catch(() => {});
      child.session = undefined;
    }
  }

  private async buildChildInitialPrompt(record: AgentTaskRecord): Promise<string> {
    const sections: string[] = [`## Mission Brief\n${record.brief}`];

    if (record.expectedObservable || record.stopCondition) {
      const bounds: string[] = ["## Expected Observable & Stop Condition"];
      if (record.expectedObservable) {
        bounds.push(`- **Expected Observable**: ${record.expectedObservable}`);
      }
      if (record.stopCondition) {
        bounds.push(`- **Stop Condition**: ${record.stopCondition}`);
      }
      sections.push(bounds.join("\n"));
    }

    const recommendedSet = new Set<string>();
    if (record.factPaths && record.factPaths.length > 0) {
      for (const p of record.factPaths) {
        recommendedSet.add(p.replace(/^\/+/, "").replace(/^audit\//, ""));
      }
      sections.push(`## Recommended Facts to Read First\n${record.factPaths.map((p) => `- ${p}`).join("\n")}`);
    }

    // Progressive disclosure: inject ONLY a compact 1-line-per-fact title index of active facts
    // (never the full body!) with role-appropriate trust boundaries so every role sees the shared
    // Attack Surface Map and subsystem overlays on demand without bloating initial context.
    const allFacts = await this.deps.blackboard.listFacts(false).catch(() => []);
    const activeFacts = allFacts.filter((f) => f.status !== "superseded");
    const indexedFacts = activeFacts.filter((f) => !recommendedSet.has(f.relPath));

    if (indexedFacts.length > 0) {
      const factLines = indexedFacts.map((f) => `- ${f.id} (${f.relPath}): ${f.title}`).join("\n");
      if (record.challengeMode) {
        sections.push(
          `## Active Facts to Challenge Against Raw Source\n` +
            `Navigation coordinates ONLY — verify every assumption against raw \`file:line\` source code; write a separate correction card or \`SUPERSEDES\` if disproven.\n${factLines}`,
        );
      } else if (record.role === "adversary") {
        sections.push(
          `## Active Blackboard Facts Index (Navigation Coordinates ONLY)\n` +
            `Use ONLY to locate global middleware, auth, or config files quickly. NEVER trust prose assertions in \`facts/\` without reading the raw source yourself.\n${factLines}`,
        );
      } else if (record.role === "provisioner") {
        sections.push(
          `## Active Blackboard Facts Index (Architecture & Runtime Coordinates)\n` +
            `Read on demand for service entrypoints, ports, config files, and build instructions. Remember: you are vulnerability-blind and must keep default security settings intact.\n${factLines}`,
        );
      } else if (record.role === "verifier") {
        sections.push(
          `## Active Blackboard Facts Index (Read On Demand)\n` +
            `Read on demand for target service entrypoints, runtime/config/DB layout, or auth setup before building or running your PoC.\n${factLines}`,
        );
      } else {
        sections.push(
          `## Active Blackboard Facts Index (Read On Demand)\n` +
            `Reuse verified architecture, auth, and trust-boundary coordinates (e.g. attack surface map) instead of re-mapping from scratch. Add new independent \`facts/F-<slug>.md\` cards for newly discovered subsystem details or local corrections (never overwrite existing facts or \`SUPERSEDES\` a global map over one local detail).\n${factLines}`,
        );
      }
    }

    if (record.role === "provisioner") {
      const profileName = record.runtimeProfile ?? "default";
      sections.push(
        `## Target Runtime Profile\n- Profile name: \`${profileName}\`\n- Deliverable boot script path: \`/audit/verified/_env/${profileName}/boot.sh\`\n- Deliverable README path (optional): \`/audit/verified/_env/${profileName}/README.md\``,
      );
      const existingRuntimes = this.deps.sandboxRuntime?.formatRuntimeProfilesIndex?.().trim();
      if (existingRuntimes) {
        sections.push(`## Existing Runtime Profiles\n${existingRuntimes}`);
      }
    }

    if (record.claimId && (record.role === "adversary" || record.role === "verifier")) {
      const claim = await this.deps.blackboard.getClaim(record.claimId, true);
      if (claim) {
        const metaParts = [
          `v${claim.version}`,
          claim.originalSeverity && claim.originalSeverity !== claim.severity
            ? `${claim.originalSeverity.toUpperCase()} -> ${claim.severity.toUpperCase()} (calibrated)`
            : claim.severity.toUpperCase(),
          claim.attackerClass ? `attacker=${claim.attackerClass}` : null,
          claim.defaultConfig === false ? "NON-DEFAULT CONFIG" : claim.defaultConfig === true ? "default-config" : null,
        ].filter(Boolean);
        sections.push(
          `## Target Claim (${claim.id} — ${metaParts.join(" | ")})\n` +
            `File: \`${claim.relPath}\`${claim.configPrecondition ? `\nConfig Precondition: ${claim.configPrecondition}` : ""}\n\n${claim.content ?? claim.title}`,
        );
      }
    }

    if (record.role === "verifier") {
      const confirmedClaims = this.cachedClaims.filter(
        (c) => c.status === "confirmed" && c.id !== record.claimId,
      );
      if (confirmedClaims.length > 0) {
        const confirmedLines = confirmedClaims
          .map((c) => {
            const anchors = c.anchors.length > 0 ? ` (${c.anchors.join(", ")})` : "";
            return `- ${c.id}: ${c.title}${anchors}`;
          })
          .join("\n");
        sections.push(
          `## Already-Confirmed Claims (Reference ONLY for \`MASKED_BY\` if an Upstream Crash Blocks Reaching Target)\n` +
            `${confirmedLines}`,
        );
      }
      if (this.deps.sandboxRuntime?.formatPeerEnvIndex) {
        const peerEnv = (await this.deps.sandboxRuntime.formatPeerEnvIndex().catch(() => ""))?.trim();
        if (peerEnv) {
          sections.push(`## Available Peer Environment Snapshots & Notes\n${peerEnv}`);
        }
      }
    }

    return sections.join("\n\n");
  }

  private async finalizeAdversaryOutput(
    child: ActiveChildState,
    rawText: string,
    emptyReceipt?: string,
  ): Promise<string> {
    const { record } = child;
    const claimId = record.claimId!;
    const claim = await this.deps.blackboard.getClaim(claimId, false);
    if (!claim) return rawText || emptyReceipt || "";

    // P2-1 FIX: Guard against recording a stale v1 review against a newer v2 claim!
    const targetVersion = child.capturedClaimVersion ?? claim.version;
    if (claim.version !== targetVersion) {
      return `Adversary review for ${claimId} (v${targetVersion}) superseded because ${claimId} is now at v${claim.version}.`;
    }

    let parsed;
    try {
      parsed = parseAdversaryReport(rawText);
    } catch {
      parsed = {
        verdict: "NEED_EVIDENCE" as const,
        summary:
          rawText.replace(/\s+/g, " ").trim() ||
          emptyReceipt ||
          "Adversary output lacked explicit verdict header.",
        counterEvidenceAnchors: [],
      };
    }

    const authorFamily = claim.authorModelFamily ?? inferModelFamily(this.deps.config.roles.investigator.model);
    const heterogeneous = record.family !== authorFamily;
    const sameFamilyWarning = !heterogeneous;

    const result = await this.deps.blackboard.recordAdversaryResult({
      claimId,
      claimVersion: targetVersion,
      verdict: parsed.verdict,
      calibratedSeverity: parsed.calibratedSeverity,
      attackerClass: parsed.attackerClass,
      defaultConfig: parsed.defaultConfig,
      configPrecondition: parsed.configPrecondition,
      agentId: record.agentId,
      model: record.model,
      family: record.family,
      heterogeneous,
      sameFamilyWarning,
      summary: parsed.summary,
      counterEvidenceAnchors: parsed.counterEvidenceAnchors,
      reportMarkdown: rawText,
    });
    await this.refreshBoardCache();

    const metaTags = [
      heterogeneous ? "heterogeneous" : "WARN: same-family",
      result.calibratedSeverity && result.calibratedSeverity !== claim.severity
        ? `severity calibrated ${claim.severity.toUpperCase()} -> ${result.calibratedSeverity.toUpperCase()}`
        : result.calibratedSeverity
          ? `severity=${result.calibratedSeverity.toUpperCase()}`
          : null,
      result.attackerClass ? `attacker=${result.attackerClass}` : null,
      result.defaultConfig === false ? "NON-DEFAULT" : result.defaultConfig === true ? "default-config" : null,
    ].filter(Boolean);

    return `Adversary Verdict for ${claimId} (v${targetVersion}): ${result.verdict} (${metaTags.join(", ")}) — ${result.summary}`;
  }

  private async finalizeProvisionerOutput(
    child: ActiveChildState,
    rawText: string,
    emptyReceipt?: string,
  ): Promise<string> {
    const { record } = child;
    const profile = record.runtimeProfile ?? "default";
    const rtApi = this.deps.sandboxRuntime;
    let runtime = rtApi?.getRuntimeProfile?.(profile);

    if (runtime && runtime.status === "ready" && runtime.bootVerifiedOffline) {
      this.deps.eventBus.emit({ type: "runtime_ready", runtime });
      const parts = [
        `Provisioner Runtime "${runtime.profile}" READY (offline cold-boot verified)`,
        `image=${runtime.image}`,
        runtime.bootScriptRelPath ? `boot=/audit/${runtime.bootScriptRelPath}` : null,
        runtime.serviceUrl ? `url=${runtime.serviceUrl}` : null,
        runtime.bootDurationMs !== undefined
          ? `boot=${Math.max(1, Math.round(runtime.bootDurationMs / 1000))}s`
          : null,
      ].filter(Boolean);
      return `${parts.join(" | ")}${runtime.summary ? ` — ${runtime.summary}` : ""}`;
    }

    // Parse optional ENV_UNBUILDABLE summary from Provisioner prose
    const statusMatch = rawText.match(/^\s*STATUS\s*:\s*(READY|ENV_UNBUILDABLE)\b/im);
    const summaryMatch = rawText.match(/^\s*SUMMARY\s*:\s*(.+)$/im);
    const depsMatch = rawText.match(/^\s*MISSING_DEPENDENCIES\s*:\s*(.+)$/im);
    const summaryText =
      summaryMatch?.[1]?.trim() ||
      rawText.replace(/\s+/g, " ").trim().slice(0, 600) ||
      emptyReceipt ||
      `Provisioner finished without passing env_verify_boot for profile "${profile}".`;
    const missingDeps = depsMatch?.[1]
      ? depsMatch[1]
          .split(/[,;\n]/)
          .map((s) => s.trim())
          .filter((s) => s && s.toLowerCase() !== "none")
      : undefined;

    if (rtApi?.recordUnbuildableRuntime) {
      runtime = await rtApi.recordUnbuildableRuntime({
        profile,
        summary:
          statusMatch?.[1]?.toUpperCase() === "READY"
            ? `Provisioner reported READY but offline env_verify_boot did not pass: ${summaryText}`
            : summaryText,
        missingDependencies: missingDeps,
        agentId: record.agentId,
      });
      this.deps.eventBus.emit({ type: "runtime_ready", runtime });
    }

    return `Provisioner Runtime "${profile}" ENV_UNBUILDABLE — ${runtime?.summary ?? summaryText}`;
  }

  private async finalizeVerifierOutput(
    child: ActiveChildState,
    rawText: string,
    signal: AbortSignal,
    emptyReceipt?: string,
  ): Promise<string> {
    const { record } = child;
    const claimId = record.claimId!;
    const replayToolKey = "__engine_deterministic_replay__";
    let replayHeartbeat: NodeJS.Timeout | undefined;

    const outcome = await finalizeClaimVerification({
      blackboard: this.deps.blackboard,
      eventBus: this.deps.eventBus,
      sandboxRuntime: this.deps.sandboxRuntime,
      claimId,
      agentId: record.agentId,
      model: record.model,
      rawText,
      emptyReceipt,
      expectedClaimVersion: child.capturedClaimVersion,
      recentHasInfraError: child.recentErrors.some((e) => e.detail.includes("[Flint Sandbox Infra:")),
      signal,
      keepPassedOnReplayInfraFailure: true,
      reviewLocalFixPatch: async (review) =>
        await reviewLocalFixPatchWithAdversary({
          sessionFactory: this.deps.sessionFactory,
          repoPath: this.deps.config.repoPath,
          auditDir: this.deps.config.auditDir,
          adversaryModel: this.deps.config.roles.adversary.model,
          review,
          onUsage: (patchAgentId, usage) => {
            this.deps.telemetry.recordUsage(patchAgentId, usage);
            this.emitTelemetry(false);
          },
        }),
      onReplayStart: (command) => {
        const replayStartedAtMs = Date.now();
        child.lastActivityAtMs = replayStartedAtMs;
        child.activeTools.set(replayToolKey, {
          toolCallId: replayToolKey,
          toolName: "deterministic_replay",
          argsPreview: command,
          startedAtMs: replayStartedAtMs,
          lastOutputAtMs: replayStartedAtMs,
          liveTailLines: [`[flint] phase=deterministic_replay running clean-room offline replay for ${claimId}...`],
        });
        replayHeartbeat = setInterval(() => {
          const track = child.activeTools.get(replayToolKey);
          if (track) {
            const now = Date.now();
            track.lastOutputAtMs = now;
            child.lastActivityAtMs = now;
            const secs = Math.max(1, Math.round((now - replayStartedAtMs) / 1000));
            this.appendTailLines(
              track.liveTailLines,
              `[flint] phase=deterministic_replay still executing clean-room replay for ${claimId} (${secs}s elapsed)...`,
              50,
            );
          }
        }, 15_000);
        replayHeartbeat.unref();
      },
      onReplayEnd: () => {
        if (replayHeartbeat) {
          clearInterval(replayHeartbeat);
          replayHeartbeat = undefined;
        }
        child.activeTools.delete(replayToolKey);
        child.lastActivityAtMs = Date.now();
      },
    });

    if (outcome.kind === "recorded") {
      await this.refreshBoardCache();
    }
    return outcome.summary;
  }

  private async executeReadOnlyProbe(
    parentChild: ActiveChildState,
    question: string,
    scopePaths: string[] | undefined,
    signal: AbortSignal,
  ): Promise<string> {
    if (signal.aborted) throw new Error("aborted");

    parentChild.terminalTurnText = "";
    this.probeCounter += 1;
    const probeId = `probe-${this.probeCounter}`;
    const invModel = this.deps.config.roles.investigator.model;

    const session = await this.deps.sessionFactory({
      agentId: probeId,
      role: "investigator",
      repoPath: this.deps.config.repoPath,
      auditDir: this.deps.config.auditDir,
      model: invModel,
      systemPrompt: this.deps.buildSystemPrompt({
        role: "investigator",
        agentId: probeId,
        isProbe: true,
      }),
      skills: [],
      customTools: [],
      onFileTouched: (absPath) => this.deps.telemetry.recordFileTouched(absPath),
      sandboxMode: "static",
      hideNotesDir: true,
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: false,
    });

    // P2-3 FIX: Wire parent abort signal directly to probe session.abort() AND charge probe cost to parent child!
    const onAbort = () => {
      void session.abort().catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const unsub = session.subscribe((ev) => {
      if (ev.type === "usage") {
        parentChild.record.inputTokens += ev.usage.inputTokens;
        parentChild.record.outputTokens += ev.usage.outputTokens;
        parentChild.record.cacheReadTokens += ev.usage.cacheReadTokens;
        parentChild.record.cacheWriteTokens += ev.usage.cacheWriteTokens;
        parentChild.record.costUsd += ev.usage.costUsd;
        if (ev.usage.pricingKnown === false) {
          parentChild.record.pricingKnown = false;
        } else if (ev.usage.pricingKnown === true && parentChild.record.pricingKnown === undefined) {
          parentChild.record.pricingKnown = true;
        }
        this.deps.telemetry.recordUsage(parentChild.record.agentId, ev.usage);
        this.emitTelemetry();
        void this.checkChildBudget(parentChild);
      }
    });

    try {
      const prompt = [
        `Question: ${question}`,
        scopePaths && scopePaths.length > 0 ? `Scope hints: ${scopePaths.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return await withExponentialBackoff(() => session.prompt(prompt), { signal });
    } finally {
      signal.removeEventListener("abort", onAbort);
      unsub();
      await session.dispose().catch(() => {});
    }
  }

  private async checkChildBudget(child: ActiveChildState): Promise<void> {
    const limit = child.record.budgetLimitUsd;
    if (!limit || limit <= 0) return;
    const ratio = child.record.costUsd / limit;

    // Soft wrap-up nudge only — never arbitrarily hard-kill a child mid-investigation or mid-PoC
    // while global budget (if configured) still has headroom.
    if (ratio >= 0.8 && !child.softBudgetWarned) {
      child.softBudgetWarned = true;
      this.deps.eventBus.emit({
        type: "budget_warning",
        scope: "agent",
        agentId: child.record.agentId,
        ratio,
        costUsd: child.record.costUsd,
        limitUsd: limit,
      });
      if (child.session && child.record.role !== "adversary") {
        const msg =
          "[Soft Budget Notice] You have used a large share of the configured run budget; write your verified facts/claims to the blackboard and wrap up cleanly when ready.";
        child.pendingSteers.push(msg);
        await child.session.deliverPrompt(msg, "steer").catch(() => {});
      }
    }
  }

  private resetChildWatchdogCooldown(child: ActiveChildState, reason?: WatchdogAlertReason): void {
    const targets: WatchdogAlertReason[] = reason
      ? [reason]
      : ["failure_loop", "tool_stall", "idle_stall"];
    for (const r of targets) {
      child.watchdogCooldown[r] = { count: 0, nextAllowedAtMs: 0 };
    }
  }

  private appendTailLines(lines: string[], chunk: string, maxLines = 50): void {
    const incoming = chunk
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    for (const line of incoming) {
      lines.push(line);
    }
    if (lines.length > maxLines) {
      lines.splice(0, lines.length - maxLines);
    }
  }

  private handleSessionEvent(
    record: AgentTaskRecord,
    ev: SessionStreamEvent,
    child?: ActiveChildState,
  ): void {
    const now = Date.now();
    if (child) {
      child.lastActivityAtMs = now;
    }

    switch (ev.type) {
      case "text_delta":
        if (child) {
          child.currentTurnText += ev.delta;
          child.terminalTurnText += ev.delta;
          if (child.currentTurnText.trim().length > 0) {
            child.lastAssistantSnippet = child.currentTurnText.trim();
          }
        }
        this.deps.eventBus.emit({ type: "agent_text_delta", agentId: record.agentId, delta: ev.delta });
        break;
      case "thinking_delta":
        this.deps.eventBus.emit({ type: "agent_thinking_delta", agentId: record.agentId, delta: ev.delta });
        break;
      case "tool_start": {
        if (child) {
          // Prose streamed before a tool call is mid-loop narration, never final delivery
          child.terminalTurnText = "";
          child.toolCallCounts.set(ev.toolName, (child.toolCallCounts.get(ev.toolName) ?? 0) + 1);
          const callKey = ev.toolCallId || `${ev.toolName}#${++child.toolFallbackSeq}`;
          child.activeTools.set(callKey, {
            toolCallId: callKey,
            toolName: ev.toolName,
            argsPreview: ev.argsPreview,
            startedAtMs: now,
            lastOutputAtMs: now,
            liveTailLines: [],
          });
        }
        this.recordAction(record, "tool_start", `${ev.toolName}(${ev.argsPreview})`);
        this.deps.eventBus.emit({
          type: "agent_tool_start",
          agentId: record.agentId,
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          argsPreview: ev.argsPreview,
        });
        break;
      }
      case "tool_output": {
        if (child) {
          let target = ev.toolCallId ? child.activeTools.get(ev.toolCallId) : undefined;
          if (!target && ev.toolName) {
            for (const t of child.activeTools.values()) {
              if (t.toolName === ev.toolName) target = t;
            }
          }
          if (!target && child.activeTools.size === 1) {
            target = child.activeTools.values().next().value;
          }
          if (target) {
            target.lastOutputAtMs = now;
            this.appendTailLines(target.liveTailLines, ev.chunk, 50);
          }
        }
        break;
      }
      case "tool_end": {
        if (child) {
          if (ev.toolCallId && child.activeTools.has(ev.toolCallId)) {
            child.activeTools.delete(ev.toolCallId);
          } else {
            for (const [k, t] of child.activeTools.entries()) {
              if (t.toolName === ev.toolName) {
                child.activeTools.delete(k);
                break;
              }
            }
          }

          if (ev.isError) {
            const errDetail = (ev.resultPreview || "(empty error)").trim();
            child.recentErrors.push({ ts: new Date().toISOString(), toolName: ev.toolName, detail: errDetail });
            if (child.recentErrors.length > 5) child.recentErrors.shift();

            if (ev.toolName === "sandbox_prepare") {
              child.consecutivePrepareErrors += 1;
            }
            if (ev.toolName !== "grep" && ev.toolName !== "find") {
              child.consecutiveToolErrors += 1;
            }
            void this.evaluateChildWatchdog(child, now);
          } else {
            child.consecutiveToolErrors = 0;
            if (ev.toolName === "sandbox_prepare") {
              child.consecutivePrepareErrors = 0;
              child.lastAlertedPrepareErrorCount = 0;
              child.hasPrepareSucceeded = true;
              this.resetChildWatchdogCooldown(child);
            } else {
              // Do NOT reset `failure_loop` backoff while unresolved `sandbox_prepare` failures remain!
              this.resetChildWatchdogCooldown(child, "tool_stall");
              this.resetChildWatchdogCooldown(child, "idle_stall");
              if (child.consecutivePrepareErrors === 0) {
                this.resetChildWatchdogCooldown(child, "failure_loop");
              }
            }
          }
        }
        const actionDetail = ev.isError
          ? `${ev.toolName} -> ERR: ${(ev.resultPreview || "").trim()}`
          : `${ev.toolName} -> OK`;
        this.recordAction(record, "tool_end", actionDetail);
        this.deps.eventBus.emit({
          type: "agent_tool_end",
          agentId: record.agentId,
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          isError: ev.isError,
          resultPreview: ev.resultPreview,
        });
        break;
      }
      case "turn_end":
        if (child) {
          if (ev.text.trim()) {
            child.lastAssistantSnippet = ev.text.trim();
          }
          if (ev.stopReason) {
            child.lastStopReason = ev.stopReason;
          }
          child.currentTurnText = "";
        }
        break;
      case "usage":
        record.turns += 1;
        record.inputTokens += ev.usage.inputTokens;
        record.outputTokens += ev.usage.outputTokens;
        record.cacheReadTokens += ev.usage.cacheReadTokens;
        record.cacheWriteTokens += ev.usage.cacheWriteTokens;
        record.costUsd += ev.usage.costUsd;
        if (ev.usage.pricingKnown === false) {
          record.pricingKnown = false;
        } else if (ev.usage.pricingKnown === true && record.pricingKnown === undefined) {
          record.pricingKnown = true;
        }
        if (ev.usage.contextUsageRatio !== undefined) {
          record.contextUsageRatio = ev.usage.contextUsageRatio;
        }
        this.deps.telemetry.recordUsage(record.agentId, ev.usage);
        this.emitTelemetry(false);
        break;
    }
  }

  private async evaluateAllWatchdogs(): Promise<void> {
    if (this.aborted) return;
    const now = Date.now();
    for (const child of this.activeChildren.values()) {
      if (child.record.status !== "running") continue;
      await this.evaluateChildWatchdog(child, now);
    }
  }

  private async evaluateChildWatchdog(child: ActiveChildState, nowMs: number): Promise<void> {
    if (this.aborted || child.record.status !== "running") return;

    const triggerAlert = async (
      reason: WatchdogAlertReason,
      headline: string,
      liveTail?: string[],
    ): Promise<boolean> => {
      const state = child.watchdogCooldown[reason];
      if (nowMs < state.nextAllowedAtMs) return false;

      const cooldownMs = this.watchdogCfg.baseCooldownMs * Math.pow(2, Math.min(state.count, 3));
      state.count += 1;
      state.nextAllowedAtMs = nowMs + cooldownMs;

      const elapsedSec = Math.max(0, Math.round((nowMs - child.startedAtMs) / 1000));
      const idleSec = Math.max(0, Math.round((nowMs - child.lastActivityAtMs) / 1000));
      let hasActivePrepare = false;
      const activeList = [...child.activeTools.values()].map((t) => {
        if (t.toolName === "sandbox_prepare") hasActivePrepare = true;
        const phase = extractFlintPhase(t.liveTailLines);
        const phasePart = phase ? `phase=${phase}, ` : "";
        return `${t.toolName} (${phasePart}running ${Math.round((nowMs - t.startedAtMs) / 1000)}s, silent ${Math.round((nowMs - t.lastOutputAtMs) / 1000)}s) args=${t.argsPreview.slice(0, 180)}`;
      });

      const lines: string[] = [
        `[WATCHDOG ALERT: ${reason}] ${child.record.agentId} (${child.record.role}${child.record.claimId ? `, claim=${child.record.claimId}` : ""})`,
        `Issue: ${headline}`,
        `Runtime: elapsed=${elapsedSec}s, idle=${idleSec}s, turns=${child.record.turns}, consecutiveErrors=${child.consecutiveToolErrors}, prepareErrors=${child.consecutivePrepareErrors}`,
      ];
      if (activeList.length > 0) {
        lines.push(`Active tools:\n${activeList.map((a) => `  - ${a}`).join("\n")}`);
      }
      if (hasActivePrepare) {
        lines.push(
          `Sandbox fact: aborting an in-progress \`sandbox_prepare\` destroys the uncommitted build container — files printed in its live tail are NOT persisted to any snapshot until \`docker commit\` completes.`,
        );
      }
      if (liveTail && liveTail.length > 0) {
        lines.push(`Live tool output tail (last ${liveTail.length} lines):\n${liveTail.join("\n")}`);
      }
      if (child.recentErrors.length > 0) {
        const last3 = child.recentErrors.slice(-3);
        lines.push(
          `Recent errors:\n${last3.map((e) => `  - [${e.toolName}] ${e.detail}`).join("\n")}`,
        );
      }
      if (child.artifactsWritten.length > 0) {
        lines.push(`Artifacts written so far: ${child.artifactsWritten.join(", ")}`);
      }
      if (child.record.role === "verifier" && this.deps.sandboxRuntime?.getHostPressureSummary) {
        const pressure = this.deps.sandboxRuntime.getHostPressureSummary();
        if (pressure) {
          lines.push(
            `Host Docker pressure (shared across all active runs): ${pressure} — elevated latencies here reflect host disk/daemon queueing, NOT a broken single sandbox.`,
          );
        }
      }
      if (child.record.role === "verifier" && this.deps.sandboxRuntime?.formatPeerEnvIndex) {
        const peerEnv = (await this.deps.sandboxRuntime.formatPeerEnvIndex().catch(() => ""))?.trim();
        if (peerEnv) {
          lines.push(`Peer environment status:\n${peerEnv}`);
        }
      }
      if (child.record.role === "adversary") {
        lines.push(
          `Note: Adversary cannot receive prompts; either keep waiting or use \`cancel_agent\` if genuinely wedged.`,
        );
      } else {
        lines.push(
          `Decide autonomously: keep waiting if legitimate progress is underway, \`send_agent_prompt(behavior="steer"|"interrupt")\` to redirect, or \`cancel_agent\` to cut losses.`,
        );
      }

      // Watchdog alert already surfaces live progress/tail to Lead for this agent
      this.inspectedInCurrentLeadTurn.add(child.record.agentId);
      this.deps.eventBus.emit({
        type: "watchdog_alert",
        agentId: child.record.agentId,
        role: child.record.role,
        reason,
        detail: headline,
      });
      this.pushWake({
        priority: "watchdog",
        text: lines.join("\n"),
      });
      return true;
    };

    // 1. Failure loop (high-signal consecutive failures)
    if (
      !child.hasPrepareSucceeded &&
      child.consecutivePrepareErrors >= this.watchdogCfg.consecutivePrepareErrorThreshold &&
      child.consecutivePrepareErrors > child.lastAlertedPrepareErrorCount
    ) {
      if (
        await triggerAlert(
          "failure_loop",
          `sandbox_prepare failed ${child.consecutivePrepareErrors} consecutive times without a working snapshot.`,
        )
      ) {
        child.lastAlertedPrepareErrorCount = child.consecutivePrepareErrors;
        return;
      }
    } else if (child.consecutiveToolErrors >= this.watchdogCfg.consecutiveToolErrorThreshold) {
      if (
        await triggerAlert(
          "failure_loop",
          `${child.consecutiveToolErrors} consecutive tool errors.`,
        )
      ) {
        return;
      }
    }

    // 2. Tool stall (silent hang OR long-running check-in with live tail)
    if (child.activeTools.size > 0) {
      for (const tool of child.activeTools.values()) {
        const silentMs = nowMs - tool.lastOutputAtMs;
        const runMs = nowMs - tool.startedAtMs;
        const phase = extractFlintPhase(tool.liveTailLines);
        const isExpectedQuietPhase =
          tool.toolName === "deterministic_replay" ||
          ((tool.toolName === "sandbox_prepare" || tool.toolName === "env_build") &&
            (phase === "docker_commit" ||
              phase === "wait_commit_slot" ||
              phase === "wait_docker_queue" ||
              phase === "wait_peer_build"));

        // `docker_commit`, admission queues, `wait_peer_build`, and engine `deterministic_replay`
        // emit heartbeats and legitimately span several minutes: exempt from 300s silent-stall alert
        // while still keeping `toolLongRunCheckMs` active so true daemon deadlocks are never hidden.
        if (!isExpectedQuietPhase && silentMs >= this.watchdogCfg.toolSilentStallMs) {
          if (
            await triggerAlert(
              "tool_stall",
              `Active tool "${tool.toolName}" has produced no output for ${Math.round(silentMs / 1000)}s (running ${Math.round(runMs / 1000)}s).`,
              tool.liveTailLines,
            )
          ) {
            return;
          }
        }
        if (runMs >= this.watchdogCfg.toolLongRunCheckMs) {
          const phaseSuffix = phase ? ` [phase=${phase}]` : "";
          if (
            await triggerAlert(
              "tool_stall",
              `Active tool "${tool.toolName}"${phaseSuffix} has been running continuously for ${Math.round(runMs / 1000)}s; check live tail to confirm real progress vs stall.`,
              tool.liveTailLines,
            )
          ) {
            return;
          }
        }
      }
      return;
    }

    // 3. Idle stall (no active tool, zero stream events)
    const idleMs = nowMs - child.lastActivityAtMs;
    if (idleMs >= this.watchdogCfg.idleStallMs) {
      await triggerAlert(
        "idle_stall",
        `No active tool and no model/stream activity for ${Math.round(idleMs / 1000)}s.`,
      );
    }
  }

  private formatActiveChildrenHealthSummary(): string {
    const now = Date.now();
    const lines: string[] = [];
    for (const child of this.activeChildren.values()) {
      if (child.record.status !== "running" && child.record.status !== "queued") continue;
      if (child.record.status === "queued") {
        lines.push(`- ${child.record.agentId} (${child.record.role}${child.record.claimId ? ` ${child.record.claimId}` : ""}) [queued]`);
        continue;
      }
      const elapsedSec = Math.max(0, Math.round((now - child.startedAtMs) / 1000));
      const longestTool = [...child.activeTools.values()].sort((a, b) => a.startedAtMs - b.startedAtMs)[0];
      const activePart = longestTool
        ? `active=${longestTool.toolName} ${Math.round((now - longestTool.startedAtMs) / 1000)}s`
        : `idle=${Math.round((now - child.lastActivityAtMs) / 1000)}s`;
      const errPart =
        child.consecutiveToolErrors > 0 || child.consecutivePrepareErrors > 0
          ? ` | errs=${child.consecutiveToolErrors}${child.consecutivePrepareErrors > 0 ? `(prep:${child.consecutivePrepareErrors})` : ""}`
          : "";
      lines.push(
        `- ${child.record.agentId} (${child.record.role}${child.record.claimId ? ` ${child.record.claimId}` : ""}) [running ${elapsedSec}s | ${activePart}${errPart} | artifacts=${child.artifactsWritten.length}]`,
      );
    }
    const hostPressure = this.deps.sandboxRuntime?.getHostPressureSummary?.();
    if (hostPressure) {
      lines.push(`- [Host Docker Pressure] ${hostPressure}`);
    }
    return lines.length > 0 ? `## Active Children\n${lines.join("\n")}` : "";
  }

  private async deliverChildPrompt(params: {
    agentId: string;
    message: string;
    behavior?: DeliveryBehavior;
  }): Promise<{ ok: boolean; agentId: string; behavior: DeliveryBehavior; delivered: string; note?: string }> {
    const behavior: DeliveryBehavior = params.behavior ?? "steer";
    const child = this.activeChildren.get(params.agentId);
    if (!child) {
      return { ok: false, agentId: params.agentId, behavior, delivered: "not_found", note: "Agent not found." };
    }

    // P1-12 FIX: Reject ALL prompt delivery behaviors (`queue`, `steer`, `interrupt`) on independent Adversary!
    if (child.record.role === "adversary") {
      return {
        ok: false,
        agentId: params.agentId,
        behavior,
        delivered: "forbidden",
        note: "Invariant violation: sending prompts (queue/steer/interrupt) to an independent Adversary is forbidden. Use `cancel_agent` to stop it instead.",
      };
    }

    if (!child.session) {
      return {
        ok: false,
        agentId: params.agentId,
        behavior,
        delivered: "inactive",
        note: `Agent ${params.agentId} is currently ${child.record.status} (no active session).`,
      };
    }

    if (behavior === "interrupt") {
      // P0-9 + V1.1 FIX: Store interrupt prompt for clean next-turn execution, abort with confirmation bound
      child.pendingInterruptPrompt = params.message;
      this.resetChildWatchdogCooldown(child);
      let confirmTimer: NodeJS.Timeout | undefined;
      const deliveredResult = await (async () => {
        try {
          return await Promise.race([
            child.session!.deliverPrompt(params.message, "interrupt"),
            new Promise<"interrupted_unresponsive">((resolve) => {
              confirmTimer = setTimeout(() => resolve("interrupted_unresponsive"), this.watchdogCfg.interruptConfirmMs);
              confirmTimer.unref();
            }),
          ]);
        } finally {
          if (confirmTimer) clearTimeout(confirmTimer);
        }
      })();
      this.recordAction(child.record, "steer", `[interrupt] ${params.message}`);
      this.deps.eventBus.emit({
        type: "prompt_delivered",
        targetAgentId: params.agentId,
        behavior,
        source: "lead",
        message: params.message,
      });
      return {
        ok: true,
        agentId: params.agentId,
        behavior,
        delivered: deliveredResult,
        note:
          deliveredResult === "interrupted_unresponsive"
            ? "Abort signal sent; child session did not settle within confirmation window (use `cancel_agent` if it remains wedged)."
            : undefined,
      };
    }

    if (behavior === "steer") {
      child.pendingSteers.push(params.message);
      this.resetChildWatchdogCooldown(child);
    }

    const res = await child.session.deliverPrompt(params.message, behavior);
    this.recordAction(child.record, "steer", `[${behavior}] ${params.message}`);
    this.deps.eventBus.emit({
      type: "prompt_delivered",
      targetAgentId: params.agentId,
      behavior,
      source: "lead",
      message: params.message,
    });

    let steerNote: string | undefined;
    if (behavior === "steer" && child.activeTools.size > 0) {
      const now = Date.now();
      const longest = [...child.activeTools.values()].sort((a, b) => a.startedAtMs - b.startedAtMs)[0];
      const runningSec = Math.round((now - longest.startedAtMs) / 1000);
      if (runningSec >= 15) {
        steerNote = `Queued until active tool "${longest.toolName}" (running ${runningSec}s) finishes; use behavior="interrupt" to abort the running tool immediately.`;
      }
    }

    return { ok: true, agentId: params.agentId, behavior, delivered: res, note: steerNote };
  }

  async deliverHumanPrompt(
    message: string,
    behavior: DeliveryBehavior = "steer",
    targetAgentId = "lead",
  ): Promise<{
    targetAgentId: string;
    behavior: DeliveryBehavior;
    delivered: "immediate_steer" | "queued" | "interrupted" | "woke_lead";
  }> {
    if (targetAgentId && targetAgentId !== "lead") {
      const childRes = await this.deliverChildPrompt({ agentId: targetAgentId, message, behavior });
      if (!childRes.ok) {
        throw new Error(childRes.note ?? `Failed to deliver prompt to ${targetAgentId}`);
      }
      return {
        targetAgentId,
        behavior,
        delivered:
          behavior === "interrupt"
            ? "interrupted"
            : behavior === "queue"
              ? "queued"
              : "immediate_steer",
      };
    }

    this.recordAction(this.leadRecord, "steer", `[human:${behavior}] ${message}`);
    this.deps.eventBus.emit({
      type: "prompt_delivered",
      targetAgentId: "lead",
      behavior,
      source: "human",
      message,
    });

    const formattedHumanMsg = `[HUMAN ${behavior.toUpperCase()} — HIGHEST PRIORITY]\n${message}\n(If any active/queued child agent contradicts this directive, cancel or steer it immediately.)`;

    // If Lead is waiting_for_children or idle, wake it IMMEDIATELY
    if (this.leadWorkState === "waiting_for_children" || !this.leadSession?.isStreaming()) {
      this.pushWake({ priority: "human", text: formattedHumanMsg });
      return { targetAgentId: "lead", behavior, delivered: "woke_lead" };
    }

    // P0-9 FIX: On `interrupt`, save prompt cleanly for the orchestrator loop and abort active turn without racing!
    if (behavior === "interrupt") {
      this.clearActiveWakeTimer();
      this.leadPendingInterruptPrompt = formattedHumanMsg;
      await this.leadSession.deliverPrompt(formattedHumanMsg, "interrupt");
      return { targetAgentId: "lead", behavior, delivered: "interrupted" };
    }

    if (behavior === "steer") {
      this.leadPendingSteers.push({ text: formattedHumanMsg, isHuman: true, priority: "human" });
    }
    const mode = await this.leadSession.deliverPrompt(formattedHumanMsg, behavior);
    return {
      targetAgentId: "lead",
      behavior,
      delivered: mode === "queued" ? "queued" : "immediate_steer",
    };
  }

  async cancelAgent(
    agentId: string,
    reason: string,
    opts?: { markEnvBlocked?: boolean },
  ): Promise<boolean> {
    if (agentId === "lead") {
      await this.abort(reason);
      return true;
    }
    const cancelled = await this.queue.cancel(agentId, reason);
    if (cancelled && opts?.markEnvBlocked) {
      await this.recordCancelledVerifierEnvBlocked(agentId, reason);
    }
    return cancelled;
  }

  private async recordCancelledVerifierEnvBlocked(
    agentId: string,
    reason: string,
  ): Promise<string | undefined> {
    const child = this.activeChildren.get(agentId);
    if (!child || child.record.role !== "verifier" || !child.record.claimId) return undefined;
    const claimId = child.record.claimId;
    const claim = await this.deps.blackboard.getClaim(claimId, false);
    if (!claim || claim.status === "confirmed" || claim.status === "refuted") return undefined;

    const snap = this.deps.sandboxRuntime?.getPreparedSnapshot(claimId);
    const tier: "L1" | "L2" = snap && snap.snapshotImage !== snap.baseImage ? "L2" : "L1";
    const isInfraCancel =
      child.recentErrors.some((e) => e.detail.includes("[Flint Sandbox Infra:")) ||
      /docker|sandbox.*(?:timeout|wedged|unusable|overload|contention)|container_start/i.test(reason);

    await this.deps.blackboard.recordVerificationResult({
      claimId,
      verdict: "ENV_BLOCKED",
      blockReason: isInfraCancel ? "infra" : "harness",
      agentId,
      model: child.record.model,
      tier,
      summary: `Verification cancelled by Lead: ${reason}`,
      reportMarkdown: [
        `# Verification Halted (${isInfraCancel ? "Infrastructure / Sandbox Contention" : "Cancelled by Lead"})`,
        ``,
        `- Claim: ${claimId}`,
        `- Verifier: ${agentId} (${child.record.model})`,
        `- Block Reason: ${isInfraCancel ? "infra" : "harness"}`,
        `- Reason: ${reason}`,
        ``,
        isInfraCancel
          ? `Dynamic verification was interrupted due to sandbox/Docker infrastructure contention (not a proven target blocker); re-run verification when host load clears.`
          : `Dynamic verification was halted by Lead; static finding remains pending dynamic proof.`,
      ].join("\n"),
    });
    await this.refreshBoardCache();
    return claimId;
  }

  async abort(reason: string): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    this.abortReason = reason;
    this.clearActiveWakeTimer();
    await this.queue.cancelAll(reason);
    if (this.activeCoverageReviewSession) {
      await this.activeCoverageReviewSession.abort().catch(() => {});
    }
    if (this.leadSession) {
      await this.leadSession.abort().catch(() => {});
    }
    this.pushWake({ priority: "human", text: `[ABORT] ${reason}` });
  }

  async start(initialPrompt?: string): Promise<{ summary: string; reportPath: string }> {
    await this.deps.blackboard.init();
    await this.refreshBoardCache();
    this.waveStartedAtMs = Date.now();
    this.leadRecord.waveStartedAt = new Date(this.waveStartedAtMs).toISOString();

    // P1-7 + V1.3 + V1.7 FIX: Strip plaintext apiKeys, preserve original startedAt across resumes,
    // clear any stale prior error, and record git HEAD!
    const existingMeta = await this.deps.blackboard.loadRunMeta().catch(() => null);
    const revision = await readRepoRevision(this.deps.config.repoPath);
    await this.deps.blackboard.saveRunMeta({
      runId: this.runId,
      repoPath: this.deps.config.repoPath,
      ...revision,
      auditDir: this.deps.config.auditDir,
      status: "working",
      error: undefined,
      startedAt: existingMeta?.startedAt ?? new Date().toISOString(),
      freshRound: this.deps.config.freshRound,
      sameFamilyWarning: this.sameFamilyWarning,
      budgetUsd: this.deps.config.budgetUsd,
      config: {
        repoPath: this.deps.config.repoPath,
        auditDir: this.deps.config.auditDir,
        budgetUsd: this.deps.config.budgetUsd,
        wallClockMinutes: this.deps.config.wallClockMinutes,
        maxConcurrentAgents: this.deps.config.maxConcurrentAgents,
        enableDynamicVerification: this.deps.config.enableDynamicVerification,
        freshRound: this.deps.config.freshRound,
        businessContextPath: this.deps.config.businessContextPath,
        businessContextText: this.deps.config.businessContextText,
        skillsDirs: this.deps.config.skillsDirs,
        unsafeHostBash: this.deps.config.unsafeHostBash,
        staticSandboxMode: this.deps.config.staticSandboxMode,
        // Persist only non-secret external runtime metadata (NEVER plaintext verifyEnv values!)
        ...(this.deps.config.verifyImage ? { verifyImage: this.deps.config.verifyImage } : {}),
        ...(this.deps.config.verifyNetwork ? { verifyNetwork: this.deps.config.verifyNetwork } : {}),
        ...(this.deps.config.verifyMemory ? { verifyMemory: this.deps.config.verifyMemory } : {}),
        ...(this.deps.config.verifySeccompUnconfined ? { verifySeccompUnconfined: true } : {}),
        ...(this.deps.config.extraRoMounts?.length ? { extraRoMounts: this.deps.config.extraRoMounts } : {}),
        roles: stripSecretsFromRoles(this.deps.config.roles),
      },
    });

    if (this.deps.isResume) {
      this.deps.eventBus.emit({
        type: "run_resumed",
        auditDir: this.deps.config.auditDir,
        existingFacts: this.cachedFactsCount,
        existingClaims: this.cachedClaims.length,
        ...(this.deps.cumulativeTelemetry ? { cumulativeTelemetry: true } : {}),
      });
    } else {
      this.deps.eventBus.emit({
        type: "run_started",
        repoPath: this.deps.config.repoPath,
        auditDir: this.deps.config.auditDir,
        freshRound: this.deps.config.freshRound,
        sameFamilyWarning: this.sameFamilyWarning,
        ...(this.deps.cumulativeTelemetry ? { cumulativeTelemetry: true } : {}),
      });
    }

    const buildInspectSnapshot = (agentId: string, includeRecentEvents?: boolean): Record<string, unknown> => {
      const rec = this.getAgent(agentId);
      if (!rec) return { found: false, agentId };
      const child = this.activeChildren.get(agentId);
      const now = Date.now();
      return {
        found: true,
        agentId: rec.agentId,
        role: rec.role,
        claimId: rec.claimId,
        challengeMode: rec.challengeMode,
        status: rec.status,
        model: rec.model,
        family: rec.family,
        costUsd: Number(rec.costUsd.toFixed(4)),
        turns: rec.turns,
        contextUsageRatio: rec.contextUsageRatio,
        elapsedSec: child ? Math.max(0, Math.round((now - child.startedAtMs) / 1000)) : undefined,
        idleSec: child ? Math.max(0, Math.round((now - child.lastActivityAtMs) / 1000)) : undefined,
        activeTools: child
          ? [...child.activeTools.values()].map((t) => ({
              toolCallId: t.toolCallId,
              toolName: t.toolName,
              phase: extractFlintPhase(t.liveTailLines),
              argsPreview: t.argsPreview,
              runningForSec: Math.max(0, Math.round((now - t.startedAtMs) / 1000)),
              silentForSec: Math.max(0, Math.round((now - t.lastOutputAtMs) / 1000)),
              liveTail: [...t.liveTailLines],
            }))
          : undefined,
        consecutiveToolErrors: child?.consecutiveToolErrors,
        consecutivePrepareErrors: child?.consecutivePrepareErrors,
        recentErrors: child?.recentErrors ? [...child.recentErrors] : undefined,
        artifactsWritten: child?.artifactsWritten,
        lastAssistantSnippet: child?.lastAssistantSnippet || undefined,
        summary: rec.summary,
        error: rec.error,
        recentActions: includeRecentEvents ? rec.recentActions : undefined,
      };
    };

    const leadTools = createLeadToolHandlers({
      spawnAgent: (p) => this.spawnChild(p),
      sendAgentPrompt: (p) => this.deliverChildPrompt(p),
      inspectAgent: async ({ agentId, includeRecentEvents }) => {
        this.inspectedInCurrentLeadTurn.add(agentId);
        return buildInspectSnapshot(agentId, includeRecentEvents);
      },
      cancelAgent: async ({ agentId, reason, markEnvBlocked, force }) => {
        // V1.3 Anti-misfire confirmation (inspired by Muteki drop_step -> peek_step):
        // Require live inspection before killing a running child unless `force: true`,
        // already inspected/watchdog-alerted this turn, or acting under highest-priority Human Steer.
        const targetRec = this.getAgent(agentId);
        if (
          targetRec &&
          targetRec.status === "running" &&
          !force &&
          !this.leadTurnHasHumanDirective &&
          !this.inspectedInCurrentLeadTurn.has(agentId)
        ) {
          this.inspectedInCurrentLeadTurn.add(agentId);
          return {
            ok: false,
            agentId,
            reason,
            needsConfirmation: true,
            liveSnapshot: buildInspectSnapshot(agentId, true),
          };
        }
        const ok = await this.cancelAgent(agentId, reason, { markEnvBlocked });
        let envBlockedClaimId: string | undefined;
        if (ok && markEnvBlocked) {
          const child = this.activeChildren.get(agentId);
          if (child?.record.role === "verifier" && child.record.claimId) {
            const claim = await this.deps.blackboard.getClaim(child.record.claimId, false);
            if (claim?.status === "env_blocked") {
              envBlockedClaimId = claim.id;
            }
          }
        }
        return { ok, agentId, reason, envBlockedClaimId };
      },
      supersedeFact: async ({ factId, reason, supersededBy }) => {
        try {
          const updated = await this.deps.blackboard.supersedeFact({
            factId,
            supersededBy: supersededBy || "lead",
            reason,
          });
          await this.refreshBoardCache();
          return {
            ok: true,
            factId: updated.id,
            supersededBy: updated.supersededBy,
            reason: updated.supersededReason,
          };
        } catch (err) {
          return {
            ok: false,
            factId,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
      markClaimDuplicate: async ({ claimId, duplicateOf, reason }) => {
        try {
          const updated = await this.deps.blackboard.markClaimDuplicate({
            claimId,
            duplicateOf,
            reason,
          });
          await this.refreshBoardCache();
          return {
            ok: true,
            claimId: updated.id,
            duplicateOf: updated.duplicateOf,
            reason: updated.duplicateReason,
          };
        } catch (err) {
          return {
            ok: false,
            claimId,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
      getClaimsIndex: () => this.deps.blackboard.getClaimsTitleIndex(),
    });

    const leadWritten: Array<{ kind: "fact" | "claim" | "note" | "verified" | "env_note"; relPath: string }> = [];

    this.leadSession = await this.deps.sessionFactory({
      agentId: "lead",
      role: "lead",
      repoPath: this.deps.config.repoPath,
      auditDir: this.deps.config.auditDir,
      model: this.deps.config.roles.lead.model,
      systemPrompt: this.deps.buildSystemPrompt({ role: "lead", agentId: "lead" }),
      skills: this.deps.getSkillsForRole("lead"),
      customTools: leadTools,
      getTelemetryBlock: () => this.getTelemetry().formatted,
      onFileTouched: (absPath) => this.deps.telemetry.recordFileTouched(absPath),
      sandboxMode: "static",
      hideNotesDir: this.deps.config.freshRound,
      allowFactWrite: true,
      allowClaimWrite: false,
      allowVerifiedWrite: false,
      allowEnvNotesWrite: false,
      onBlackboardWrite: (kind, relPath) => {
        const normalized = relPath.replace(/\\/g, "/");
        this.recordAction(this.leadRecord, kind === "verified" ? "status" : kind, `wrote ${normalized}`);
        this.enqueueIndexWrite("lead", this.leadRecord.family, { kind, relPath: normalized });
      },
    });

    const unsubLead = this.leadSession.subscribe((ev) => {
      // P1-11 FIX: Clear Lead pending steers ONLY when Pi actually starts that user message!
      if (ev.type === "user_message_started" && this.leadPendingSteers.length > 0) {
        this.leadPendingSteers = this.leadPendingSteers.filter((s) => !ev.text.includes(s.text));
      }
      this.handleSessionEvent(this.leadRecord, ev);
    });

    ensureModelsCatalogFreshInBackground();
    this.leadRecord.startedAt = new Date().toISOString();
    this.telemetryTimer = setInterval(() => {
      this.emitTelemetry(false);
    }, 5000);
    this.telemetryTimer.unref();
    this.watchdogTimer = setInterval(() => {
      void this.evaluateAllWatchdogs();
    }, this.watchdogCfg.checkIntervalMs);
    this.watchdogTimer.unref();

    let finalSummary = "";

    try {
      const displayRepo = this.deps.promptRepoPath ?? this.deps.config.repoPath;
      let nextPrompt =
        initialPrompt ||
        (this.deps.isResume && this.deps.resumeBrief
          ? `Resume this security audit cleanly from disk state.\n\n${this.deps.resumeBrief}`
          : this.deps.resumeBrief
            ? `Begin white-box security audit of repository \`${displayRepo}\`. Map top-level architecture quickly, dispatch concurrent investigators, and follow reactive wakeup discipline.\n\n${this.deps.resumeBrief}`
            : `Begin white-box security audit of repository \`${displayRepo}\`. Map top-level architecture quickly, dispatch concurrent investigators, and follow reactive wakeup discipline.`);

      while (!this.aborted) {
        this.setLeadState("working");
        this.leadTurnHasHumanDirective = nextPrompt.includes("[HUMAN ") || nextPrompt.includes("[Re-delivered Human Steer");
        const isFinalBudgetTurn = this.globalBudgetHardHit;

        try {
          const turnSummary = await withExponentialBackoff(() => this.leadSession!.prompt(nextPrompt));
          if (turnSummary.trim()) {
            finalSummary = turnSummary;
          }
        } catch (err) {
          this.clearActiveWakeTimer();
          // P0-9 FIX: If aborted specifically by human `interrupt`, cleanly run the interrupt message next!
          if (this.leadPendingInterruptPrompt && !this.aborted) {
            nextPrompt = this.leadPendingInterruptPrompt;
            this.leadPendingInterruptPrompt = null;
            // Preserve ALL unread steered items (both human steers and wake notifications) across interrupt
            const unreadSteers = this.leadPendingSteers.splice(0);
            for (const item of unreadSteers) {
              this.wakeInbox.push({ priority: item.priority, text: item.text });
            }
            continue;
          }
          if (this.aborted) break;
          throw err;
        }
        this.clearActiveWakeTimer();

        if (leadWritten.length > 0) {
          const batch = leadWritten.splice(0);
          await this.indexWrittenArtifacts("lead", this.leadRecord.family, batch);
        }

        // P0-9 FIX: Check if an interrupt arrived just as the turn completed
        if (this.leadPendingInterruptPrompt && !this.aborted) {
          nextPrompt = this.leadPendingInterruptPrompt;
          this.leadPendingInterruptPrompt = null;
          const unreadSteers = this.leadPendingSteers.splice(0);
          for (const item of unreadSteers) {
            this.wakeInbox.push({ priority: item.priority, text: item.text });
          }
          continue;
        }

        // P1-2 FIX: After 1 wrap-up turn under hard budget limit, stop immediately!
        if (isFinalBudgetTurn) {
          this.leadHardBudgetWrapUpDone = true;
          break;
        }

        // P1-11 FIX: Re-deliver any unread steers via wake inbox so guidance & active wakes are NEVER dropped!
        if (this.leadPendingSteers.length > 0) {
          const pending = this.leadPendingSteers.splice(0);
          const humanPending = pending.filter((s) => s.isHuman).map((s) => s.text);
          if (humanPending.length > 0) {
            this.pushWake({
              priority: "human",
              text: `[Re-delivered Human Steer (unread before turn end)]\n${humanPending.join("\n\n")}`,
            });
          }
          for (const wakeItem of pending.filter((s) => !s.isHuman)) {
            this.pushWake({ priority: wakeItem.priority, text: wakeItem.text });
          }
        }

        // Context compaction is delegated directly to Pi SDK's native auto-compaction engine
        // (threshold + overflow recovery + tool-call-safe cut points + file-op preservation).

        if (this.aborted) break;

        if (this.wakeInbox.length > 0) {
          this.inspectedInCurrentLeadTurn.clear();
          nextPrompt = this.drainWakeInbox();
          continue;
        }

        if (this.queue.hasUnsettledWork() && !this.leadHardBudgetWrapUpDone) {
          this.inspectedInCurrentLeadTurn.clear();
          this.setLeadState(
            "waiting_for_children",
            `active=${this.queue.getActiveCount()}, queued=${this.queue.getQueuedCount()}`,
          );
          while (
            !this.aborted &&
            !this.leadPendingInterruptPrompt &&
            this.wakeInbox.length === 0 &&
            this.queue.hasUnsettledWork()
          ) {
            await this.waitForWake(10000);
            this.emitTelemetry();
          }
          if (this.aborted) break;
          if (this.leadPendingInterruptPrompt) {
            nextPrompt = this.leadPendingInterruptPrompt;
            this.leadPendingInterruptPrompt = null;
            continue;
          }
          if (this.wakeInbox.length > 0) {
            nextPrompt = this.drainWakeInbox();
            continue;
          }
        }

        // One-time, zero-threshold AI-Native coverage & blindspot self-check before finalizing:
        // gives Lead a single reflective pause to compare its Attack Surface Map, active claims,
        // and honest low-coverage directories. Lead has full authority to conclude immediately
        // or dispatch a targeted Wave 2 / Challenger; NEVER repeats more than once.
        if (
          !this.aborted &&
          !this.coverageSelfCheckDone &&
          this.hasSpawnedInvestigatorThisRun &&
          !this.globalBudgetSoftWarned &&
          !this.globalBudgetHardHit &&
          !this.leadHardBudgetWrapUpDone
        ) {
          this.coverageSelfCheckDone = true;
          this.inspectedInCurrentLeadTurn.clear();
          nextPrompt = await this.buildCoverageSelfCheckPrompt();
          continue;
        }

        break;
      }

      // Ensure every cancelled/active child finishes its finally block (indexing artifacts + sandbox cleanup)
      // BEFORE generating REPORT.md and resolving start()!
      if (this.queue.hasUnsettledWork()) {
        await this.queue.cancelAll(this.aborted ? this.abortReason : "Audit finalized");
      }
      await this.queue.waitAllSettled();

      await this.indexChain.catch(() => {});
      if (leadWritten.length > 0) {
        await this.indexWrittenArtifacts("lead", this.leadRecord.family, leadWritten.splice(0));
      }

      await this.refreshBoardCache();
      const [facts, claims] = await Promise.all([
        this.deps.blackboard.listFacts(false),
        this.deps.blackboard.listClaims(true),
      ]);
      const finalTelemetry = this.emitTelemetry(true);

      const reportMarkdown = generateAuditReport({
        config: this.deps.config,
        telemetry: finalTelemetry,
        facts,
        claims,
        leadSummary: finalSummary,
      });
      const reportPath = await this.deps.blackboard.writeReport(reportMarkdown);

      const waveElapsedSec = this.getWaveElapsedSec();
      if (this.aborted) {
        this.leadRecord.finishedAt = new Date().toISOString();
        this.leadRecord.status = "cancelled";
        this.leadRecord.error = this.abortReason;
        this.setLeadState("aborted", this.abortReason);
        this.deps.eventBus.emit({
          type: "run_aborted",
          reason: this.abortReason,
          totalCostUsd: finalTelemetry.totalCostUsd,
          leadCostUsd: this.leadRecord.costUsd,
          leadInputTokens: this.leadRecord.inputTokens,
          leadOutputTokens: this.leadRecord.outputTokens,
          leadCacheReadTokens: this.leadRecord.cacheReadTokens,
          leadCacheWriteTokens: this.leadRecord.cacheWriteTokens,
          leadPricingKnown: this.leadRecord.pricingKnown,
          waveElapsedSec,
        });
      } else {
        this.leadRecord.finishedAt = new Date().toISOString();
        this.leadRecord.status = "completed";
        this.leadRecord.error = undefined;
        this.setLeadState("completed");
        this.leadRecord.summary = finalSummary;
        this.deps.eventBus.emit({
          type: "run_completed",
          summary: finalSummary,
          reportPath,
          totalCostUsd: finalTelemetry.totalCostUsd,
          leadCostUsd: this.leadRecord.costUsd,
          leadInputTokens: this.leadRecord.inputTokens,
          leadOutputTokens: this.leadRecord.outputTokens,
          leadCacheReadTokens: this.leadRecord.cacheReadTokens,
          leadCacheWriteTokens: this.leadRecord.cacheWriteTokens,
          leadPricingKnown: this.leadRecord.pricingKnown,
          waveElapsedSec,
        });
      }

      const totalTokens =
        (finalTelemetry.totalInputTokens ?? 0) +
        (finalTelemetry.totalOutputTokens ?? 0) +
        (finalTelemetry.totalCacheReadTokens ?? 0) +
        (finalTelemetry.totalCacheWriteTokens ?? 0);
      await this.persistTouchedFilesIfChanged(true);
      await this.deps.blackboard.saveRunMeta({
        status: this.leadWorkState,
        error: this.aborted ? this.abortReason : undefined,
        totalCostUsd: finalTelemetry.totalCostUsd,
        totalTokens,
        totalInputTokens: finalTelemetry.totalInputTokens ?? 0,
        totalOutputTokens: finalTelemetry.totalOutputTokens ?? 0,
        totalCacheReadTokens: finalTelemetry.totalCacheReadTokens ?? 0,
        totalCacheWriteTokens: finalTelemetry.totalCacheWriteTokens ?? 0,
        elapsedSec: finalTelemetry.elapsedSec,
        hasUnpricedUsage: finalTelemetry.hasUnpricedUsage,
        factsCount: facts.length,
        claimsCount: claims.length,
        confirmedCount: finalTelemetry.verified.confirmed,
        refutedCount: finalTelemetry.verified.refuted,
        envBlockedCount: finalTelemetry.verified.envBlocked,
        activeAgents: 0,
        queuedAgents: 0,
      });

      return { summary: finalSummary, reportPath };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failWaveElapsedSec = this.getWaveElapsedSec();
      this.aborted = true;
      this.clearActiveWakeTimer();
      this.setLeadState("failed", msg);
      this.leadRecord.error = msg;
      this.deps.eventBus.emit({
        type: "run_failed",
        error: msg,
        totalCostUsd: this.deps.telemetry.getTotalCostUsd(),
        leadCostUsd: this.leadRecord.costUsd,
        leadInputTokens: this.leadRecord.inputTokens,
        leadOutputTokens: this.leadRecord.outputTokens,
        leadCacheReadTokens: this.leadRecord.cacheReadTokens,
        leadCacheWriteTokens: this.leadRecord.cacheWriteTokens,
        leadPricingKnown: this.leadRecord.pricingKnown,
        waveElapsedSec: failWaveElapsedSec,
      });

      // Stop all queued/running children cleanly BEFORE `finally` tears down `sandboxRuntime`,
      // preventing orphaned verifiers from burning tokens/Docker resources after Lead has failed.
      if (this.activeCoverageReviewSession) {
        await this.activeCoverageReviewSession.abort().catch(() => {});
      }
      if (this.queue.hasUnsettledWork()) {
        await this.queue.cancelAll(`Lead failed: ${msg}`).catch(() => {});
        let settleTimer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            this.queue.waitAllSettled().catch(() => {}),
            new Promise<void>((resolve) => {
              settleTimer = setTimeout(resolve, this.failStopTimeoutMs);
              settleTimer.unref();
            }),
          ]);
        } finally {
          if (settleTimer) clearTimeout(settleTimer);
        }
      }
      await this.indexChain.catch(() => {});
      await this.refreshBoardCache().catch(() => {});

      const failSnap = this.emitTelemetry(true);
      const failTotalTokens =
        (failSnap.totalInputTokens ?? 0) +
        (failSnap.totalOutputTokens ?? 0) +
        (failSnap.totalCacheReadTokens ?? 0) +
        (failSnap.totalCacheWriteTokens ?? 0);
      await this.persistTouchedFilesIfChanged(true);
      await this.deps.blackboard.saveRunMeta({
        status: "failed",
        error: msg,
        totalCostUsd: failSnap.totalCostUsd,
        totalTokens: failTotalTokens,
        totalInputTokens: failSnap.totalInputTokens ?? 0,
        totalOutputTokens: failSnap.totalOutputTokens ?? 0,
        totalCacheReadTokens: failSnap.totalCacheReadTokens ?? 0,
        totalCacheWriteTokens: failSnap.totalCacheWriteTokens ?? 0,
        elapsedSec: failSnap.elapsedSec,
        hasUnpricedUsage: failSnap.hasUnpricedUsage,
        factsCount: this.cachedFactsCount,
        claimsCount: this.cachedClaims.length,
        confirmedCount: failSnap.verified.confirmed,
        refutedCount: failSnap.verified.refuted,
        envBlockedCount: failSnap.verified.envBlocked,
        activeAgents: 0,
        queuedAgents: 0,
      });
      throw err;
    } finally {
      this.clearActiveWakeTimer();
      if (this.telemetryTimer) {
        clearInterval(this.telemetryTimer);
        this.telemetryTimer = null;
      }
      if (this.watchdogTimer) {
        clearInterval(this.watchdogTimer);
        this.watchdogTimer = null;
      }
      unsubLead();
      await this.leadSession?.dispose().catch(() => {});
      this.leadSession = null;
      await this.deps.sandboxRuntime?.cleanup().catch(() => {});
    }
  }

  private async runFreshEyesCoverageReview(input: {
    activeFacts: FactRecord[];
    investigators: Array<{ record: AgentTaskRecord; claimCount: number }>;
    claims: ClaimRecord[];
    lowCovDirs: Array<{ dir: string; touched: number; total: number }>;
    untouchedDirs: string[];
    telemetryLine: string;
  }): Promise<{ model: string; family: string; opinion: string } | null> {
    if (this.aborted) return null;
    if (input.lowCovDirs.length === 0 && input.claims.length === 0) return null;
    const completedInvestigators = input.investigators.filter((i) => i.record.status === "completed").length;
    if (completedInvestigators === 0 && input.claims.length === 0) return null;

    const advModel = this.deps.config.roles.adversary.model;
    const advFamily = inferModelFamily(advModel);

    // Load ALL active facts in full (lossless observation — no title-only blindness or arbitrary truncation)
    const factBodies: string[] = [];
    for (const f of input.activeFacts) {
      try {
        const read = await this.deps.blackboard.readSafeFile(f.relPath);
        if (read.content.trim()) {
          factBodies.push(`#### ${f.id} (${f.relPath}) — ${f.title}\n${read.content.trim()}`);
        } else {
          factBodies.push(`#### ${f.id} (${f.relPath}) — ${f.title}\n(empty)`);
        }
      } catch {
        factBodies.push(`#### ${f.id} (${f.relPath}) — ${f.title}`);
      }
    }

    const systemPrompt = [
      "You are a **Flint Fresh-Eyes Coverage Reviewer** performing a single, zero-tool, advisory blindspot check before an audit concludes.",
      "You have ZERO shared history with the Lead and NO access to investigator notes.",
      "Review ONLY the objective snapshot below (full active facts including the attack surface map, completed investigators, claims, and honest directory coverage) and identify material security gaps if any exist:",
      "1. High-value attack surfaces, **project-level security invariants**, or **sensitive sink families** from the Attack Surface Map / unread directories that were not meaningfully checked (including core persistence/storage/business-logic sinks that fell between generic bug-class silos; ignore pure docs/tests/assets noise).",
      "2. **Dismissed, glossed-over, or single-aspect-checked sinks inside `facts/`**: inspect the actual fact bodies for independent write/mutation/auth/path call sites that were documented and then statically dismissed (e.g. guessing a race window is too narrow without dynamic testing, collapsing distinct unpatched call sites behind one 'representative' claim, or assuming a helper/repository is safe from its name/prose without verifying its concrete scope binding or active deployment config).",
      "3. Sibling modules or alternate call sites (including middleware and background loops) sharing the same pattern or mutating the same security-sensitive table/resource as an already-discovered vulnerability.",
      "4. Already-discovered low/medium primitives or facts that could be chained across modules into higher-impact vulnerabilities.",
      "5. High-risk surfaces or invariants that yielded 0 claims and merit 1 `challengeMode: true` blindspot challenger.",
      "Be concise, concrete, and honest. If coverage and invariant checks are already thorough and remaining unread directories are non-security noise, reply starting with `NO_MATERIAL_GAPS` and a 1-sentence reason.",
    ].join("\n");

    const promptLines = [
      "## Objective Audit Snapshot (Zero-History Review)",
      `### Active Facts — Full Content (${input.activeFacts.length})`,
      ...(factBodies.length > 0 ? factBodies : ["- (none)"]),
      "",
      `### Completed Investigators (${input.investigators.length})`,
      ...(input.investigators.length > 0
        ? input.investigators.map(
            ({ record: r, claimCount }) =>
              `- ${r.agentId}${r.challengeMode ? " [challenger]" : ""} (${r.status}): ${r.title} — ${claimCount} claim(s)`,
          )
        : ["- (none)"]),
      "",
      `### Claims (${input.claims.length})`,
      ...(input.claims.length > 0
        ? input.claims.map(
            (c) =>
              `- ${c.id} [${c.severity}|${c.status}${c.duplicateOf ? `->${c.duplicateOf}` : ""}]: ${c.title}`,
          )
        : ["- (none)"]),
      "",
      "### Full Directory Read Coverage (bash reads not included; judge semantically)",
      ...(input.lowCovDirs.length > 0
        ? input.lowCovDirs.map((d) => `- \`${d.dir}\`: ${d.touched}/${d.total} files read`)
        : input.untouchedDirs.length > 0
          ? input.untouchedDirs.map((d) => `- \`${d}\`: untouched`)
          : ["- All scanned directories touched."]),
      "",
      input.telemetryLine,
    ];

    let reviewSession: AgentSession | null = null;
    let unsub: (() => void) | null = null;
    try {
      reviewSession = await this.deps.sessionFactory({
        agentId: "coverage-review",
        role: "adversary",
        repoPath: this.deps.config.repoPath,
        auditDir: this.deps.config.auditDir,
        model: advModel,
        systemPrompt,
        skills: [],
        customTools: [],
        sandboxMode: "static",
        hideNotesDir: true,
        allowFactWrite: false,
        allowClaimWrite: false,
        allowVerifiedWrite: false,
        disableNativeTools: true,
      });
      this.activeCoverageReviewSession = reviewSession;
      unsub = reviewSession.subscribe((ev) => {
        if (ev.type === "usage") {
          this.deps.telemetry.recordUsage("coverage-review", ev.usage);
          this.emitTelemetry();
        }
      });
      const opinion = (await reviewSession.prompt(promptLines.join("\n"))).trim();
      if (!opinion || this.aborted) return null;
      const hasGaps = !/^[#*`\s>-]*NO_MATERIAL_GAPS\b/i.test(opinion);
      this.deps.eventBus.emit({
        type: "coverage_review",
        model: advModel.model,
        family: advFamily,
        hasGaps,
        opinion,
      });
      return { model: advModel.model, family: advFamily, opinion };
    } catch {
      // Advisory only: never fail or block audit finalization if fresh-eyes review errors.
      return null;
    } finally {
      this.activeCoverageReviewSession = null;
      unsub?.();
      await reviewSession?.dispose().catch(() => {});
    }
  }

  private async buildCoverageSelfCheckPrompt(): Promise<string> {
    await this.refreshBoardCache();
    const [facts, claims] = await Promise.all([
      this.deps.blackboard.listFacts(false).catch(() => []),
      this.deps.blackboard.listClaims(false).catch(() => []),
    ]);
    const activeFacts = facts.filter((f) => f.status !== "superseded");
    const snap = this.getTelemetry();
    const lowCovDirs = this.deps.telemetry.getLowCoverageDirs?.(0) ?? [];

    const claimCountByAuthor = new Map<string, number>();
    for (const c of claims) {
      claimCountByAuthor.set(c.authorId, (claimCountByAuthor.get(c.authorId) ?? 0) + 1);
    }

    const investigators = [...this.activeChildren.values()]
      .map((c) => c.record)
      .filter((r) => r.role === "investigator");
    const challengerCount = investigators.filter((r) => r.challengeMode).length;

    const freshEyes = await this.runFreshEyesCoverageReview({
      activeFacts,
      investigators: investigators.map((record) => ({
        record,
        claimCount: claimCountByAuthor.get(record.agentId) ?? 0,
      })),
      claims,
      lowCovDirs,
      untouchedDirs: snap.untouchedDirs,
      telemetryLine: snap.formatted,
    });

    const lines: string[] = [
      "## [Final Coverage & Blindspot Self-Check (One-Time)]",
      "All active child tasks have settled and you are about to finalize the audit. Take ONE brief reflective check before concluding (this check runs at most once; your judgment is final):",
      "",
      `### Active Facts (${activeFacts.length})`,
      ...(activeFacts.length > 0
        ? activeFacts.map((f) => `- ${f.id} (${f.relPath}): ${f.title}`)
        : ["- (none recorded)"]),
      "",
      `### Completed Investigators (${investigators.length}, challengers=${challengerCount})`,
      ...(investigators.length > 0
        ? investigators.map((r) => {
            const count = claimCountByAuthor.get(r.agentId) ?? 0;
            return `- ${r.agentId}${r.challengeMode ? " [challenger]" : ""} (${r.status}): ${r.title} — ${count} claim(s)`;
          })
        : ["- (none)"]),
      "",
      `### Current Claims (${claims.length})`,
      ...(claims.length > 0
        ? claims.map(
            (c) =>
              `- ${c.id} [${c.severity}|${c.status}${c.duplicateOf ? `->${c.duplicateOf}` : ""}]: ${c.title}`,
          )
        : ["- (none)"]),
      "",
      "### Honest Read-Tool Directory Coverage Snapshot (full folded tree; note: `bash` reads are not included — judge semantically)",
      ...(lowCovDirs.length > 0
        ? lowCovDirs.map((d) => `- \`${d.dir}\`: ${d.touched}/${d.total} files read`)
        : snap.untouchedDirs.length > 0
          ? snap.untouchedDirs.map((d) => `- \`${d}\`: untouched`)
          : ["- All scanned directories have been read."]),
      "",
      ...(freshEyes
        ? [
            `### Independent Fresh-Eyes Blindspot Review (Advisory Only — model=${freshEyes.model}, zero shared history, notes/ hidden)`,
            freshEyes.opinion,
            "",
          ]
        : []),
      snap.formatted,
      "",
      "### Decision",
      "1. Weigh the snapshot and independent fresh-eyes review (if present) against your Attack Surface Map (in `facts/` / `notes/lead.md`): are there high-value subsystems still unexamined, **sibling modules** sharing a vulnerable pattern, or verified primitives ready for cross-module chaining?",
      "2. Did any high-risk surface yield 0 claims that merits 1 `challengeMode: true` blindspot challenger?",
      "3. Are any non-duplicate strong claims still `pending` review?",
      "- If additional targeted coverage is worthwhile, dispatch your follow-up wave now and end your turn naturally.",
      "- You hold final authority: if remaining unread directories are non-security docs/tests/assets and all material attack surfaces are satisfactorily covered, simply output your concise final audit summary now to conclude immediately.",
    ];
    return lines.join("\n");
  }

  private drainWakeInbox(): string {
    const items = this.wakeInbox.splice(0);
    const snap = this.getTelemetry();
    const activeSummary = this.formatActiveChildrenHealthSummary();
    const runtimesSummary = this.deps.sandboxRuntime?.formatRuntimeProfilesIndex?.().trim() ?? "";
    const claimsBoard =
      this.cachedClaims.length > 0
        ? `Current Claims Index:\n${this.formatCachedClaimsIndex()}`
        : "";
    return [
      `## Reactive Wakeup (${items.length} event${items.length > 1 ? "s" : ""})`,
      ...items.map((it) => it.text),
      ...(activeSummary ? [activeSummary] : []),
      ...(runtimesSummary ? [`## Runtime Profiles\n${runtimesSummary}`] : []),
      ...(claimsBoard ? [claimsBoard] : []),
      ``,
      snap.formatted,
      ``,
      `Decide next actions (dispatch new agents, steer/interrupt/cancel active ones if needed, or conclude if audit goals are met).`,
    ].join("\n\n");
  }
}
