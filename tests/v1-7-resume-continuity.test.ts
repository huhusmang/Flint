import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectRunEvents } from "../src/blackboard/projection.js";
import { BlackboardStore } from "../src/blackboard/store.js";
import { createDefaultSavedConfig } from "../src/config.js";
import { FlintRunner } from "../src/runner.js";
import { createFlintOperations } from "../src/sandbox/operations.js";
import { RunManager } from "../src/server/run-manager.js";
import type { AgentSession, AgentSessionFactory, SessionStreamEvent } from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import type { AgentTaskRecord, FlintEvent, TelemetrySnapshot } from "../src/types.js";

function makeTelemetrySnap(overrides: Partial<TelemetrySnapshot> = {}): TelemetrySnapshot {
  return {
    totalCostUsd: 0,
    budgetUsd: 0,
    elapsedSec: 0,
    wallClockSec: 0,
    cacheHitRate: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    hasUnpricedUsage: false,
    activeAgents: 0,
    queuedAgents: 0,
    touchedFilesCount: 0,
    totalSourceFilesCount: 100,
    untouchedDirs: [],
    factsCount: 0,
    claims: { total: 0, passed: 0, rejected: 0, needEvidence: 0, pending: 0 },
    verified: { confirmed: 0, refuted: 0, envBlocked: 0 },
    sameFamilyWarning: false,
    formatted: "",
    ...overrides,
  };
}

function makeSubagentRecord(id: string): AgentTaskRecord {
  return {
    agentId: id,
    role: "investigator",
    title: `Inspect ${id}`,
    brief: `Investigate ${id}`,
    status: "queued",
    provider: "openai",
    model: "test-model",
    family: "openai",
    createdAt: "2026-12-25T16:00:00.000Z",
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

describe("Flint V1.7 Multi-Wave Resume Continuity & Single Read-Model Projection", () => {
  let tmpRoot: string;
  let repoDir: string;
  let runsDir: string;
  let configPath: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v17-"));
    repoDir = path.join(tmpRoot, "repo");
    runsDir = path.join(tmpRoot, "runs");
    configPath = path.join(tmpRoot, "config.yaml");
    await fs.mkdir(path.join(repoDir, "src", "auth"), { recursive: true });
    await fs.mkdir(path.join(repoDir, "src", "api"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "auth", "login.ts"), "export const login = () => true;\n", "utf8");
    await fs.writeFile(path.join(repoDir, "src", "api", "routes.ts"), "export const routes = [];\n", "utf8");
    await fs.mkdir(runsDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. projectRunEvents reconstructs legacy multi-wave runs accurately (tokens, active elapsed excluding overnight gap, touched files, and Lead stats)", () => {
    const events: FlintEvent[] = [
      // Wave 1 (Dec 25 16:00 -> 17:41, 1h41m = 6060s, ends with legacy run_failed without leadCostUsd)
      {
        seq: 1,
        ts: "2026-12-25T16:00:00.000Z",
        runId: "run-legacy",
        type: "run_started",
        repoPath: "/repo",
        auditDir: "/audit",
        freshRound: false,
        sameFamilyWarning: false,
      },
      {
        seq: 2,
        ts: "2026-12-25T16:01:00.000Z",
        runId: "run-legacy",
        type: "agent_queued",
        agent: makeSubagentRecord("inv-1"),
      },
      {
        seq: 3,
        ts: "2026-12-25T16:01:01.000Z",
        runId: "run-legacy",
        type: "agent_started",
        agentId: "inv-1",
        role: "investigator",
        model: "test-model",
        family: "openai",
      },
      {
        seq: 4,
        ts: "2026-12-25T16:05:00.000Z",
        runId: "run-legacy",
        type: "agent_tool_start",
        agentId: "lead",
        toolName: "spawn_agent",
        argsPreview: "{}",
      },
      {
        seq: 5,
        ts: "2026-12-25T16:30:00.000Z",
        runId: "run-legacy",
        type: "agent_completed",
        agentId: "inv-1",
        role: "investigator",
        summary: "done",
        costUsd: 27.26,
        inputTokens: 5_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 150_000_000,
        cacheWriteTokens: 0,
        pricingKnown: true,
        turns: 20,
      },
      {
        seq: 6,
        ts: "2026-12-25T17:41:00.000Z",
        runId: "run-legacy",
        type: "telemetry_updated",
        telemetry: makeTelemetrySnap({
          totalCostUsd: 47.27,
          elapsedSec: 6060,
          totalInputTokens: 10_000_000,
          totalOutputTokens: 200_000,
          totalCacheReadTokens: 336_900_000,
          touchedFilesCount: 3242,
          totalSourceFilesCount: 7755,
        }),
      },
      {
        seq: 7,
        ts: "2026-12-25T17:41:05.000Z",
        runId: "run-legacy",
        type: "run_failed",
        error: "400 The input you provided is invalid",
      },
      // Wave 2 (Next day 10:22 -> 10:24 — 17 hours later! Legacy resume without cumulativeTelemetry flag)
      {
        seq: 8,
        ts: "2026-12-26T10:22:00.000Z",
        runId: "run-legacy",
        type: "run_resumed",
        auditDir: "/audit",
        existingFacts: 22,
        existingClaims: 18,
      },
      {
        seq: 9,
        ts: "2026-12-26T10:22:30.000Z",
        runId: "run-legacy",
        type: "agent_tool_start",
        agentId: "lead",
        toolName: "read",
        argsPreview: "{}",
      },
      {
        seq: 10,
        ts: "2026-12-26T10:23:35.000Z",
        runId: "run-legacy",
        type: "telemetry_updated",
        telemetry: makeTelemetrySnap({
          totalCostUsd: 47.43,
          elapsedSec: 95,
          totalInputTokens: 95_000,
          totalOutputTokens: 5_000,
          totalCacheReadTokens: 446_000,
          touchedFilesCount: 0,
          totalSourceFilesCount: 7755,
        }),
      },
      {
        seq: 11,
        ts: "2026-12-26T10:23:36.000Z",
        runId: "run-legacy",
        type: "run_completed",
        summary: "Closed cleanly.",
        reportPath: "/audit/REPORT.md",
        totalCostUsd: 47.43,
        leadCostUsd: 0.16,
        leadInputTokens: 95_000,
        leadOutputTokens: 5_000,
        leadCacheReadTokens: 446_000,
        leadCacheWriteTokens: 0,
        leadPricingKnown: true,
      },
    ];

    const proj = projectRunEvents(events);
    expect(proj.waveCount).toBe(2);
    expect(proj.agents.map((a) => a.agentId)).toEqual(["inv-1"]);
    expect(proj.totalCostUsd).toBeCloseTo(47.43, 2);
    // Tokens summed across Wave 1 + legacy Wave 2 (not wiped to 546k!)
    expect(proj.totalInputTokens).toBe(10_095_000);
    expect(proj.totalOutputTokens).toBe(205_000);
    expect(proj.totalCacheReadTokens).toBe(337_346_000);
    // Active elapsed time = 6060 + 95 = 6155s (~1h42m), NOT 18+ hours overnight!
    expect(proj.elapsedSec).toBe(6155);
    expect(proj.lead.activeDurationSec).toBe(6155);
    // Touched files preserved at 3242 (not reset to 0!)
    expect(proj.touchedFilesCount).toBe(3242);
    // Lead cost = Wave 1 derived (47.27 - 27.26 = 20.01) + Wave 2 explicit (0.16) = 20.17
    expect(proj.lead.costUsd).toBeCloseTo(20.17, 2);
    expect(proj.lead.inputTokens).toBe(5_095_000);
    expect(proj.lead.turns).toBe(2);
    expect(proj.runError).toBeUndefined();
  });

  it("2. projectRunEvents prevents double-counting on new cumulativeTelemetry waves (OpenHands #6487 regression guard)", () => {
    const events: FlintEvent[] = [
      {
        seq: 1,
        ts: "2026-12-26T00:00:00.000Z",
        runId: "run-new",
        type: "run_started",
        repoPath: "/repo",
        auditDir: "/audit",
        freshRound: false,
        sameFamilyWarning: false,
      },
      {
        seq: 2,
        ts: "2026-12-26T00:02:00.000Z",
        runId: "run-new",
        type: "telemetry_updated",
        telemetry: makeTelemetrySnap({
          totalCostUsd: 10.0,
          elapsedSec: 120,
          totalInputTokens: 100_000,
          totalOutputTokens: 10_000,
          totalCacheReadTokens: 200_000,
          touchedFilesCount: 50,
        }),
      },
      {
        seq: 3,
        ts: "2026-12-26T00:02:00.000Z",
        runId: "run-new",
        type: "run_failed",
        error: "upstream boom",
        totalCostUsd: 10.0,
        leadCostUsd: 10.0,
        leadInputTokens: 100_000,
        leadOutputTokens: 10_000,
        leadCacheReadTokens: 200_000,
        leadCacheWriteTokens: 0,
        leadPricingKnown: true,
        waveElapsedSec: 120,
      },
      // Wave 2 carries cumulativeTelemetry: true so its telemetry_updated already includes Wave 1
      {
        seq: 4,
        ts: "2026-12-26T05:00:00.000Z",
        runId: "run-new",
        type: "run_resumed",
        auditDir: "/audit",
        existingFacts: 5,
        existingClaims: 2,
        cumulativeTelemetry: true,
      },
      {
        seq: 5,
        ts: "2026-12-26T05:00:30.000Z",
        runId: "run-new",
        type: "telemetry_updated",
        telemetry: makeTelemetrySnap({
          totalCostUsd: 12.5,
          elapsedSec: 150,
          totalInputTokens: 125_000,
          totalOutputTokens: 12_000,
          totalCacheReadTokens: 240_000,
          touchedFilesCount: 55,
        }),
      },
      {
        seq: 6,
        ts: "2026-12-26T05:00:30.000Z",
        runId: "run-new",
        type: "run_completed",
        summary: "Done",
        reportPath: "/audit/REPORT.md",
        totalCostUsd: 12.5,
        leadCostUsd: 2.5,
        leadInputTokens: 25_000,
        leadOutputTokens: 2_000,
        leadCacheReadTokens: 40_000,
        leadCacheWriteTokens: 0,
        leadPricingKnown: true,
        waveElapsedSec: 30,
      },
    ];

    const proj = projectRunEvents(events);
    expect(proj.totalCostUsd).toBeCloseTo(12.5, 4);
    expect(proj.totalInputTokens).toBe(125_000);
    expect(proj.totalOutputTokens).toBe(12_000);
    expect(proj.totalCacheReadTokens).toBe(240_000);
    expect(proj.elapsedSec).toBe(150);
    expect(proj.touchedFilesCount).toBe(55);
    expect(proj.lead.costUsd).toBeCloseTo(12.5, 4);
    expect(proj.lead.inputTokens).toBe(125_000);
    expect(proj.lead.activeDurationSec).toBe(150);
  });

  it("3. TelemetryTracker + BlackboardStore persist and restore touchedFiles, and sandbox operations block agents from accessing .touched-files.json", async () => {
    const auditDir = path.join(runsDir, "run-touched");
    const store = new BlackboardStore(auditDir);
    await store.init();

    const t1 = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });
    t1.recordFileTouched(path.join(repoDir, "src", "auth", "login.ts"));
    expect(t1.getTouchedFiles()).toEqual(["src/auth/login.ts"]);
    await store.saveTouchedFiles(t1.getTouchedFiles());

    const loaded = await store.loadTouchedFiles();
    expect(loaded).toEqual(["src/auth/login.ts"]);

    const t2 = new TelemetryTracker({
      repoPath: repoDir,
      budgetUsd: 0,
      wallClockMinutes: 0,
      initialCostUsd: 3.5,
      initialInputTokens: 10_000,
      initialCacheReadTokens: 40_000,
      initialElapsedSec: 180,
      initialTouchedFiles: loaded,
    });
    const snap = t2.getSnapshot({
      activeAgents: 0,
      queuedAgents: 0,
      factsCount: 0,
      claims: [],
      sameFamilyWarning: false,
    });
    expect(snap.touchedFilesCount).toBe(1);
    expect(snap.totalSourceFilesCount).toBe(2);
    expect(snap.untouchedDirs).toEqual(["src/api/"]);
    expect(snap.totalCostUsd).toBeCloseTo(3.5, 4);
    expect(snap.totalInputTokens).toBe(10_000);
    expect(snap.totalCacheReadTokens).toBe(40_000);
    expect(snap.elapsedSec).toBeGreaterThanOrEqual(180);

    // Physical security boundary: agents MUST NOT read or write `/audit/.touched-files.json`
    const ops = await createFlintOperations({
      agentId: "inv-1",
      role: "investigator",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      hideNotesDir: false,
      allowedNoteAgentId: "inv-1",
      allowFactWrite: true,
      allowClaimWrite: true,
      allowVerifiedWrite: false,
      sandboxMode: "static",
    });
    await expect(ops.read.readFile("/audit/.touched-files.json")).rejects.toThrow(/Access denied/i);
    await expect(ops.write.writeFile("/audit/.touched-files.json", "[]")).rejects.toThrow(/Blackboard invariant/i);
  });

  it("4. E2E RunManager + FlintRunner: live resume preserves Wave 1 subagents, cumulative Lead/telemetry/coverage, original startedAt, and hands off to disk projection on finish", async () => {
    let leadWave = 0;
    let releaseWave2Lead: (() => void) | null = null;
    const wave2Started = new Promise<void>((resolve) => {
      releaseWave2Lead = resolve;
    });
    let continueWave2: (() => void) | null = null;
    const wave2Gate = new Promise<void>((resolve) => {
      continueWave2 = resolve;
    });

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      let streaming = false;
      const emit = (ev: SessionStreamEvent) => {
        for (const l of listeners) l(ev);
      };

      const session: AgentSession = {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => streaming,
        subscribe: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        async prompt(_msg) {
          streaming = true;
          try {
            if (opts.role === "lead") {
              leadWave += 1;
              if (leadWave === 1) {
                // Wave 1: read a file, spawn one investigator, wait for child via tool, emit usage, then fail!
                opts.onFileTouched?.(path.join(repoDir, "src", "auth", "login.ts"));
                emit({
                  type: "tool_start",
                  toolCallId: "tc-spawn-1",
                  toolName: "spawn_agent",
                  argsPreview: '{"role":"investigator"}',
                });
                const spawnTool = opts.customTools.find((t) => t.name === "spawn_agent")!;
                await spawnTool.execute("tc-spawn-1", {
                  role: "investigator",
                  title: "Wave 1 Auth Audit",
                  brief: "Audit src/auth/login.ts",
                  mode: "wait",
                });
                emit({
                  type: "tool_end",
                  toolCallId: "tc-spawn-1",
                  toolName: "spawn_agent",
                  isError: false,
                  resultPreview: "ok",
                });
                emit({
                  type: "usage",
                  usage: {
                    inputTokens: 10_000,
                    outputTokens: 1_000,
                    cacheReadTokens: 30_000,
                    cacheWriteTokens: 0,
                    costUsd: 2.0,
                    pricingKnown: true,
                  },
                });
                emit({ type: "turn_end", text: "" });
                throw new Error("400 Wave 1 context limit");
              }

              // Wave 2 (Resumed): pause mid-flight so test can inspect live RunManager state!
              releaseWave2Lead?.();
              await wave2Gate;
              opts.onFileTouched?.(path.join(repoDir, "src", "api", "routes.ts"));
              emit({
                type: "tool_start",
                toolCallId: "tc-read-2",
                toolName: "read",
                argsPreview: '{"path":"/repo/src/api/routes.ts"}',
              });
              emit({
                type: "tool_end",
                toolCallId: "tc-read-2",
                toolName: "read",
                isError: false,
                resultPreview: "ok",
              });
              emit({
                type: "usage",
                usage: {
                  inputTokens: 5_000,
                  outputTokens: 500,
                  cacheReadTokens: 15_000,
                  cacheWriteTokens: 0,
                  costUsd: 0.5,
                  pricingKnown: true,
                },
              });
              emit({ type: "turn_end", text: "Resumed audit finalized." });
              return "Resumed audit finalized.";
            }

            // Investigator child in Wave 1
            opts.onFileTouched?.(path.join(repoDir, "src", "auth", "login.ts"));
            emit({
              type: "usage",
              usage: {
                inputTokens: 4_000,
                outputTokens: 400,
                cacheReadTokens: 10_000,
                cacheWriteTokens: 0,
                costUsd: 1.0,
                pricingKnown: true,
              },
            });
            emit({ type: "turn_end", text: "Investigator wave 1 finished." });
            return "Investigator wave 1 finished.";
          } finally {
            streaming = false;
          }
        },
        async deliverPrompt() {
          return "queued";
        },
        async abort() {},
        async compact() {},
        async dispose() {},
      };
      return session;
    };

    const runner = new FlintRunner({ configPath, runsDir, sessionFactory });
    await runner.saveConfig(createDefaultSavedConfig());
    const manager = new RunManager(runner);

    try {
      // Start Wave 1 and wait for it to fail
      const started = await manager.startRun({
        repoPath: repoDir,
        enableDynamicVerification: false,
      });
      // Wait for Wave 1 failure to settle & persist
      for (let i = 0; i < 60; i += 1) {
        const d = await manager.getRunDetail(started.runId);
        if (d?.summary.status === "failed") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const afterWave1 = await manager.getRunDetail(started.runId);
      expect(afterWave1?.summary.status).toBe("failed");
      expect(afterWave1?.agents.length).toBe(2); // Lead + Wave 1 investigator
      const originalStartedAt = afterWave1!.summary.startedAt;

      // Resume Wave 2 and inspect LIVE detail while Wave 2 is mid-flight!
      await manager.resumeRun(started.runId);
      await wave2Started;

      const duringWave2 = await manager.getRunDetail(started.runId);
      expect(duringWave2?.summary.isLive).toBe(true);
      // Historical Wave 1 investigator MUST remain visible during live resume (no missing nodes / broken topology!)
      expect(duringWave2?.agents.length).toBe(2);
      expect(duringWave2?.agents.some((a) => a.role === "investigator")).toBe(true);
      // Cumulative cost, tokens, and touched files carried over immediately into live telemetry
      expect(duringWave2?.telemetry.totalCostUsd).toBeCloseTo(3.0, 2);
      expect(duringWave2?.telemetry.totalInputTokens).toBe(14_000);
      expect(duringWave2?.telemetry.touchedFilesCount).toBe(1);
      // Lead cumulative cost during live Wave 2 retains Wave 1's $2.00
      const liveLead = duringWave2?.agents.find((a) => a.agentId === "lead");
      expect(liveLead?.costUsd).toBeCloseTo(2.0, 2);
      expect(liveLead?.turns).toBe(1);

      // Let Wave 2 finish
      continueWave2?.();
      for (let i = 0; i < 60; i += 1) {
        const d = await manager.getRunDetail(started.runId);
        if (d?.summary.status === "completed") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      // Give finalize() a tick to hand off cleanly to persisted disk projection
      await new Promise((r) => setTimeout(r, 50));

      const afterWave2 = await manager.getRunDetail(started.runId);
      expect(afterWave2?.summary.status).toBe("completed");
      expect(afterWave2?.summary.isLive).toBe(false);
      // All 2 nodes (Lead + Wave 1 investigator) intact after completion!
      expect(afterWave2?.agents.length).toBe(2);
      // Exact cumulative totals with ZERO double-counting:
      // Cost: $2.00 (Wave 1 Lead) + $1.00 (Wave 1 Inv) + $0.50 (Wave 2 Lead) = $3.50
      expect(afterWave2?.summary.totalCostUsd).toBeCloseTo(3.5, 2);
      // Input tokens: 10k + 4k + 5k = 19k (not 5k, not 33k!)
      expect(afterWave2?.telemetry.totalInputTokens).toBe(19_000);
      expect(afterWave2?.telemetry.totalCacheReadTokens).toBe(55_000);
      // Touched files: login.ts (Wave 1) + routes.ts (Wave 2) = 2 / 2!
      expect(afterWave2?.telemetry.touchedFilesCount).toBe(2);
      expect(afterWave2?.reportMarkdown).toContain("2 / 2");
      // Original startedAt preserved across resume!
      expect(afterWave2?.summary.startedAt).toBe(originalStartedAt);
      // Lead cumulative stats across both waves: $2.50, 15k input, 2 turns
      const finalLead = afterWave2?.agents.find((a) => a.agentId === "lead");
      expect(finalLead?.costUsd).toBeCloseTo(2.5, 2);
      expect(finalLead?.inputTokens).toBe(15_000);
      expect(finalLead?.turns).toBe(2);

      // Fresh Round on top of Wave 2 ALSO inherits cumulative cost/tokens & preserves historical nodes!
      leadWave = 1; // reuse Wave 2 branch
      const freshDonePromise = manager.freshRoundRun(started.runId);
      await freshDonePromise;
      for (let i = 0; i < 60; i += 1) {
        const d = await manager.getRunDetail(started.runId);
        if (d?.summary.status === "completed" && d.summary.totalCostUsd >= 3.99) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 50));

      const afterFresh = await manager.getRunDetail(started.runId);
      expect(afterFresh?.agents.length).toBe(2);
      expect(afterFresh?.summary.totalCostUsd).toBeCloseTo(4.0, 2);
      expect(afterFresh?.telemetry.totalInputTokens).toBe(24_000);
      expect(afterFresh?.summary.startedAt).toBe(originalStartedAt);
    } finally {
      await manager.shutdown({ abortRuns: true });
    }
  });
});
