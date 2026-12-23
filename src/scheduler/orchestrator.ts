import type {
  AgentTaskRecord,
  AuditConfig,
  ClaimRecord,
  DeliveryBehavior,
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
import { inferModelFamily, isSameFamilyAdversary, stripSecretsFromRoles } from "../config.js";
import { ensureModelsCatalogFreshInBackground } from "../pricing.js";
import {
  BlackboardStore,
  parseAdversaryReport,
  parseVerificationReport,
} from "../blackboard/store.js";
import { persistedEvents } from "../blackboard/events.js";
import { generateAuditReport } from "../report.js";
import { TaskQueue, withExponentialBackoff } from "./queue.js";
import {
  createInvestigatorProbeHandler,
  createLeadToolHandlers,
  createVerifierPrepareHandler,
  type SpawnAgentParams,
} from "../tools/handlers.js";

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
  }) => string;
  getSkillsForRole: (role: RoleName) => SkillInfo[];
  isResume?: boolean;
  resumeBrief?: string;
}

interface WakeSignalItem {
  priority: "human" | "budget" | "child";
  text: string;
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
  writtenRelPaths: Array<{ kind: "fact" | "claim" | "note" | "verified"; relPath: string }>;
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
      const m = candidate.match(/^(?:inv|adv|ver|probe)-(\d+)$/);
      if (m) maxId = Math.max(maxId, Number(m[1]));
    }
  } catch {
    // fresh audit dir without events.jsonl yet
  }
  return maxId;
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
  private leadRecord: AgentTaskRecord;
  private readonly activeChildren = new Map<string, ActiveChildState>();
  private childCounter: number;

  private readonly wakeInbox: WakeSignalItem[] = [];
  private wakeResolver: (() => void) | null = null;
  private leadPendingSteers: string[] = [];
  private leadPendingInterruptPrompt: string | null = null;
  private globalBudgetSoftWarned = false;
  private globalBudgetHardHit = false;
  private leadHardBudgetWrapUpDone = false;
  private aborted = false;
  private abortReason = "";
  private cachedClaims: ClaimRecord[] = [];
  private cachedFactsCount = 0;
  private telemetryTimer: NodeJS.Timeout | null = null;

  constructor(deps: AuditOrchestratorDeps) {
    this.deps = deps;
    this.runId = deps.config.runId;
    this.sameFamilyWarning = isSameFamilyAdversary(deps.config.roles);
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
        this.emitTelemetry();
      },
      onStarted: (record) => {
        this.deps.eventBus.emit({
          type: "agent_started",
          agentId: record.agentId,
          role: record.role,
          model: record.model,
          family: record.family,
        });
        this.emitTelemetry();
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
        this.pushWake({
          priority: "child",
          text: `[Child Completed] ${record.agentId} (${record.role}, model=${record.model}, cost=${record.pricingKnown === false ? "unpriced" : `$${record.costUsd.toFixed(3)}`})${record.claimId ? ` [claim=${record.claimId}]` : ""}:\n${summary}`,
        });
        this.emitTelemetry();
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
        this.pushWake({
          priority: "child",
          text: `[Child Failed] ${record.agentId} (${record.role})${record.claimId ? ` [claim=${record.claimId}]` : ""}: ${error}`,
        });
        this.emitTelemetry();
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
        this.pushWake({
          priority: "child",
          text: `[Child Cancelled] ${record.agentId} (${record.role}): ${reason}`,
        });
        this.emitTelemetry();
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

  private pushWake(item: WakeSignalItem): void {
    if (item.priority === "human") {
      this.wakeInbox.unshift(item);
    } else {
      this.wakeInbox.push(item);
    }
    if (this.wakeResolver) {
      const fn = this.wakeResolver;
      this.wakeResolver = null;
      fn();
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

  private emitTelemetry(): TelemetrySnapshot {
    const snap = this.getTelemetry();
    this.deps.eventBus.emit({ type: "telemetry_updated", telemetry: snap });
    this.checkGlobalBudget(snap);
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

  private async indexWrittenArtifacts(
    agentId: string,
    authorModelFamily: string,
    writes: Array<{ kind: "fact" | "claim" | "note" | "verified"; relPath: string }>,
  ): Promise<void> {
    if (writes.length === 0) return;
    if (!(this.deps.blackboard instanceof BlackboardStore)) {
      await this.refreshBoardCache();
      return;
    }
    for (const w of writes) {
      try {
        if (w.kind === "fact") {
          await this.deps.blackboard.indexExternalFactWrite(w.relPath, agentId);
        } else if (w.kind === "claim") {
          await this.deps.blackboard.indexExternalClaimWrite(w.relPath, agentId, authorModelFamily);
        } else if (w.kind === "note") {
          this.deps.eventBus.emit({ type: "note_written", agentId, relPath: w.relPath });
        }
      } catch {
        // Ignore already-indexed or invalid draft paths
      }
    }
    await this.refreshBoardCache();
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
    const roleCfg = this.deps.config.roles[params.role];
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

    // P0-2 FIX: Refuse verifier spawns when dynamic verification or sandboxRuntime is disabled!
    if (params.role === "verifier" && (!this.deps.config.enableDynamicVerification || !this.deps.sandboxRuntime)) {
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

    // P2-1 & P0-6 FIX: Look up target claim at spawn time to lock version and exact relPath
    let capturedClaimVersion: number | undefined;
    let targetClaimRelPath: string | undefined;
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
      capturedClaimVersion = claim?.version;
      targetClaimRelPath = claim?.relPath;
    }

    this.childCounter += 1;
    const prefix = params.role === "investigator" ? "inv" : params.role === "adversary" ? "adv" : "ver";
    const agentId = `${prefix}-${this.childCounter}`;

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
      title: params.title?.trim() || `${params.role} ${params.claimId ?? `#${this.childCounter}`}`,
      brief: params.brief,
      status: "queued",
      provider: roleCfg.model.provider,
      model: roleCfg.model.model,
      family,
      claimId: params.claimId,
      factPaths: params.factPaths,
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

    const childState: ActiveChildState = {
      record,
      capturedClaimVersion,
      targetClaimRelPath,
      pendingSteers: [],
      pendingInterruptPrompt: null,
      softBudgetWarned: false,
      hardBudgetAborted: false,
      writtenRelPaths: [],
    };
    this.activeChildren.set(agentId, childState);

    const donePromise = this.queue.enqueue({
      record,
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
    const roleCfg = this.deps.config.roles[record.role];

    const customTools = [];
    if (record.role === "investigator") {
      customTools.push(
        createInvestigatorProbeHandler(async ({ question, scopePaths }) =>
          this.executeReadOnlyProbe(child, question, scopePaths, signal),
        ),
      );
    } else if (record.role === "verifier" && this.deps.sandboxRuntime) {
      customTools.push(createVerifierPrepareHandler(this.deps.sandboxRuntime, record.claimId));
    }

    const hideNotesDir =
      record.role === "adversary" ||
      record.role === "verifier" ||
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
      }),
      skills: this.deps.getSkillsForRole(record.role),
      customTools,
      onFileTouched: (absPath) => this.deps.telemetry.recordFileTouched(absPath),
      sandboxMode: record.role === "verifier" ? "docker" : "static",
      dockerContainerId: record.claimId ?? record.agentId,
      targetClaimId: record.claimId,
      targetClaimRelPath: child.targetClaimRelPath,
      hideNotesDir,
      allowedNoteAgentId: record.role === "investigator" && !this.deps.config.freshRound ? record.agentId : undefined,
      allowFactWrite: record.role === "investigator",
      allowClaimWrite: record.role === "investigator",
      allowVerifiedWrite: record.role === "adversary" || record.role === "verifier",
      onBlackboardWrite: (kind, relPath) => {
        child.writtenRelPaths.push({ kind, relPath });
        this.recordAction(record, kind === "verified" ? "status" : kind, `wrote ${relPath}`);
      },
    });

    child.session = session;

    const unsub = session.subscribe((ev: SessionStreamEvent) => {
      // P1-11 FIX: Clear pending steers ONLY when Pi actually consumes that user message!
      if (ev.type === "user_message_started" && child.pendingSteers.length > 0) {
        child.pendingSteers = child.pendingSteers.filter((s) => !ev.text.includes(s));
      }
      this.handleSessionEvent(record, ev);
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

      // Index written artifacts before finalizing verdicts
      if (child.writtenRelPaths.length > 0) {
        const batch = child.writtenRelPaths.splice(0);
        await this.indexWrittenArtifacts(record.agentId, record.family, batch);
      }

      if (record.role === "adversary" && record.claimId) {
        return await this.finalizeAdversaryOutput(child, finalText);
      }
      if (record.role === "verifier" && record.claimId) {
        return await this.finalizeVerifierOutput(record, finalText);
      }

      return finalText.trim() || `Completed ${record.role} task.`;
    } finally {
      // P1-3 FIX: ALWAYS index facts/claims already written to disk even if the child was cancelled/aborted!
      if (child.writtenRelPaths.length > 0) {
        const remaining = child.writtenRelPaths.splice(0);
        await this.indexWrittenArtifacts(record.agentId, record.family, remaining).catch(() => {});
      }
      unsub();
      await session.dispose().catch(() => {});
      child.session = undefined;
    }
  }

  private async buildChildInitialPrompt(record: AgentTaskRecord): Promise<string> {
    const sections: string[] = [`## Mission Brief\n${record.brief}`];

    if (record.factPaths && record.factPaths.length > 0) {
      sections.push(`## Recommended Facts to Read First\n${record.factPaths.map((p) => `- ${p}`).join("\n")}`);
    }

    if (record.claimId && (record.role === "adversary" || record.role === "verifier")) {
      const claim = await this.deps.blackboard.getClaim(record.claimId, true);
      if (claim) {
        sections.push(
          `## Target Claim (${claim.id} v${claim.version} — ${claim.severity.toUpperCase()})\n` +
            `File: \`${claim.relPath}\`\n\n${claim.content ?? claim.title}`,
        );
      }
    }

    return sections.join("\n\n");
  }

  private async finalizeAdversaryOutput(child: ActiveChildState, rawText: string): Promise<string> {
    const { record } = child;
    const claimId = record.claimId!;
    const claim = await this.deps.blackboard.getClaim(claimId, false);
    if (!claim) return rawText;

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
        summary: rawText.replace(/\s+/g, " ").trim() || "Adversary output lacked explicit verdict header.",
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

    return `Adversary Verdict for ${claimId} (v${targetVersion}): ${result.verdict} (${heterogeneous ? "heterogeneous" : "WARN: same-family"}) — ${result.summary}`;
  }

  private async finalizeVerifierOutput(record: AgentTaskRecord, rawText: string): Promise<string> {
    const claimId = record.claimId!;
    const claim = await this.deps.blackboard.getClaim(claimId, false);
    if (!claim) return rawText;

    let parsed;
    try {
      parsed = parseVerificationReport(rawText);
    } catch {
      parsed = {
        verdict: "ENV_BLOCKED" as const,
        tier: "L1" as const,
        summary: rawText.replace(/\s+/g, " ").trim() || "Verifier output lacked explicit verdict header.",
        pocPath: undefined,
        pocCommand: undefined,
        missingDependencies: ["unstructured verifier response"],
        selfCheckCommands: undefined,
      };
    }

    let finalVerdict = parsed.verdict;
    let finalSummary = parsed.summary;
    let replayExitCode: number | undefined;
    let replayPassed: boolean | undefined;
    let replayLogPath: string | undefined;

    // P0-2 FIX: Mandatory Deterministic Replay Gate — NEVER allow CONFIRMED without sandboxRuntime + replayPassed === true!
    if (finalVerdict === "CONFIRMED") {
      if (!this.deps.sandboxRuntime) {
        finalVerdict = "ENV_BLOCKED";
        replayPassed = false;
        finalSummary = `Downgraded from CONFIRMED to ENV_BLOCKED: dynamic sandbox runtime is unavailable for independent replay. Original summary: ${parsed.summary}`;
      } else if (!parsed.pocPath || !parsed.pocCommand) {
        finalVerdict = "ENV_BLOCKED";
        replayPassed = false;
        finalSummary = `Downgraded from CONFIRMED to ENV_BLOCKED: missing reproducible POC_PATH or POC_COMMAND. Original summary: ${parsed.summary}`;
      } else {
        const replay = await this.deps.sandboxRuntime.runDeterministicReplay({
          claimId,
          pocRelPath: parsed.pocPath,
          command: parsed.pocCommand,
        });
        replayExitCode = replay.exitCode;
        replayPassed = replay.passed;
        replayLogPath = replay.logPath;

        this.deps.eventBus.emit({
          type: "replay_check",
          claimId,
          passed: replay.passed,
          exitCode: replay.exitCode,
          logPath: replay.logPath,
        });

        if (!replay.passed) {
          finalVerdict = "ENV_BLOCKED";
          finalSummary = `Deterministic Replay FAILED (exit=${replay.exitCode}) — cannot promote to CONFIRMED. Inspect ${replay.logPath}. Original summary: ${parsed.summary}`;
        }
      }
    }

    const result = await this.deps.blackboard.recordVerificationResult({
      claimId,
      verdict: finalVerdict,
      agentId: record.agentId,
      model: record.model,
      tier: parsed.tier,
      pocPath: parsed.pocPath,
      pocCommand: parsed.pocCommand,
      replayExitCode,
      replayPassed,
      replayLogPath,
      summary: finalSummary,
      missingDependencies: parsed.missingDependencies,
      selfCheckCommands: parsed.selfCheckCommands,
      reportMarkdown: rawText,
    });
    await this.refreshBoardCache();

    return `Verifier Result for ${claimId}: ${result.verdict} [${result.tier}]${replayPassed !== undefined ? ` (replay=${replayPassed ? "PASS" : "FAIL"})` : ""} — ${result.summary}`;
  }

  private async executeReadOnlyProbe(
    parentChild: ActiveChildState,
    question: string,
    scopePaths: string[] | undefined,
    signal: AbortSignal,
  ): Promise<string> {
    if (signal.aborted) throw new Error("aborted");

    this.childCounter += 1;
    const probeId = `probe-${this.childCounter}`;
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

  private handleSessionEvent(record: AgentTaskRecord, ev: SessionStreamEvent): void {
    switch (ev.type) {
      case "text_delta":
        this.deps.eventBus.emit({ type: "agent_text_delta", agentId: record.agentId, delta: ev.delta });
        break;
      case "thinking_delta":
        this.deps.eventBus.emit({ type: "agent_thinking_delta", agentId: record.agentId, delta: ev.delta });
        break;
      case "tool_start":
        this.recordAction(record, "tool_start", `${ev.toolName}(${ev.argsPreview})`);
        this.deps.eventBus.emit({
          type: "agent_tool_start",
          agentId: record.agentId,
          toolName: ev.toolName,
          argsPreview: ev.argsPreview,
        });
        break;
      case "tool_end":
        this.recordAction(record, "tool_end", `${ev.toolName} -> ${ev.isError ? "ERR" : "OK"}`);
        this.deps.eventBus.emit({
          type: "agent_tool_end",
          agentId: record.agentId,
          toolName: ev.toolName,
          isError: ev.isError,
          resultPreview: ev.resultPreview,
        });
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
        this.emitTelemetry();
        break;
    }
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
      // P0-9 FIX: Store interrupt prompt for clean next-turn execution, then abort active turn cleanly
      child.pendingInterruptPrompt = params.message;
      await child.session.deliverPrompt(params.message, "interrupt");
      this.recordAction(child.record, "steer", `[interrupt] ${params.message}`);
      this.deps.eventBus.emit({
        type: "prompt_delivered",
        targetAgentId: params.agentId,
        behavior,
        source: "lead",
        message: params.message,
      });
      return { ok: true, agentId: params.agentId, behavior, delivered: "interrupted" };
    }

    if (behavior === "steer") {
      child.pendingSteers.push(params.message);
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
    return { ok: true, agentId: params.agentId, behavior, delivered: res };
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
      this.leadPendingInterruptPrompt = formattedHumanMsg;
      await this.leadSession.deliverPrompt(formattedHumanMsg, "interrupt");
      return { targetAgentId: "lead", behavior, delivered: "interrupted" };
    }

    if (behavior === "steer") {
      this.leadPendingSteers.push(formattedHumanMsg);
    }
    const mode = await this.leadSession.deliverPrompt(formattedHumanMsg, behavior);
    return {
      targetAgentId: "lead",
      behavior,
      delivered: mode === "queued" ? "queued" : "immediate_steer",
    };
  }

  async cancelAgent(agentId: string, reason: string): Promise<boolean> {
    if (agentId === "lead") {
      await this.abort(reason);
      return true;
    }
    return this.queue.cancel(agentId, reason);
  }

  async abort(reason: string): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    this.abortReason = reason;
    await this.queue.cancelAll(reason);
    if (this.leadSession) {
      await this.leadSession.abort().catch(() => {});
    }
    this.pushWake({ priority: "human", text: `[ABORT] ${reason}` });
  }

  async start(initialPrompt?: string): Promise<{ summary: string; reportPath: string }> {
    await this.deps.blackboard.init();
    await this.refreshBoardCache();

    // P1-7 FIX: Strip plaintext apiKeys before saving run-meta.json!
    await this.deps.blackboard.saveRunMeta({
      runId: this.runId,
      repoPath: this.deps.config.repoPath,
      auditDir: this.deps.config.auditDir,
      status: "working",
      startedAt: new Date().toISOString(),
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
        roles: stripSecretsFromRoles(this.deps.config.roles),
      },
    });

    if (this.deps.isResume) {
      this.deps.eventBus.emit({
        type: "run_resumed",
        auditDir: this.deps.config.auditDir,
        existingFacts: this.cachedFactsCount,
        existingClaims: this.cachedClaims.length,
      });
    } else {
      this.deps.eventBus.emit({
        type: "run_started",
        repoPath: this.deps.config.repoPath,
        auditDir: this.deps.config.auditDir,
        freshRound: this.deps.config.freshRound,
        sameFamilyWarning: this.sameFamilyWarning,
      });
    }

    const leadTools = createLeadToolHandlers({
      spawnAgent: (p) => this.spawnChild(p),
      sendAgentPrompt: (p) => this.deliverChildPrompt(p),
      inspectAgent: async ({ agentId, includeRecentEvents }) => {
        const rec = this.getAgent(agentId);
        if (!rec) return { found: false, agentId };
        return {
          found: true,
          agentId: rec.agentId,
          role: rec.role,
          status: rec.status,
          model: rec.model,
          family: rec.family,
          costUsd: Number(rec.costUsd.toFixed(4)),
          turns: rec.turns,
          contextUsageRatio: rec.contextUsageRatio,
          summary: rec.summary,
          error: rec.error,
          recentActions: includeRecentEvents ? rec.recentActions : undefined,
        };
      },
      cancelAgent: async ({ agentId, reason }) => ({
        ok: await this.cancelAgent(agentId, reason),
        agentId,
        reason,
      }),
      getClaimsIndex: () => this.deps.blackboard.getClaimsTitleIndex(),
    });

    const leadWritten: Array<{ kind: "fact" | "claim" | "note" | "verified"; relPath: string }> = [];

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
      onBlackboardWrite: (kind, relPath) => {
        leadWritten.push({ kind, relPath });
        this.recordAction(this.leadRecord, kind === "verified" ? "status" : kind, `wrote ${relPath}`);
      },
    });

    const unsubLead = this.leadSession.subscribe((ev) => {
      // P1-11 FIX: Clear Lead pending steers ONLY when Pi actually starts that user message!
      if (ev.type === "user_message_started" && this.leadPendingSteers.length > 0) {
        this.leadPendingSteers = this.leadPendingSteers.filter((s) => !ev.text.includes(s));
      }
      this.handleSessionEvent(this.leadRecord, ev);
    });

    ensureModelsCatalogFreshInBackground();
    this.leadRecord.startedAt = new Date().toISOString();
    this.telemetryTimer = setInterval(() => {
      this.emitTelemetry();
    }, 5000);
    this.telemetryTimer.unref();

    let finalSummary = "";

    try {
      let nextPrompt =
        initialPrompt ||
        (this.deps.isResume && this.deps.resumeBrief
          ? `Resume this security audit cleanly from disk state.\n\n${this.deps.resumeBrief}`
          : `Begin white-box security audit of repository \`${this.deps.config.repoPath}\`. Map top-level architecture quickly, dispatch concurrent investigators, and follow reactive wakeup discipline.`);

      while (!this.aborted) {
        this.setLeadState("working");
        const isFinalBudgetTurn = this.globalBudgetHardHit;

        try {
          finalSummary = await withExponentialBackoff(() => this.leadSession!.prompt(nextPrompt));
        } catch (err) {
          // P0-9 FIX: If aborted specifically by human `interrupt`, cleanly run the interrupt message next!
          if (this.leadPendingInterruptPrompt && !this.aborted) {
            nextPrompt = this.leadPendingInterruptPrompt;
            this.leadPendingInterruptPrompt = null;
            this.leadPendingSteers.length = 0;
            continue;
          }
          if (this.aborted) break;
          throw err;
        }

        if (leadWritten.length > 0) {
          const batch = leadWritten.splice(0);
          await this.indexWrittenArtifacts("lead", this.leadRecord.family, batch);
        }

        // P0-9 FIX: Check if an interrupt arrived just as the turn completed
        if (this.leadPendingInterruptPrompt && !this.aborted) {
          nextPrompt = this.leadPendingInterruptPrompt;
          this.leadPendingInterruptPrompt = null;
          this.leadPendingSteers.length = 0;
          continue;
        }

        // P1-2 FIX: After 1 wrap-up turn under hard budget limit, stop immediately!
        if (isFinalBudgetTurn) {
          this.leadHardBudgetWrapUpDone = true;
          break;
        }

        // P1-11 FIX: Re-deliver any unread steers via wake inbox so guidance is NEVER dropped!
        if (this.leadPendingSteers.length > 0) {
          const pending = this.leadPendingSteers.splice(0);
          this.pushWake({
            priority: "human",
            text: `[Re-delivered Human Steer (unread before turn end)]\n${pending.join("\n\n")}`,
          });
        }

        // Context compaction is delegated directly to Pi SDK's native auto-compaction engine
        // (threshold + overflow recovery + tool-call-safe cut points + file-op preservation).

        if (this.aborted) break;

        if (this.wakeInbox.length > 0) {
          nextPrompt = this.drainWakeInbox();
          continue;
        }

        if (this.queue.hasUnsettledWork() && !this.leadHardBudgetWrapUpDone) {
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

        break;
      }

      // Ensure every cancelled/active child finishes its finally block (indexing artifacts + sandbox cleanup)
      // BEFORE generating REPORT.md and resolving start()!
      if (this.queue.hasUnsettledWork()) {
        await this.queue.cancelAll(this.aborted ? this.abortReason : "Audit finalized");
      }
      await this.queue.waitAllSettled();

      if (leadWritten.length > 0) {
        await this.indexWrittenArtifacts("lead", this.leadRecord.family, leadWritten.splice(0));
      }

      await this.refreshBoardCache();
      const [facts, claims] = await Promise.all([
        this.deps.blackboard.listFacts(false),
        this.deps.blackboard.listClaims(true),
      ]);
      const finalTelemetry = this.emitTelemetry();

      const reportMarkdown = generateAuditReport({
        config: this.deps.config,
        telemetry: finalTelemetry,
        facts,
        claims,
        leadSummary: finalSummary,
      });
      const reportPath = await this.deps.blackboard.writeReport(reportMarkdown);

      if (this.aborted) {
        this.leadRecord.finishedAt = new Date().toISOString();
        this.leadRecord.status = "cancelled";
        this.setLeadState("aborted", this.abortReason);
        this.deps.eventBus.emit({ type: "run_aborted", reason: this.abortReason });
      } else {
        this.leadRecord.finishedAt = new Date().toISOString();
        this.leadRecord.status = "completed";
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
        });
      }

      const totalTokens =
        (finalTelemetry.totalInputTokens ?? 0) +
        (finalTelemetry.totalOutputTokens ?? 0) +
        (finalTelemetry.totalCacheReadTokens ?? 0) +
        (finalTelemetry.totalCacheWriteTokens ?? 0);
      await this.deps.blackboard.saveRunMeta({
        status: this.leadWorkState,
        totalCostUsd: finalTelemetry.totalCostUsd,
        totalTokens,
        totalInputTokens: finalTelemetry.totalInputTokens ?? 0,
        totalOutputTokens: finalTelemetry.totalOutputTokens ?? 0,
        totalCacheReadTokens: finalTelemetry.totalCacheReadTokens ?? 0,
        totalCacheWriteTokens: finalTelemetry.totalCacheWriteTokens ?? 0,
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
      this.setLeadState("failed", msg);
      this.leadRecord.error = msg;
      this.deps.eventBus.emit({ type: "run_failed", error: msg });
      const failSnap = this.getTelemetry();
      const failTotalTokens =
        (failSnap.totalInputTokens ?? 0) +
        (failSnap.totalOutputTokens ?? 0) +
        (failSnap.totalCacheReadTokens ?? 0) +
        (failSnap.totalCacheWriteTokens ?? 0);
      await this.deps.blackboard.saveRunMeta({
        status: "failed",
        totalCostUsd: failSnap.totalCostUsd,
        totalTokens: failTotalTokens,
        totalInputTokens: failSnap.totalInputTokens ?? 0,
        totalOutputTokens: failSnap.totalOutputTokens ?? 0,
        totalCacheReadTokens: failSnap.totalCacheReadTokens ?? 0,
        totalCacheWriteTokens: failSnap.totalCacheWriteTokens ?? 0,
        hasUnpricedUsage: failSnap.hasUnpricedUsage,
      });
      throw err;
    } finally {
      if (this.telemetryTimer) {
        clearInterval(this.telemetryTimer);
        this.telemetryTimer = null;
      }
      unsubLead();
      await this.leadSession?.dispose().catch(() => {});
      this.leadSession = null;
      await this.deps.sandboxRuntime?.cleanup().catch(() => {});
    }
  }

  private drainWakeInbox(): string {
    const items = this.wakeInbox.splice(0);
    const snap = this.getTelemetry();
    return [
      `## Reactive Wakeup (${items.length} event${items.length > 1 ? "s" : ""})`,
      ...items.map((it) => it.text),
      ``,
      snap.formatted,
      ``,
      `Decide next actions (dispatch new agents, steer/cancel active ones, or conclude if audit goals are met).`,
    ].join("\n\n");
  }
}
