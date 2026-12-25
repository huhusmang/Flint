import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus } from "../src/blackboard/events.js";
import { BlackboardStore } from "../src/blackboard/store.js";
import { buildRoleSystemPrompt } from "../src/roles/contracts.js";
import { FlintRunner } from "../src/runner.js";
import { detectStaticSandboxBackend, StaticSandboxRunner } from "../src/sandbox/static.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import { TaskQueue } from "../src/scheduler/queue.js";
import { startFlintServer } from "../src/server/index.js";
import type { AgentSessionFactory, SessionStreamEvent } from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import type { AgentTaskRecord, AuditConfig } from "../src/types.js";

function makeTestConfig(repoPath: string, auditDir: string, runId: string): AuditConfig {
  const leadModel = { provider: "openai", model: "lead-model", family: "openai" };
  const invModel = { provider: "deepseek", model: "inv-model", family: "deepseek" };
  const advModel = { provider: "anthropic", model: "adv-hetero-model", family: "anthropic" };
  return {
    runId,
    repoPath,
    auditDir,
    budgetUsd: 0,
    wallClockMinutes: 0,
    maxConcurrentAgents: 4,
    childBudgetShare: 0.25,
    roles: {
      lead: { role: "lead", model: leadModel },
      investigator: { role: "investigator", model: invModel },
      adversary: { role: "adversary", model: advModel },
      verifier: { role: "verifier", model: invModel },
    },
    skillsDirs: [],
    enableDynamicVerification: false,
    freshRound: false,
    unsafeHostBash: false,
    staticSandboxMode: "auto",
    dockerPrepareNetwork: "bridge",
  };
}

function makeTaskRecord(agentId: string, role: AgentTaskRecord["role"]): AgentTaskRecord {
  return {
    agentId,
    role,
    title: agentId,
    brief: agentId,
    status: "queued",
    provider: "stub",
    model: "stub",
    family: "stub",
    createdAt: new Date().toISOString(),
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    contextUsageRatio: 0,
    turns: 0,
    recentActions: [],
  };
}

describe("Flint V1.4 Resilience & Macro Orchestration Regression Tests", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;
  let runsDir: string;
  let configPath: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v14-test-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    runsDir = path.join(tmpRoot, "runs");
    configPath = path.join(tmpRoot, "config.yaml");

    await fs.mkdir(path.join(repoDir, "src", "auth"), { recursive: true });
    await fs.mkdir(path.join(repoDir, "src", "plugins"), { recursive: true });
    await fs.mkdir(path.join(repoDir, "src", "webhooks"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "auth", "jwt.ts"), "export const verify = () => true;\n", "utf8");
    await fs.writeFile(path.join(repoDir, "src", "plugins", "loader.ts"), "export const load = () => {};\n", "utf8");
    await fs.writeFile(path.join(repoDir, "src", "webhooks", "qq.ts"), "export const hook = () => {};\n", "utf8");
    await fs.mkdir(auditDir, { recursive: true });
    await fs.mkdir(runsDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. Real Docker StaticSandboxRunner: FLINT_EXEC_TOKEN kills orphaned container processes on abort while keeping container reusable", async () => {
    const dockerOk = await detectStaticSandboxBackend("docker");
    if (dockerOk !== "docker") return;

    const runner = new StaticSandboxRunner({
      role: "investigator",
      repoPath: repoDir,
      auditDir,
      hideNotesDir: false,
      allowedNoteAgentId: "inv-docker-tok",
      allowFactWrite: true,
      allowClaimWrite: true,
      allowVerifiedWrite: false,
      preferredMode: "docker",
    });

    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 350);

      await expect(
        runner.exec({
          command: "sh -c 'sleep 47 & wait'",
          cwd: "/repo",
          signal: ac.signal,
          onData: () => {},
        }),
      ).rejects.toThrow(/aborted/);

      // Give terminateDockerExec a brief moment to reap the process inside the container
      await new Promise((r) => setTimeout(r, 400));

      const out: Buffer[] = [];
      const check = await runner.exec({
        command: "ps -ef | grep '[s]leep 47' || echo NO_ORPHAN_FOUND",
        cwd: "/repo",
        onData: (c) => out.push(c),
      });
      expect(check.exitCode).toBe(0);
      const text = Buffer.concat(out).toString("utf8");
      expect(text).toContain("NO_ORPHAN_FOUND");
      expect(text).not.toContain("sleep 47");
    } finally {
      await runner.cleanup();
    }
  }, 30_000);

  it("2. TaskQueue: dequeues higher-priority roles (verifier -> adversary -> challenger -> investigator) stably without preempting running work", async () => {
    const startedOrder: string[] = [];
    const queue = new TaskQueue(1, {
      onStarted: (rec) => startedOrder.push(rec.agentId),
    });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const p0 = queue.enqueue({
      record: makeTaskRecord("inv-running", "investigator"),
      priority: 50,
      run: async () => {
        await firstGate;
        return "done";
      },
    });

    // Queue is now full (1/1 active); enqueue mixed priorities
    const p1 = queue.enqueue({
      record: makeTaskRecord("inv-a", "investigator"),
      priority: 50,
      run: async () => "ok",
    });
    const p2 = queue.enqueue({
      record: makeTaskRecord("inv-b", "investigator"),
      priority: 50,
      run: async () => "ok",
    });
    const p3 = queue.enqueue({
      record: makeTaskRecord("adv-1", "adversary"),
      priority: 20,
      run: async () => "ok",
    });
    const p4 = queue.enqueue({
      record: makeTaskRecord("ver-1", "verifier"),
      priority: 10,
      run: async () => "ok",
    });
    const p5 = queue.enqueue({
      record: makeTaskRecord("inv-challenger", "investigator"),
      priority: 40,
      run: async () => "ok",
    });

    // Active task is NOT preempted
    expect(startedOrder).toEqual(["inv-running"]);
    releaseFirst();

    await Promise.all([p0, p1, p2, p3, p4, p5]);
    expect(startedOrder).toEqual([
      "inv-running",
      "ver-1",
      "adv-1",
      "inv-challenger",
      "inv-a",
      "inv-b",
    ]);
  });

  it("3. One-time Fresh-Eyes Blindspot Review: runs zero-tool heterogeneous advisory check before wrap-up, tracks cost, feeds Lead, and never loops", async () => {
    const runId = "v14-fresh-eyes";
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });
    telemetry.recordFileTouched(path.join(repoDir, "src", "auth", "jwt.ts"));

    await store.writeFact({
      authorId: "inv-0",
      slug: "attack-surface-map",
      title: "Global Attack Surface Map",
      content: "# Attack Surface Map\n- Auth: src/auth/jwt.ts:1\n- Plugins: src/plugins/loader.ts:1\n- Webhooks: src/webhooks/qq.ts:1\n",
    });

    const reviewCalls: Array<{
      agentId: string;
      role: string;
      model: string;
      disableNativeTools?: boolean;
      hideNotesDir: boolean;
      customToolsLen: number;
      prompt: string;
    }> = [];
    const leadSelfCheckPrompts: string[] = [];
    const leadTools = new Map<string, (params: Record<string, unknown>) => Promise<any>>();

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      if (opts.role === "lead") {
        for (const t of opts.customTools) {
          leadTools.set(t.name, (p) => t.execute("lead-tc", p));
        }
        let turn = 0;
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt(message) {
            turn += 1;
            if (message.includes("[Final Coverage & Blindspot Self-Check (One-Time)]")) {
              leadSelfCheckPrompts.push(message);
              await leadTools.get("spawn_agent")!({
                role: "investigator",
                title: "Wave 2 plugins deep dive",
                brief: "Audit src/plugins/loader.ts per fresh-eyes review",
              });
              return "Dispatched Wave 2 per fresh-eyes review.";
            }
            if (turn === 1) {
              await leadTools.get("spawn_agent")!({
                role: "investigator",
                title: "Wave 1 auth audit",
                brief: "Audit src/auth/jwt.ts",
              });
              return "Wave 1 dispatched.";
            }
            return "Final audit conclusion.";
          },
          deliverPrompt: async () => "queued" as const,
          abort: async () => {},
          compact: async () => {},
          subscribe: (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          dispose: async () => {},
        };
      }

      if (opts.agentId === "coverage-review") {
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt(message) {
            reviewCalls.push({
              agentId: opts.agentId,
              role: opts.role,
              model: opts.model.model,
              disableNativeTools: opts.disableNativeTools,
              hideNotesDir: opts.hideNotesDir,
              customToolsLen: opts.customTools.length,
              prompt: message,
            });
            for (const l of listeners) {
              l({
                type: "usage",
                usage: {
                  inputTokens: 1200,
                  outputTokens: 180,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  costUsd: 0.012,
                  pricingKnown: true,
                },
              });
            }
            return "GAP_1: `src/plugins/loader.ts` from the Attack Surface Map has 0/1 files read and should be checked for arbitrary plugin loading.";
          },
          deliverPrompt: async () => "queued" as const,
          abort: async () => {},
          compact: async () => {},
          subscribe: (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          dispose: async () => {},
        };
      }

      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        async prompt() {
          return `${opts.agentId} finished cleanly.`;
        },
        deliverPrompt: async () => "queued" as const,
        abort: async () => {},
        compact: async () => {},
        subscribe: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        dispose: async () => {},
      };
    };

    const orchestrator = new AuditOrchestrator({
      config: makeTestConfig(repoDir, auditDir, runId),
      blackboard: store,
      eventBus,
      telemetry,
      sessionFactory,
      buildSystemPrompt: (o) =>
        buildRoleSystemPrompt({
          role: o.role,
          repoPath: "/repo",
          auditDir: "/audit",
          agentId: o.agentId,
          claimId: o.claimId,
          isChallenger: o.isChallenger,
          enableDynamicVerification: false,
        }),
      getSkillsForRole: () => [],
    });

    const result = await orchestrator.start();

    expect(result.summary).toBe("Final audit conclusion.");
    // Fresh-eyes review ran EXACTLY ONCE with heterogeneous adversary model, 0 tools, notes hidden
    expect(reviewCalls).toHaveLength(1);
    expect(reviewCalls[0].model).toBe("adv-hetero-model");
    expect(reviewCalls[0].disableNativeTools).toBe(true);
    expect(reviewCalls[0].hideNotesDir).toBe(true);
    expect(reviewCalls[0].customToolsLen).toBe(0);
    expect(reviewCalls[0].prompt).toContain("Plugins: src/plugins/loader.ts:1");
    expect(reviewCalls[0].prompt).toContain("src/plugins/`: 0/1 files read");

    // Advisory critique embedded cleanly into Lead's one-time self-check; never repeated after Wave 2
    expect(leadSelfCheckPrompts).toHaveLength(1);
    expect(leadSelfCheckPrompts[0]).toContain("Independent Fresh-Eyes Blindspot Review (Advisory Only");
    expect(leadSelfCheckPrompts[0]).toContain("GAP_1: `src/plugins/loader.ts`");

    // Usage honestly accounted into telemetry
    expect(telemetry.getAgentCostUsd("coverage-review")).toBeCloseTo(0.012, 4);
  });

  it("4. Fresh-Eyes Review failure degrades gracefully to Lead-only self-check without failing audit", async () => {
    const runId = "v14-fresh-eyes-fallback";
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });
    const leadTools = new Map<string, (params: Record<string, unknown>) => Promise<any>>();
    let sawSelfCheck = false;

    const sessionFactory: AgentSessionFactory = async (opts) => {
      if (opts.agentId === "coverage-review") {
        throw new Error("Simulated transient upstream 503 during coverage review");
      }
      if (opts.role === "lead") {
        for (const t of opts.customTools) {
          leadTools.set(t.name, (p) => t.execute("lead-tc", p));
        }
        let turn = 0;
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt(message) {
            turn += 1;
            if (message.includes("[Final Coverage & Blindspot Self-Check (One-Time)]")) {
              sawSelfCheck = true;
              expect(message).not.toContain("Independent Fresh-Eyes Blindspot Review");
              return "Concluded gracefully after fallback self-check.";
            }
            if (turn === 1) {
              await leadTools.get("spawn_agent")!({
                role: "investigator",
                title: "Initial sweep",
                brief: "Check src/auth/jwt.ts",
              });
              return "Dispatched.";
            }
            return "Concluded.";
          },
          deliverPrompt: async () => "queued" as const,
          abort: async () => {},
          compact: async () => {},
          subscribe: () => () => {},
          dispose: async () => {},
        };
      }
      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        async prompt() {
          return "Done.";
        },
        deliverPrompt: async () => "queued" as const,
        abort: async () => {},
        compact: async () => {},
        subscribe: () => () => {},
        dispose: async () => {},
      };
    };

    const orchestrator = new AuditOrchestrator({
      config: makeTestConfig(repoDir, auditDir, runId),
      blackboard: store,
      eventBus,
      telemetry,
      sessionFactory,
      buildSystemPrompt: (o) =>
        buildRoleSystemPrompt({
          role: o.role,
          repoPath: "/repo",
          auditDir: "/audit",
          agentId: o.agentId,
          enableDynamicVerification: false,
        }),
      getSkillsForRole: () => [],
    });

    const result = await orchestrator.start();
    expect(sawSelfCheck).toBe(true);
    expect(result.summary).toBe("Concluded gracefully after fallback self-check.");
  });

  it("5. In-place Follow-up Wave via POST /api/runs/:runId/resume with { instruction } preserves prior blackboard and remains empty-body compatible", async () => {
    const leadPrompts: string[] = [];
    const sessionFactory: AgentSessionFactory = async (opts) => ({
      agentId: opts.agentId,
      role: opts.role,
      modelSpec: opts.model,
      isStreaming: () => false,
      async prompt(message) {
        if (opts.role === "lead") {
          leadPrompts.push(message);
        }
        return `Completed turn (${opts.agentId}).`;
      },
      deliverPrompt: async () => "queued" as const,
      abort: async () => {},
      compact: async () => {},
      subscribe: () => () => {},
      dispose: async () => {},
    });

    const runner = new FlintRunner({ configPath, runsDir, sessionFactory });
    const srv = await startFlintServer({ host: "127.0.0.1", port: 0, runner });

    try {
      // 1. Complete an initial audit
      const startRes = await fetch(`${srv.url}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoPath: repoDir, enableDynamicVerification: false }),
      });
      expect(startRes.status).toBe(201);
      const started = (await startRes.json()) as { runId: string; auditDir: string };

      // Wait briefly for initial mock run to settle to completed
      let status = "";
      for (let i = 0; i < 30; i += 1) {
        const dRes = await fetch(`${srv.url}/api/runs/${started.runId}`);
        const detail = (await dRes.json()) as { summary: { status: string } };
        status = detail.summary.status;
        if (status === "completed") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(status).toBe("completed");

      // Seed a prior fact to verify blackboard continuity across follow-up resume
      expect(started.auditDir).toBe("/audit");
      const fixtureDir = path.join(runsDir, started.runId);
      const store = new BlackboardStore(fixtureDir);
      await store.init();
      await store.writeFact({
        authorId: "inv-1",
        slug: "auth-boundary",
        title: "JWT Auth Boundary",
        content: "# Auth Boundary\nAt src/auth/jwt.ts:1\n",
      });

      // 2. Resume in place WITH follow-up instruction
      const followUpRes = await fetch(`${srv.url}/api/runs/${started.runId}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: "深挖 src/plugins/loader.ts 的插件加载鉴权旁路" }),
      });
      expect(followUpRes.status).toBe(200);

      for (let i = 0; i < 30; i += 1) {
        const dRes = await fetch(`${srv.url}/api/runs/${started.runId}`);
        const detail = (await dRes.json()) as { summary: { status: string } };
        if (detail.summary.status === "completed" && leadPrompts.length >= 2) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(leadPrompts.length).toBeGreaterThanOrEqual(2);
      const followUpPrompt = leadPrompts[1];
      expect(followUpPrompt).toContain("## [Human Follow-up Direction — HIGHEST PRIORITY]");
      expect(followUpPrompt).toContain("深挖 src/plugins/loader.ts 的插件加载鉴权旁路");
      // Prior blackboard fact preserved!
      const factsAfter = await store.listFacts(false);
      expect(factsAfter.some((f) => f.title === "JWT Auth Boundary")).toBe(true);

      // Events log recorded the follow-up directive
      const eventsText = await fs.readFile(path.join(fixtureDir, "events.jsonl"), "utf8");
      expect(eventsText).toContain("[Follow-up Resume] 深挖 src/plugins/loader.ts 的插件加载鉴权旁路");

      // 3. Backwards compatibility: empty-body POST /api/runs/:runId/resume still works
      const plainResumeRes = await fetch(`${srv.url}/api/runs/${started.runId}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(plainResumeRes.status).toBe(200);
      for (let i = 0; i < 30; i += 1) {
        const dRes = await fetch(`${srv.url}/api/runs/${started.runId}`);
        const detail = (await dRes.json()) as { summary: { status: string } };
        if (detail.summary.status === "completed" && leadPrompts.length >= 3) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(leadPrompts.length).toBeGreaterThanOrEqual(3);
      expect(leadPrompts[2]).not.toContain("## [Human Follow-up Direction");
    } finally {
      await srv.close();
    }
  });
});
