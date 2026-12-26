import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus, readAgentTraceFromFile } from "../src/blackboard/events.js";
import { BlackboardStore } from "../src/blackboard/store.js";
import { buildAuditConfig, createDefaultSavedConfig } from "../src/config.js";
import { FlintRunner } from "../src/runner.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import { webJson } from "../src/server/web-json.js";
import { clearContextLimitsCache } from "../src/session/context-limits.js";
import {
  computeCompactionKeepRecentTokens,
  computeCompactionReserveTokens,
  computePiSettingsReserveTokens,
  createPiAgentSessionFactory,
} from "../src/session/pi-session.js";
import type { AgentSession, AgentSessionFactory, SessionStreamEvent } from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import type { AuditConfig, DeliveryBehavior } from "../src/types.js";

function writeOpenAiTextSse(
  res: http.ServerResponse,
  text: string,
  usage = { prompt_tokens: 1200, completion_tokens: 20, total_tokens: 1220 },
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "test-model",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "test-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage,
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeOpenAiToolCallSse(
  res: http.ServerResponse,
  call: { id: string; name: string; argumentsJson: string },
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number },
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-tool",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "test-model",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                index: 0,
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.argumentsJson },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-tool",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "test-model",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage,
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function makeTestConfig(repoDir: string, auditDir: string, runId: string): AuditConfig {
  return buildAuditConfig(
    {
      repoPath: repoDir,
      auditDir,
      budgetUsd: 0,
      wallClockMinutes: 0,
      maxConcurrentAgents: 4,
      enableDynamicVerification: false,
      freshRound: false,
    },
    createDefaultSavedConfig(),
    runId,
  );
}

describe("Flint V1.6 Error Transparency, Fail-Stop Cleanup, Pi Mid-Loop Compaction & Active Lead Steer", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;
  let homeDir: string;

  beforeEach(async () => {
    clearContextLimitsCache();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v16-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    homeDir = path.join(tmpRoot, "flint-home");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "app.ts"), "export const ok = true;\n", "utf8");
    await fs.mkdir(auditDir, { recursive: true });
    await fs.mkdir(homeDir, { recursive: true });
  });

  afterEach(async () => {
    clearContextLimitsCache();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. Lead failure cancels active children immediately, persists error + stats, restores via inspectRunDir & trace, and clears stale error on resume", async () => {
    const runId = "run-v16-failstop";
    const runsDir = path.join(tmpRoot, "runs");
    const runAuditDir = path.join(runsDir, runId);
    const cfgPath = path.join(homeDir, "config.yaml");

    let childAborted = false;
    let shouldFailLead = true;
    const errorDetail = "400 The input you provided is invalid [trace_id=abc123def456]";

    const factory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      let aborted = false;
      let releaseChild: (() => void) | null = null;
      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        async prompt(msg) {
          if (opts.role === "lead") {
            if (shouldFailLead) {
              const spawn = opts.customTools.find((t) => t.name === "spawn_agent")!;
              await spawn.execute("tc-1", {
                role: "investigator",
                title: "Long running child",
                brief: "Inspect src/app.ts deeply",
              });
              // Give child a moment to enter running state
              await new Promise((r) => setTimeout(r, 30));
              throw new Error(errorDetail);
            }
            // Resume turn succeeds cleanly
            expect(msg).toContain("Resume");
            return "Resumed and completed cleanly.";
          }

          // Investigator child blocks until aborted
          await new Promise<void>((resolve) => {
            releaseChild = resolve;
          });
          if (aborted) throw new Error("aborted");
          return "Child done";
        },
        async deliverPrompt() {
          return "steered";
        },
        async abort() {
          aborted = true;
          if (opts.role === "investigator") childAborted = true;
          releaseChild?.();
        },
        async compact() {},
        async dispose() {
          releaseChild?.();
        },
      };
    };

    const runner = new FlintRunner({ configPath: cfgPath, runsDir, sessionFactory: factory });
    const started = await runner.startAudit({
      repoPath: repoDir,
      auditDir: runAuditDir,
      enableDynamicVerification: false,
    });
    await expect(started.done).rejects.toThrow(errorDetail);

    // Child must have been aborted cleanly before start() rejected!
    expect(childAborted).toBe(true);

    // Persisted run-meta.json & inspectRunDir must surface error and zero activeAgents
    const store = new BlackboardStore(runAuditDir);
    const meta = await store.loadRunMeta();
    expect(meta?.status).toBe("failed");
    expect(meta?.error).toBe(errorDetail);
    expect(meta?.activeAgents).toBe(0);
    expect(meta?.queuedAgents).toBe(0);

    const failedDetail = await runner.inspectRunDir(runAuditDir);
    expect(failedDetail?.summary.status).toBe("failed");
    expect(failedDetail?.summary.error).toBe(errorDetail);
    const leadAgent = failedDetail?.agents.find((a) => a.role === "lead");
    expect(leadAgent?.error).toBe(errorDetail);

    // Lead trace must include the failure milestone (visible under the "error" filter)
    const trace = readAgentTraceFromFile(path.join(runAuditDir, "events.jsonl"), "lead");
    const failMilestone = trace.find((item) => item.kind === "milestone" && item.isError && item.title === "审计失败");
    expect(failMilestone).toBeDefined();
    expect(failMilestone?.detail).toContain("trace_id=abc123def456");

    // Resuming and completing must clear the stale error from both run-meta.json and inspectRunDir!
    shouldFailLead = false;
    const resumed = await runner.resumeAudit(runAuditDir);
    await resumed.done;

    const resumedMeta = await store.loadRunMeta();
    expect(resumedMeta?.status).toBe("completed");
    expect(resumedMeta?.error).toBeUndefined();

    const completedDetail = await runner.inspectRunDir(runAuditDir);
    expect(completedDetail?.summary.status).toBe("completed");
    expect(completedDetail?.summary.error).toBeUndefined();
    expect(completedDetail?.agents.find((a) => a.role === "lead")?.error).toBeUndefined();

    const traceAfterResume = readAgentTraceFromFile(path.join(runAuditDir, "events.jsonl"), "lead");
    expect(traceAfterResume.some((i) => i.title === "审计失败")).toBe(true);
    expect(traceAfterResume.some((i) => i.title === "继续运行")).toBe(true);
  });

  it("2. Legacy persisted failed run (no error in run-meta.json + trailing child events after run_failed) still restores summary.error, lead.error & trace", async () => {
    const legacyDir = path.join(tmpRoot, "runs", "run-legacy-failed");
    await fs.mkdir(legacyDir, { recursive: true });

    const bus = new AuditEventBus(legacyDir, "run-legacy-failed");
    const store = new BlackboardStore(legacyDir, bus);
    await store.init();
    await store.saveRunMeta({
      runId: "run-legacy-failed",
      repoPath: repoDir,
      auditDir: legacyDir,
      status: "failed",
      startedAt: "2026-12-25T15:54:13.330Z",
      freshRound: false,
      sameFamilyWarning: false,
      budgetUsd: 0,
    });

    bus.emit({
      type: "run_started",
      repoPath: repoDir,
      auditDir: legacyDir,
      freshRound: false,
      sameFamilyWarning: false,
    });
    bus.emit({
      type: "run_failed",
      error: "400 The input you provided is invalid [trace_id=legacy999]",
    });
    // Simulate trailing orphaned child completion after run_failed (exact shape of real incident)
    bus.emit({
      type: "agent_completed",
      agentId: "ver-58",
      role: "verifier",
      summary: "late verifier finish",
      costUsd: 0.25,
    });

    const runner = new FlintRunner({ configPath: path.join(homeDir, "config.yaml"), runsDir: path.join(tmpRoot, "runs") });
    const detail = await runner.inspectRunDir(legacyDir);
    expect(detail?.summary.status).toBe("failed");
    expect(detail?.summary.error).toBe("400 The input you provided is invalid [trace_id=legacy999]");
    expect(detail?.agents.find((a) => a.role === "lead")?.error).toBe(
      "400 The input you provided is invalid [trace_id=legacy999]",
    );

    const trace = readAgentTraceFromFile(path.join(legacyDir, "events.jsonl"), "lead");
    expect(trace.some((i) => i.kind === "milestone" && i.isError && i.detail?.includes("trace_id=legacy999"))).toBe(true);
  });

  it("3. webJson scrubs host paths from error/reason even on list endpoints without single-run context", () => {
    const home = os.homedir();
    const payload = {
      runs: [
        {
          runId: "run-1",
          repoPath: `${home}/.flint/workspaces/proj-secret`,
          auditDir: `${home}/.flint/runs/run-1`,
          status: "failed",
          error: `ENOENT: open '${home}/.flint/runs/run-1/logs/out.log' while scanning /tmp/flint-work-abc/file.py [trace_id=keep123]`,
        },
      ],
    };
    const serialized = webJson(payload);
    expect(serialized).not.toContain(home);
    expect(serialized).not.toContain("/tmp/flint-work-abc");
    expect(serialized).toContain("trace_id=keep123");
    expect(serialized).toContain("/audit/");
  });

  it("4. Pi SDK E2E: mid-loop proactive compaction triggers cleanly inside a continuous tool loop, archives losslessly, and resumes via agent.continue()", async () => {
    expect(computeCompactionReserveTokens(1_000_000)).toBe(150_000);
    expect(computeCompactionReserveTokens(128_000)).toBe(19_200);
    expect(computeCompactionKeepRecentTokens(1_000_000)).toBe(20_000);
    expect(computeCompactionKeepRecentTokens(16_000)).toBe(4_000);
    // Pi SDK's SettingsManager reserveTokens feeds `generateSummary`'s `maxTokens = 0.8 * reserveTokens`,
    // so it must never exceed 16,384 or the model's max output token ceiling.
    expect(computePiSettingsReserveTokens(1_000_000, 65_536)).toBe(16_384);
    expect(computePiSettingsReserveTokens(128_000, 8_192)).toBe(8_192);
    expect(computePiSettingsReserveTokens(32_000, 65_536)).toBe(12_800);
    expect(computePiSettingsReserveTokens(16_000, 65_536)).toBe(6_400);

    let mainCalls = 0;
    let compactionCalls = 0;
    const seenAfterCompact: Array<{ hasCompactionSummary: boolean; hasArchiveTag: boolean; lastRole: string }> = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        const joined = JSON.stringify(body.messages);

        // Pi's native compaction summarization request
        if (
          joined.includes("summarization") ||
          joined.includes("The messages above are a conversation to summarize") ||
          joined.includes("summarize the conversation") ||
          joined.includes("<conversation>")
        ) {
          compactionCalls += 1;
          writeOpenAiTextSse(
            res,
            "## Goal\nRun multi-step audit tools.\n## Progress\nCompleted early probe steps.",
            { prompt_tokens: 800, completion_tokens: 40, total_tokens: 840 },
          );
          return;
        }

        mainCalls += 1;
        const lastMsg = body.messages[body.messages.length - 1];
        if (compactionCalls > 0) {
          seenAfterCompact.push({
            hasCompactionSummary: joined.includes("Completed early probe steps"),
            hasArchiveTag: joined.includes("<compaction_archives>"),
            lastRole: lastMsg?.role ?? "",
          });
        }

        if (mainCalls === 1) {
          writeOpenAiToolCallSse(
            res,
            { id: "call_step_1", name: "emit_chunk", argumentsJson: '{"step":1}' },
            { prompt_tokens: 3_000, completion_tokens: 40, total_tokens: 3_040 },
          );
          return;
        }
        if (mainCalls === 2) {
          writeOpenAiToolCallSse(
            res,
            { id: "call_step_2", name: "emit_chunk", argumentsJson: '{"step":2}' },
            { prompt_tokens: 6_000, completion_tokens: 40, total_tokens: 6_040 },
          );
          return;
        }
        if (mainCalls === 3) {
          writeOpenAiToolCallSse(
            res,
            { id: "call_step_3", name: "emit_chunk", argumentsJson: '{"step":3}' },
            // Report usage crossing the 60% threshold for a 16,000-token window (16000 - 6400 = 9600)
            { prompt_tokens: 10_200, completion_tokens: 40, total_tokens: 10_240 },
          );
          return;
        }
        if (mainCalls === 4) {
          // After mid-loop compaction resumed seamlessly, conclude the tool loop
          writeOpenAiTextSse(res, "MID_LOOP_COMPACT_COMPLETE", {
            prompt_tokens: 3_000,
            completion_tokens: 30,
            total_tokens: 3_030,
          });
          return;
        }
        writeOpenAiTextSse(res, "UNEXPECTED_EXTRA_TURN");
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    const factory = createPiAgentSessionFactory({
      staticSandboxMode: "auto",
      unsafeHostBash: true,
      contextLimitsBaseDir: homeDir,
    });

    const session = await factory({
      agentId: "lead-midloop",
      role: "lead",
      repoPath: repoDir,
      auditDir,
      model: {
        provider: "openai-compatible",
        model: "midloop-test-model",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        thinkingLevel: "off",
        contextWindow: 16_000,
      },
      systemPrompt: "You are a lead auditor.",
      skills: [],
      customTools: [
        {
          name: "emit_chunk",
          description: "Emit a deterministic inspection chunk",
          parameters: Type.Object({ step: Type.Number() }),
          async execute(_id, params) {
            const step = Number(params.step);
            // ~2,000 tokens per step (< keepRecentTokens=4,000), so 3 steps total ~6,000 tokens
            // and Pi's findCutPoint cleanly folds steps 1-2 into turnPrefixMessages while keeping step 3
            const payload = `STEP_${step}_BEGIN\n${"x".repeat(8_000)}\nSTEP_${step}_END`;
            return { content: [{ type: "text", text: payload }] };
          },
        },
      ],
      sandboxMode: "static",
      hideNotesDir: false,
      allowFactWrite: true,
      allowClaimWrite: false,
      allowVerifiedWrite: false,
    });

    try {
      const result = await session.prompt("Run multi-step tool loop.");
      expect(result).toBe("MID_LOOP_COMPACT_COMPLETE");
      // Compaction triggered mid-loop between tool call #3 and final response #4!
      expect(compactionCalls).toBe(1);
      expect(mainCalls).toBe(4);
      expect(seenAfterCompact.length).toBeGreaterThanOrEqual(1);
      expect(seenAfterCompact[0].hasCompactionSummary).toBe(true);
      expect(seenAfterCompact[0].hasArchiveTag).toBe(true);
      // Verify lossless compaction archive was written on disk and contains folded earlier steps
      const compactDir = path.join(auditDir, "logs", "compact", "lead-midloop");
      const archives = await fs.readdir(compactDir);
      expect(archives.some((f) => f.endsWith(".md"))).toBe(true);
      const archiveContent = await fs.readFile(path.join(compactDir, archives[0]), "utf8");
      expect(archiveContent).toContain("STEP_1_BEGIN");
    } finally {
      await session.dispose();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("5. Pi SDK E2E: dead-end guard prevents repeated futile mid-loop compaction attempts on an uncompactable single turn", async () => {
    let mainCalls = 0;
    let compactionCalls = 0;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        const joined = JSON.stringify(body.messages);

        if (
          joined.includes("summarization") ||
          joined.includes("The messages above are a conversation to summarize") ||
          joined.includes("<conversation>")
        ) {
          compactionCalls += 1;
          writeOpenAiTextSse(res, "Tiny summary", {
            prompt_tokens: 400,
            completion_tokens: 10,
            total_tokens: 410,
          });
          return;
        }

        mainCalls += 1;
        if (mainCalls <= 3) {
          // Every call reports high usage, while only 1 massive recent tool result exists at call 1
          writeOpenAiToolCallSse(
            res,
            { id: `call_de_${mainCalls}`, name: "tiny_tool", argumentsJson: `{"n":${mainCalls}}` },
            { prompt_tokens: 11_000, completion_tokens: 20, total_tokens: 11_020 },
          );
          return;
        }
        writeOpenAiTextSse(res, "FINISHED_WITHOUT_LOOPING", {
          prompt_tokens: 11_200,
          completion_tokens: 20,
          total_tokens: 11_220,
        });
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    const factory = createPiAgentSessionFactory({
      staticSandboxMode: "auto",
      unsafeHostBash: true,
      contextLimitsBaseDir: homeDir,
    });

    const session = await factory({
      agentId: "inv-deadend",
      role: "investigator",
      repoPath: repoDir,
      auditDir,
      model: {
        provider: "openai-compatible",
        model: "deadend-model",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        thinkingLevel: "off",
        contextWindow: 16_000,
      },
      systemPrompt: "Investigator.",
      skills: [],
      customTools: [
        {
          name: "tiny_tool",
          description: "Tool producing an oversized recent chunk that cannot shrink on compaction",
          parameters: Type.Object({ n: Type.Number() }),
          async execute(_id, params) {
            const n = Number(params.n);
            // Call 1 returns a huge single payload (> keepRecentTokens) so compaction can attempt once
            // but cannot shrink it; calls 2 & 3 return small payloads while provider still reports 11k.
            const text = n === 1 ? `HUGE_${"z".repeat(20_000)}` : `ok-${n}`;
            return { content: [{ type: "text", text }] };
          },
        },
      ],
      sandboxMode: "static",
      hideNotesDir: true,
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: false,
    });

    try {
      const answer = await session.prompt("Go.");
      expect(answer).toBe("FINISHED_WITHOUT_LOOPING");
      expect(mainCalls).toBe(4);
      // Must NOT thrash compaction on every single tool call (at most 1 attempt during the 3-step dead-end window)
      expect(compactionCalls).toBeLessThanOrEqual(1);
    } finally {
      await session.dispose();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("6. Active Lead wake steering coalesces concurrent child completions via steer without spamming prompt_delivered, and cleanly re-queues unread wakes", async () => {
    const runId = "run-v16-active-steer";
    const config = makeTestConfig(repoDir, auditDir, runId);
    const eventBus = new AuditEventBus(auditDir, runId);
    const blackboard = new BlackboardStore(auditDir, eventBus);
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    const observedEvents: string[] = [];
    eventBus.subscribe((ev) => {
      if (ev.type === "prompt_delivered") observedEvents.push(ev.message);
    });

    const leadSteersReceived: string[] = [];
    const leadPromptsReceived: string[] = [];
    let consumeFirstSteer = true;

    const factory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      let streaming = false;
      let leadTurn = 0;

      const emit = (ev: SessionStreamEvent) => {
        for (const fn of listeners) fn(ev);
      };

      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => streaming,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        async prompt(message) {
          if (opts.role === "lead") {
            leadTurn += 1;
            leadPromptsReceived.push(message);
            streaming = true;
            try {
              const spawn = opts.customTools.find((t) => t.name === "spawn_agent")!;
              if (leadTurn === 1) {
                // Spawn two fast investigators and stay busy inside Lead's prompt while both complete!
                await spawn.execute("c1", { role: "investigator", title: "Fast A", brief: "Check A" });
                await spawn.execute("c2", { role: "investigator", title: "Fast B", brief: "Check B" });
                // Wait long enough for both children to finish AND the 25ms coalesced steer to fire
                await new Promise((r) => setTimeout(r, 120));
                // Now spawn a 3rd child that completes right as Lead exits, WITHOUT emitting user_message_started
                consumeFirstSteer = false;
                await spawn.execute("c3", { role: "investigator", title: "Late C", brief: "Check C" });
                await new Promise((r) => setTimeout(r, 90));
                return "Lead turn 1 done";
              }
              return "Lead final wrap-up";
            } finally {
              streaming = false;
            }
          }

          // Fast children complete in 10ms
          await new Promise((r) => setTimeout(r, 10));
          return `Done ${opts.agentId}`;
        },
        async deliverPrompt(message, behavior: DeliveryBehavior) {
          if (opts.role === "lead" && behavior === "steer") {
            leadSteersReceived.push(message);
            if (consumeFirstSteer) {
              // Simulate Pi consuming the steer cleanly at the next tool boundary
              emit({ type: "user_message_started", text: message });
            }
          }
          return "steered";
        },
        async abort() {},
        async compact() {},
        async dispose() {},
      };
    };

    const orchestrator = new AuditOrchestrator({
      config,
      blackboard,
      eventBus,
      telemetry,
      sessionFactory: factory,
      buildSystemPrompt: ({ role }) => `Role: ${role}`,
      getSkillsForRole: () => [],
      activeWakeDebounceMs: 25,
    });

    await orchestrator.start();

    // 1. Both Fast A & Fast B should have been coalesced into a SINGLE active steer while Lead was working!
    expect(leadSteersReceived.length).toBeGreaterThanOrEqual(2);
    expect(leadSteersReceived[0]).toContain("inv-1");
    expect(leadSteersReceived[0]).toContain("inv-2");
    expect(leadSteersReceived[0]).toContain("Reactive Wakeup (2 events)");

    // 2. Internal active wakes must NOT spam `prompt_delivered` timeline events
    expect(observedEvents).toHaveLength(0);

    // 3. The 2nd steer (Late C) was NOT consumed before turn 1 ended, so it MUST be re-delivered cleanly
    // in leadPromptsReceived[1] WITHOUT being mislabeled as "[Re-delivered Human Steer]"!
    expect(leadPromptsReceived.length).toBeGreaterThanOrEqual(2);
    expect(leadPromptsReceived[1]).toContain("inv-3");
    expect(leadPromptsReceived[1]).not.toContain("Re-delivered Human Steer");
  });
});
