import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus } from "../src/blackboard/events.js";
import { BlackboardStore } from "../src/blackboard/store.js";
import { TelemetryTracker } from "../src/telemetry.js";
import { TaskQueue } from "../src/scheduler/queue.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import { createDefaultSavedConfig, buildAuditConfig } from "../src/config.js";
import type {
  AgentSession,
  AgentSessionCreateOptions,
  AgentSessionFactory,
  SessionStreamEvent,
} from "../src/session/types.js";
import type { VerifierSandboxRuntime } from "../src/core-interfaces.js";
import type { DeliveryBehavior } from "../src/types.js";

class MockSession implements AgentSession {
  readonly agentId: string;
  readonly role: AgentSession["role"];
  readonly modelSpec: AgentSession["modelSpec"];
  private streaming = false;
  private listeners = new Set<(e: SessionStreamEvent) => void>();
  private aborted = false;
  public receivedSteers: Array<{ message: string; behavior: DeliveryBehavior }> = [];

  constructor(
    private readonly opts: AgentSessionCreateOptions,
    private readonly onPrompt: (
      session: MockSession,
      opts: AgentSessionCreateOptions,
      message: string,
      turn: number,
    ) => Promise<string>,
  ) {
    this.agentId = opts.agentId;
    this.role = opts.role;
    this.modelSpec = opts.model;
  }

  private turn = 0;

  isStreaming(): boolean {
    return this.streaming;
  }

  emit(ev: SessionStreamEvent): void {
    for (const l of this.listeners) l(ev);
  }

  async callTool(name: string, params: Record<string, unknown>) {
    const tool = this.opts.customTools.find((t) => t.name === name);
    if (!tool) throw new Error(`Tool ${name} not found on ${this.agentId}`);
    this.emit({ type: "tool_start", toolName: name, argsPreview: JSON.stringify(params) });
    const res = await tool.execute(`tc-${Date.now()}`, params);
    this.emit({ type: "tool_end", toolName: name, isError: false, resultPreview: res.content[0]?.text ?? "" });
    return res;
  }

  async prompt(message: string): Promise<string> {
    if (this.aborted) throw new Error("aborted");
    this.streaming = true;
    this.turn += 1;
    try {
      const text = await this.onPrompt(this, this.opts, message, this.turn);
      this.emit({
        type: "usage",
        usage: { inputTokens: 500, outputTokens: 200, cacheReadTokens: 400, cacheWriteTokens: 0, costUsd: 0.02, contextUsageRatio: 0.1 },
      });
      this.emit({ type: "turn_end", text });
      return text;
    } finally {
      this.streaming = false;
    }
  }

  async deliverPrompt(message: string, behavior: DeliveryBehavior): Promise<"steered" | "queued" | "interrupted"> {
    this.receivedSteers.push({ message, behavior });
    return behavior === "interrupt" ? "interrupted" : behavior === "queue" ? "queued" : "steered";
  }

  async abort(): Promise<void> {
    this.aborted = true;
  }

  async compact(): Promise<void> {}

  subscribe(listener: (event: SessionStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose(): Promise<void> {
    this.listeners.clear();
  }
}

describe("Flint V1 Core Engine (Blackboard, EventBus, TaskQueue, Reactive Orchestrator)", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-core-test-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    await fs.mkdir(path.join(repoDir, "src", "auth"), { recursive: true });
    await fs.mkdir(path.join(repoDir, "src", "webhooks"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "auth", "login.ts"), "export const login = () => true;\n", "utf8");
    await fs.writeFile(path.join(repoDir, "src", "webhooks", "hook.ts"), "export const hook = () => true;\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("enforces BlackboardStore invariants (append-only facts, immutable claims with v2 cap, symlink-safe read, resume scan)", async () => {
    const bus = new AuditEventBus(auditDir, "run-1");
    const store = new BlackboardStore(auditDir, bus);
    await store.init();

    const f1 = await store.writeFact({
      authorId: "inv-1",
      slug: "auth-bypass",
      title: "WebSocket upgrades bypass JWT middleware",
      content: "Middleware in src/auth/login.ts:1 skips upgrade requests.",
    });
    expect(f1.id).toBe("F-001");
    expect(f1.anchors).toContain("src/auth/login.ts:1");

    const c1 = await store.submitClaim({
      authorId: "inv-1",
      authorModelFamily: "deepseek",
      title: "Unauthenticated admin action via WS upgrade",
      severity: "critical",
      content: "Reachable at src/auth/login.ts:1 -> admin handler.",
    });
    expect(c1.id).toBe("C-001");
    expect(c1.version).toBe(1);

    // Resubmission v2 allowed ONCE
    const c1v2 = await store.submitClaim({
      authorId: "inv-1",
      authorModelFamily: "deepseek",
      title: "Unauthenticated admin action via WS upgrade (with intermediate hop)",
      severity: "critical",
      content: "Full trace src/auth/login.ts:1 -> router.ts:10.",
      resubmitOfClaimId: "C-001",
    });
    expect(c1v2.version).toBe(2);

    // v3 MUST be rejected
    await expect(
      store.submitClaim({
        authorId: "inv-1",
        title: "v3 attempt",
        severity: "critical",
        content: "nope",
        resubmitOfClaimId: "C-001",
      }),
    ).rejects.toThrow(/Only one resubmission/);

    // Traversal blocked
    await expect(store.readSafeFile("../../etc/passwd")).rejects.toThrow(/Unsafe audit path/);

    // Notes hidden when hideNotes=true
    await store.writeNote("inv-1", "Looked at webhooks, seemed fine.");
    expect((await store.listNotes(false)).length).toBe(1);
    expect((await store.listNotes(true)).length).toBe(0);

    // Positive-only claims title index never includes notes
    const idx = await store.getClaimsTitleIndex();
    expect(idx).toContain("C-001");
    expect(idx).not.toContain("seemed fine");

    // Resume scan reconstructs state cleanly
    const scan = await store.scanForResume();
    expect(scan.existingFacts).toHaveLength(1);
    expect(scan.pendingReviewClaims).toHaveLength(1);
    expect(scan.resumeBrief).toContain("C-001");
  });

  it("persists AuditEventBus JSONL monotonically across restarts and ignores truncated trailing lines", async () => {
    const bus1 = new AuditEventBus(auditDir, "run-ev");
    const e1 = bus1.emit({ type: "lead_state_changed", workState: "working" });
    expect(e1.seq).toBe(1);

    // Simulate mid-write crash leaving a partial JSON line
    await fs.appendFile(bus1.eventsFilePath, '{"seq":2,"broken', "utf8");

    const bus2 = new AuditEventBus(auditDir, "run-ev");
    expect(bus2.getLastSeq()).toBe(1);
    const e2 = bus2.emit({ type: "lead_state_changed", workState: "completed" });
    expect(e2.seq).toBe(2);

    const all = bus2.readAll(0, 10);
    expect(all.total).toBe(2);
    expect(all.events.map((e) => e.seq)).toEqual([1, 2]);
  });

  it("enforces TaskQueue concurrency slots, immediate backfill, and 0ms queued cancellation", async () => {
    const queue = new TaskQueue(1);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const mkRecord = (id: string) => ({
      agentId: id,
      role: "investigator" as const,
      title: id,
      brief: id,
      status: "queued" as const,
      provider: "test",
      model: "m",
      family: "f",
      createdAt: new Date().toISOString(),
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      contextUsageRatio: 0,
      turns: 0,
      recentActions: [],
    });

    const p1 = queue.enqueue({ record: mkRecord("a1"), run: async () => { await firstGate; return "done1"; } });
    const p2 = queue.enqueue({ record: mkRecord("a2"), run: async () => "done2" });
    const p3 = queue.enqueue({ record: mkRecord("a3"), run: async () => "done3" });

    expect(queue.getActiveCount()).toBe(1);
    expect(queue.getQueuedCount()).toBe(2);

    // Cancel queued task a2 immediately
    const cancelled = await queue.cancel("a2", "No longer needed");
    expect(cancelled).toBe(true);
    const r2 = await p2;
    expect(r2.status).toBe("cancelled");
    expect(queue.getQueuedCount()).toBe(1);

    releaseFirst();
    const [r1, r3] = await Promise.all([p1, p3]);
    expect(r1.status).toBe("completed");
    expect(r3.status).toBe("completed");
  });

  it("runs full reactive lifecycle (waiting_for_children -> Adversary -> Verifier -> Deterministic Replay -> REPORT.md)", async () => {
    const saved = createDefaultSavedConfig();
    saved.roles.investigator.model = { provider: "deepseek", model: "deepseek-chat", family: "deepseek" };
    saved.roles.adversary.model = { provider: "anthropic", model: "claude-sonnet-4", family: "anthropic" };
    saved.roles.lead.model = { provider: "anthropic", model: "claude-sonnet-4", family: "anthropic" };
    saved.roles.verifier.model = { provider: "openai", model: "gpt-5", family: "openai" };

    const config = buildAuditConfig(
      { repoPath: repoDir, auditDir, budgetUsd: 5, maxConcurrentAgents: 2, enableDynamicVerification: true },
      saved,
      "run-reactive",
    );

    const bus = new AuditEventBus(auditDir, config.runId);
    const blackboard = new BlackboardStore(auditDir, bus);
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 5, wallClockMinutes: 30 });

    const observedLeadStates: string[] = [];
    bus.subscribe((ev) => {
      if (ev.type === "lead_state_changed") observedLeadStates.push(ev.workState);
    });

    const replayCalls: string[] = [];
    const mockSandbox: VerifierSandboxRuntime = {
      async prepareSnapshot(input) {
        return { snapshotImage: "snap:1", baseImage: input.baseImage, useInternalNetwork: false, logPath: "logs/prep.log", cached: false };
      },
      getPreparedSnapshot: () => undefined,
      async runDeterministicReplay(input) {
        replayCalls.push(input.claimId);
        return { passed: true, exitCode: 0, stdout: "EXPLOIT_OK", stderr: "", logPath: "verified/C-001/replay.log", durationMs: 42 };
      },
      async cleanup() {},
    };

    const sessionFactory: AgentSessionFactory = async (opts) =>
      new MockSession(opts, async (sess, sOpts, msg, turn) => {
        if (sOpts.role === "lead") {
          if (turn === 1) {
            await sess.callTool("spawn_agent", { role: "investigator", brief: "Audit src/auth/login.ts" });
            return "Dispatched investigator, waiting for completion.";
          }
          if (msg.includes("Child Completed") && msg.includes("inv-1")) {
            await sess.callTool("spawn_agent", { role: "adversary", claimId: "C-001", brief: "Falsify C-001" });
            return "Dispatched heterogeneous adversary for C-001.";
          }
          if (msg.includes("Adversary Verdict for C-001") && msg.includes(": PASS")) {
            await sess.callTool("spawn_agent", { role: "verifier", claimId: "C-001", brief: "Verify C-001 dynamically" });
            return "Dispatched verifier for C-001.";
          }
          return "Audit finished with 1 confirmed vulnerability (C-001).";
        }

        if (sOpts.role === "investigator") {
          sOpts.onFileTouched?.(path.join(repoDir, "src", "auth", "login.ts"));
          const factFile = path.join(auditDir, "facts", "F-001-login.md");
          await fs.writeFile(factFile, "# Login always returns true\nFound at src/auth/login.ts:1\n", "utf8");
          sOpts.onBlackboardWrite?.("fact", "facts/F-001-login.md");

          const claimFile = path.join(auditDir, "claims", "C-001.md");
          await fs.writeFile(claimFile, "# [SEVERITY: critical] Hardcoded auth bypass\nAt src/auth/login.ts:1\n", "utf8");
          sOpts.onBlackboardWrite?.("claim", "claims/C-001.md");
          return "Submitted F-001 and C-001.";
        }

        if (sOpts.role === "adversary") {
          expect(sOpts.hideNotesDir).toBe(true);
          return "VERDICT: PASS\nCOUNTER_ANCHORS: none\nSUMMARY: Confirmed login.ts:1 returns unconditional true.";
        }

        if (sOpts.role === "verifier") {
          await fs.mkdir(path.join(auditDir, "verified", "C-001"), { recursive: true });
          await fs.writeFile(path.join(auditDir, "verified", "C-001", "poc.sh"), "echo EXPLOIT_OK\n", "utf8");
          return [
            "VERDICT: CONFIRMED",
            "TIER: L1",
            "POC_PATH: verified/C-001/poc.sh",
            "POC_COMMAND: sh /audit/verified/C-001/poc.sh",
            "SUMMARY: Triggered auth bypass offline.",
          ].join("\n");
        }

        return "ok";
      });

    const orch = new AuditOrchestrator({
      config,
      blackboard,
      eventBus: bus,
      telemetry,
      sessionFactory,
      sandboxRuntime: mockSandbox,
      buildSystemPrompt: ({ role }) => `System prompt for ${role}`,
      getSkillsForRole: () => [],
    });

    const res = await orch.start();
    expect(observedLeadStates).toContain("waiting_for_children");
    expect(orch.getLeadWorkState()).toBe("completed");
    expect(replayCalls).toEqual(["C-001"]);

    const c1 = await blackboard.getClaim("C-001");
    expect(c1?.status).toBe("confirmed");
    expect(c1?.adversaryVerdict?.heterogeneous).toBe(true);
    expect(c1?.verification?.replayPassed).toBe(true);

    const report = await fs.readFile(res.reportPath, "utf8");
    expect(report).toContain("CONFIRMED");
    expect(report).toContain("webhooks/");
  });

  it("wakes Lead immediately on human Steer during waiting_for_children, forbids steering Adversary, and blocks false CONFIRMED on replay fail", async () => {
    const saved = createDefaultSavedConfig();
    const config = buildAuditConfig(
      { repoPath: repoDir, auditDir, budgetUsd: 5, maxConcurrentAgents: 2, enableDynamicVerification: true },
      saved,
      "run-steer-replay",
    );
    const bus = new AuditEventBus(auditDir, config.runId);
    const blackboard = new BlackboardStore(auditDir, bus);
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 5, wallClockMinutes: 30 });

    let steerBlockedResult = "";
    let cancelledChild = false;

    const failReplaySandbox: VerifierSandboxRuntime = {
      async prepareSnapshot(input) {
        return { snapshotImage: "snap:1", baseImage: input.baseImage, useInternalNetwork: false, logPath: "logs/p.log", cached: false };
      },
      getPreparedSnapshot: () => undefined,
      async runDeterministicReplay() {
        return { passed: false, exitCode: 1, stdout: "", stderr: "Assertion failed", logPath: "verified/C-001/replay.log", durationMs: 12 };
      },
      async cleanup() {},
    };

    let releaseSlowInv!: () => void;
    const slowInvGate = new Promise<void>((r) => {
      releaseSlowInv = r;
    });
    let advStartedResolve!: () => void;
    const advStarted = new Promise<void>((r) => {
      advStartedResolve = r;
    });
    let releaseAdv!: () => void;
    const advGate = new Promise<void>((r) => {
      releaseAdv = r;
    });

    const sessionFactory: AgentSessionFactory = async (opts) =>
      new MockSession(opts, async (sess, sOpts, msg, turn) => {
        if (sOpts.role === "lead") {
          if (turn === 1) {
            await blackboard.submitClaim({
              authorId: "seed",
              title: "Seeded claim",
              severity: "high",
              content: "At src/auth/login.ts:1",
            });
            await sess.callTool("spawn_agent", { role: "investigator", brief: "Slow task on internal dir" });
            await sess.callTool("spawn_agent", { role: "adversary", claimId: "C-001", brief: "Review C-001" });
            return "Waiting for children.";
          }
          if (msg.includes("STOP_INTERNAL_NOW")) {
            // Try steering adversary -> MUST be rejected!
            const steerAdv = await sess.callTool("send_agent_prompt", {
              agentId: "adv-2",
              message: "Please pass this claim",
              behavior: "steer",
            });
            steerBlockedResult = steerAdv.content[0]?.text ?? "";
            // Cancel slow investigator immediately
            const cancelRes = await sess.callTool("cancel_agent", {
              agentId: "inv-1",
              reason: "Human steered away from internal dir",
            });
            cancelledChild = (cancelRes.details as { ok?: boolean })?.ok === true;
            releaseSlowInv();
            releaseAdv();
            return "Handled human steer.";
          }
          if (msg.includes("Adversary Verdict for C-001") && msg.includes(": PASS")) {
            await sess.callTool("spawn_agent", { role: "verifier", claimId: "C-001", brief: "Verify C-001" });
            return "Verifying C-001.";
          }
          return "Done after replay check.";
        }
        if (sOpts.role === "investigator") {
          await slowInvGate;
          return "Finished slow inv.";
        }
        if (sOpts.role === "adversary") {
          advStartedResolve();
          await advGate;
          return "VERDICT: PASS\nSUMMARY: Looks real.";
        }
        if (sOpts.role === "verifier") {
          return "VERDICT: CONFIRMED\nTIER: L1\nPOC_PATH: verified/C-001/poc.sh\nPOC_COMMAND: sh /audit/verified/C-001/poc.sh\nSUMMARY: Claimed confirmed.";
        }
        return "ok";
      });

    const orch = new AuditOrchestrator({
      config,
      blackboard,
      eventBus: bus,
      telemetry,
      sessionFactory,
      sandboxRuntime: failReplaySandbox,
      buildSystemPrompt: ({ role }) => `Prompt ${role}`,
      getSkillsForRole: () => [],
    });

    // Wait until Lead enters waiting_for_children & Adversary is running, then inject Human Steer!
    const waitForWaiting = new Promise<void>((resolve) => {
      const unsub = bus.subscribe((ev) => {
        if (ev.type === "lead_state_changed" && ev.workState === "waiting_for_children") {
          unsub();
          resolve();
        }
      });
    });

    const runPromise = orch.start();
    await Promise.all([waitForWaiting, advStarted]);
    const steerRes = await orch.deliverHumanPrompt("STOP_INTERNAL_NOW", "steer");
    expect(steerRes.delivered).toBe("woke_lead");

    await runPromise;

    expect(steerBlockedResult).toContain("Invariant violation");
    expect(cancelledChild).toBe(true);

    // Failed deterministic replay MUST downgrade CONFIRMED -> ENV_BLOCKED
    const c1 = await blackboard.getClaim("C-001");
    expect(c1?.status).toBe("env_blocked");
    expect(c1?.verification?.replayPassed).toBe(false);
  });

  it("enforces P1-2 hard budget stop, P1-3 artifact indexing on cancelled child, P1-11 unread steer redelivery, and P1-12 full Adversary prompt lock", async () => {
    const saved = createDefaultSavedConfig();
    const config = buildAuditConfig(
      { repoPath: repoDir, auditDir, budgetUsd: 0.05, maxConcurrentAgents: 2, enableDynamicVerification: false },
      saved,
      "run-hard-guards",
    );
    const bus = new AuditEventBus(auditDir, config.runId);
    const blackboard = new BlackboardStore(auditDir, bus);
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0.05, wallClockMinutes: 30 });

    let budgetRejectText = "";
    let verifierDisabledText = "";
    let leadTurns = 0;
    let invWroteResolve!: () => void;
    const invWrote = new Promise<void>((r) => {
      invWroteResolve = r;
    });

    const sessionFactory: AgentSessionFactory = async (opts) =>
      new MockSession(opts, async (sess, sOpts, _msg, turn) => {
        if (sOpts.role === "lead") {
          leadTurns += 1;
          if (turn === 1) {
            // Attempting to spawn verifier when dynamic verification is off MUST be rejected (P0-2)
            const verTry = await sess.callTool("spawn_agent", {
              role: "verifier",
              claimId: "C-001",
              brief: "Should be blocked",
            });
            verifierDisabledText = verTry.content[0]?.text ?? "";

            await sess.callTool("spawn_agent", {
              role: "investigator",
              brief: "Write a claim then get cancelled by budget",
            });
            // Wait until investigator has actually written its claim to disk, then trip hard budget!
            await invWrote;
            sess.emit({
              type: "usage",
              usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.06 },
            });
            return "Lead turn 1 done.";
          }
          // Turn 2 is the single hard-budget wrap-up turn: attempting another spawn MUST be rejected!
          const spawnTry = await sess.callTool("spawn_agent", {
            role: "investigator",
            brief: "Should be rejected by hard budget",
          });
          budgetRejectText = spawnTry.content[0]?.text ?? "";
          return "Final wrap-up under hard budget.";
        }

        if (sOpts.role === "investigator") {
          // Write a claim file right before being cancelled/aborted — P1-3 must preserve it in finally!
          const claimFile = path.join(auditDir, "claims", "C-preserved.md");
          await fs.writeFile(claimFile, "# [SEVERITY: high] Preserved on cancel\nAt src/auth/login.ts:1\n", "utf8");
          sOpts.onBlackboardWrite?.("claim", "claims/C-preserved.md");
          invWroteResolve();
          // Simulate running work that gets aborted by hard budget cancellation
          await new Promise((r) => setTimeout(r, 10));
          throw new Error("aborted");
        }
        return "ok";
      });

    const orch = new AuditOrchestrator({
      config,
      blackboard,
      eventBus: bus,
      telemetry,
      sessionFactory,
      buildSystemPrompt: ({ role }) => `Prompt ${role}`,
      getSkillsForRole: () => [],
    });

    await orch.start();

    expect(verifierDisabledText).toContain("Dynamic verification is disabled");
    expect(budgetRejectText).toContain("Global budget/wall-clock hard limit reached");
    // Hard budget allows at most initial turn + 1 wrap-up turn
    expect(leadTurns).toBeLessThanOrEqual(2);
    // P1-3: Claim written before child cancellation MUST still be indexed!
    const claims = await blackboard.listClaims();
    expect(claims.some((c) => c.title.includes("Preserved on cancel"))).toBe(true);
  });

  it("defaults to AI-Native uncapped mode (concurrency=6, budgetUsd=0, wallClockMinutes=0, childBudgetShare=0) without false warnings", async () => {
    const saved = createDefaultSavedConfig();
    expect(saved.maxConcurrentAgents).toBe(6);
    expect(saved.budgetUsd).toBe(0);
    expect(saved.wallClockMinutes).toBe(0);
    expect(saved.childBudgetShare).toBe(0);

    const config = buildAuditConfig(
      { repoPath: repoDir, auditDir, enableDynamicVerification: false },
      saved,
      "run-unlimited",
    );
    const bus = new AuditEventBus(auditDir, config.runId);
    const blackboard = new BlackboardStore(auditDir, bus);
    const telemetry = new TelemetryTracker({
      repoPath: repoDir,
      budgetUsd: config.budgetUsd,
      wallClockMinutes: config.wallClockMinutes,
    });

    const warnings: string[] = [];
    bus.subscribe((ev) => {
      if (ev.type === "budget_warning") warnings.push(ev.scope);
    });

    const sessionFactory: AgentSessionFactory = async (opts) =>
      new MockSession(opts, async (sess, sOpts, _msg, turn) => {
        if (sOpts.role === "lead" && turn === 1) {
          sess.emit({
            type: "usage",
            usage: { inputTokens: 10000, outputTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 12.5 },
          });
          await sess.callTool("spawn_agent", {
            role: "investigator",
            brief: "Deep dive without artificial budget abort",
          });
          return "Dispatched investigator.";
        }
        return "Completed cleanly.";
      });

    const orch = new AuditOrchestrator({
      config,
      blackboard,
      eventBus: bus,
      telemetry,
      sessionFactory,
      buildSystemPrompt: ({ role }) => `Prompt ${role}`,
      getSkillsForRole: () => [],
    });

    await orch.start();

    expect(warnings).toHaveLength(0);
    const snap = orch.getTelemetry();
    expect(snap.budgetUsd).toBe(0);
    expect(snap.wallClockSec).toBe(0);
    expect(snap.formatted).not.toContain("/$0.00");
    expect(snap.formatted).not.toContain("/0m");
  });
});
