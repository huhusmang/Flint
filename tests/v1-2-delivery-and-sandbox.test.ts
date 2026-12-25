import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus } from "../src/blackboard/events.js";
import { BlackboardStore } from "../src/blackboard/store.js";
import { buildAuditConfig, createDefaultSavedConfig } from "../src/config.js";
import { resolveModelPricing } from "../src/pricing.js";
import { buildRoleSystemPrompt } from "../src/roles/contracts.js";
import { DockerVerifierRuntime } from "../src/sandbox/docker.js";
import { detectStaticSandboxBackend } from "../src/sandbox/static.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import { resolveTerminalAssistantDelivery } from "../src/session/pi-session.js";
import type { AgentSession, AgentSessionFactory, SessionStreamEvent } from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import type { AuditConfig, DeliveryBehavior, FlintEvent } from "../src/types.js";

function makeTestConfig(repoDir: string, auditDir: string, runId: string): AuditConfig {
  return buildAuditConfig(
    {
      repoPath: repoDir,
      auditDir,
      budgetUsd: 0,
      wallClockMinutes: 0,
      maxConcurrentAgents: 4,
      enableDynamicVerification: true,
      freshRound: false,
    },
    createDefaultSavedConfig(),
    runId,
  );
}

describe("Flint V1.2 Sandbox, Subagent Delivery, Race & Supervision Tests", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v12-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "app.go"), "package main\nfunc main() {}\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. Real Docker: sandbox_prepare preserves set -e, omits host logPath, emits phase markers, avoids lower-layer chmod copy-up, and sets writable cache envs", async () => {
    const dockerOk = (await detectStaticSandboxBackend("docker", true)) === "docker";
    if (!dockerOk) return;

    const runId = `v12-docker-${Date.now()}`;
    const runtime = new DockerVerifierRuntime({
      runId,
      repoPath: repoDir,
      auditDir,
      defaultImage: "node:22-slim",
    });

    try {
      // (a) POSIX set -e MUST abort immediately on failing command (must NOT be disabled by `&&` LHS!)
      let errMsg = "";
      try {
        await runtime.prepareSnapshot({
          baseImage: "node:22-slim",
          setupScript: "set -eu\nfalse\necho SHOULD_NEVER_RUN_AFTER_SET_E",
          claimId: "C-001",
        });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg).toContain("sandbox_prepare exited with code 1");
      expect(errMsg).not.toContain("SHOULD_NEVER_RUN_AFTER_SET_E");
      // Must NOT leak host absolute path (tmpRoot) to container LLM
      expect(errMsg).toContain("logs/sandbox-prepare-");
      expect(errMsg).not.toContain(tmpRoot);

      // (b) Layer 1: create read-only modcache-style files (0444/0555) + private 0600 file + private 0700 executable
      const out1: string[] = [];
      const snap1 = await runtime.prepareSnapshot({
        baseImage: "node:22-slim",
        setupScript: [
          "set -euo pipefail",
          "mkdir -p /opt/flint/gomod/pkg /opt/flint/bin",
          "for i in $(seq 1 200); do echo mod-$i > /opt/flint/gomod/pkg/f$i.txt; done",
          "chmod -R a-w,a+rX /opt/flint/gomod",
          "printf 'SECRET_READABLE_OK\\n' > /opt/flint/private.txt && chmod 0600 /opt/flint/private.txt",
          "printf '#!/bin/sh\\necho EXEC_OK\\n' > /opt/flint/bin/helper && chmod 0700 /opt/flint/bin/helper",
        ].join("\n"),
        claimId: "C-001",
        onOutput: (c) => out1.push(c),
      });

      const joined1 = out1.join("");
      expect(joined1).toContain("[flint] phase=setup");
      expect(joined1).toContain("[flint] phase=post_setup");
      expect(joined1).toContain("[flint] phase=docker_commit");
      expect(snap1.logPath).toMatch(/^logs\/sandbox-prepare-[a-f0-9]+\.log$/);

      // (c) Layer 2 on top of snap1: must finish fast without touching lower-layer 0444/0555 files
      const out2: string[] = [];
      const t0 = Date.now();
      const snap2 = await runtime.prepareSnapshot({
        baseImage: snap1.snapshotImage,
        setupScript: "set -euo pipefail\necho LAYER2_OK > /opt/flint/layer2.txt",
        claimId: "C-002",
        onOutput: (c) => out2.push(c),
      });
      expect(Date.now() - t0).toBeLessThan(20_000);
      expect(out2.join("")).toContain("[flint] phase=post_setup done");

      // (d) Offline execution as --user uid:gid can read fixed 0600 file, run fixed 0700 binary, read layer2, and write GOCACHE/XDG_CACHE_HOME
      let execOut = "";
      const execRes = await runtime.execVerifierCommand({
        claimId: "C-002",
        image: snap2.snapshotImage,
        command: [
          "set -euo pipefail",
          "cat /opt/flint/private.txt",
          "/opt/flint/bin/helper",
          "cat /opt/flint/layer2.txt",
          'mkdir -p "$GOCACHE" "$XDG_CACHE_HOME"',
          'echo CACHE_WRITABLE_OK > "$GOCACHE/probe"',
          'cat "$GOCACHE/probe"',
        ].join("\n"),
        onData: (chunk) => {
          execOut += chunk.toString("utf8");
        },
      });
      expect(execRes.exitCode).toBe(0);
      expect(execOut).toContain("SECRET_READABLE_OK");
      expect(execOut).toContain("EXEC_OK");
      expect(execOut).toContain("LAYER2_OK");
      expect(execOut).toContain("CACHE_WRITABLE_OK");
    } finally {
      await runtime.cleanup();
    }
  }, 60_000);

  it("2. Subagent delivery: frozen message_end text survives session.messages mutation and mid-loop tool narration is never hoisted", () => {
    // Case A: Pi SDK sliced off the final assistant message on `agent_end` (silent overflow > 200k),
    // leaving an earlier tool-calling narration turn at the end of `session.messages`.
    const earlierToolNarration = {
      role: "assistant",
      content: [
        { type: "text", text: "I'll start by reading the existing architecture facts." },
        { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "facts/arch.md" } },
      ],
    };

    const delivered = resolveTerminalAssistantDelivery({
      frozenTerminalText: "## Summary\n\nFound critical plugin-store RCE at internal/pluginstore/install.go:172.",
      lastRecentAssistant: earlierToolNarration,
      currentStreamText: "",
      currentHadToolCall: false,
    });
    expect(delivered).toContain("Found critical plugin-store RCE");
    expect(delivered).not.toContain("I'll start by reading");

    // Case B: Subagent ended after a tool call without emitting a terminal prose turn -> MUST NOT hoist narration!
    const noTerminalProse = resolveTerminalAssistantDelivery({
      frozenTerminalText: "",
      lastRecentAssistant: earlierToolNarration,
      currentStreamText: "Let me verify the exact line anchors I cited in the claim.",
      currentHadToolCall: true,
    });
    expect(noTerminalProse).toBe("");

    // Case C: Fallback to SDK message works when the final assistant message has NO toolCall blocks
    const cleanTerminalMsg = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "final check" },
        { type: "text", text: "VERDICT: PASS\nCOUNTER_ANCHORS: none\nSUMMARY: Confirmed." },
      ],
    };
    const fromSdk = resolveTerminalAssistantDelivery({
      frozenTerminalText: "",
      lastRecentAssistant: cleanTerminalMsg,
      currentStreamText: "",
      currentHadToolCall: false,
    });
    expect(fromSdk).toContain("VERDICT: PASS");
  });

  it("3. Pricing catalog propagates contextWindow & maxOutput so Pi model registration uses real model metadata", async () => {
    const fakeHome = path.join(tmpRoot, "flint-home");
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, "models-catalog.json"),
      JSON.stringify({
        version: 1,
        sourceUrl: "https://models.dev/api.json",
        syncedAt: new Date().toISOString(),
        providerCount: 1,
        modelCount: 1,
        providers: {
          deepseek: {
            "deepseek-custom-long": {
              input: 0.2,
              output: 0.8,
              cacheRead: 0.02,
              cacheWrite: 0,
              contextWindow: 1_000_000,
              maxOutput: 65536,
            },
          },
        },
      }),
      "utf8",
    );

    const resolved = resolveModelPricing(
      { provider: "deepseek", model: "deepseek-custom-long" },
      undefined,
      new Date(),
      fakeHome,
    );
    expect(resolved.known).toBe(true);
    expect(resolved.contextWindow).toBe(1_000_000);
    expect(resolved.maxOutput).toBe(65536);
  });

  it("4. Concurrent parallel writes to facts/ and claims/ never leave authorId='unknown' or drop fact_written/claim_submitted events", async () => {
    const eventBus = new AuditEventBus(auditDir, "v12-race");
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();

    const emitted: FlintEvent[] = [];
    eventBus.subscribe((ev) => emitted.push(ev));

    // Simulate an investigator writing two fact files in parallel before indexing runs
    await fs.writeFile(path.join(auditDir, "facts", "F-alpha.md"), "# Alpha Fact\n`src/app.go:1`\n", "utf8");
    await fs.writeFile(path.join(auditDir, "facts", "F-beta.md"), "# Beta Fact\n`src/app.go:2`\n", "utf8");

    // 1st write indexes F-alpha, then refreshBoardCache() calls listFacts() -> reconcileFacts()
    // which sees F-beta on disk as authorId="unknown" with no event
    const f1 = await store.indexExternalFactWrite("facts/F-alpha.md", "inv-2");
    await store.listFacts(false);
    // 2nd queued write claims F-beta -> must upgrade authorId to "inv-2" AND emit fact_written!
    const f2 = await store.indexExternalFactWrite("facts/F-beta.md", "inv-2");

    expect(f1.authorId).toBe("inv-2");
    expect(f2.authorId).toBe("inv-2");

    const factEvents = emitted.filter((e) => e.type === "fact_written");
    expect(factEvents).toHaveLength(2);
    expect(factEvents.map((e) => (e.type === "fact_written" ? e.fact.authorId : ""))).toEqual([
      "inv-2",
      "inv-2",
    ]);

    const persistedFacts = await store.listFacts(false);
    expect(persistedFacts.every((f) => f.authorId === "inv-2")).toBe(true);

    // Same race test for parallel claims/ writes
    await fs.writeFile(
      path.join(auditDir, "claims", "C-first.md"),
      "# [SEVERITY: high] First bug\n`src/app.go:1`\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(auditDir, "claims", "C-second.md"),
      "# [SEVERITY: medium] Second bug\n`src/app.go:2`\n",
      "utf8",
    );

    const c1 = await store.indexExternalClaimWrite("claims/C-first.md", "inv-4", "deepseek");
    // Simulate reconcileClaims running on a second store init before C-second is claimed
    const store2 = new BlackboardStore(auditDir, eventBus);
    await store2.init();
    const c2 = await store2.indexExternalClaimWrite("claims/C-second.md", "inv-4", "deepseek");

    expect(c1.authorId).toBe("inv-4");
    expect(c2.authorId).toBe("inv-4");
    expect(c2.authorModelFamily).toBe("deepseek");
    const claimEvents = emitted.filter((e) => e.type === "claim_submitted");
    expect(claimEvents).toHaveLength(2);
  });

  it("5. Watchdog surfaces sandbox_prepare phase & non-persistence fact; cancel_agent(markEnvBlocked:true) closes claim as ENV_BLOCKED; probe uses independent counter; empty investigator summary never hoists narration", async () => {
    const runId = "v12-orch";
    const config = makeTestConfig(repoDir, auditDir, runId);
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    const c1 = await store.submitClaim({
      authorId: "inv-seed",
      title: "Management SSRF",
      severity: "medium",
      content: "# [SEVERITY: medium] Management SSRF\n`src/app.go:1`\n",
    });
    await store.recordAdversaryResult({
      claimId: c1.id,
      claimVersion: 1,
      verdict: "PASS",
      agentId: "adv-seed",
      model: "test-model",
      family: "anthropic",
      heterogeneous: true,
      sameFamilyWarning: false,
      summary: "Reachable in source.",
      counterEvidenceAnchors: [],
      reportMarkdown: "VERDICT: PASS\nSUMMARY: Reachable in source.\n",
    });

    const events: FlintEvent[] = [];
    eventBus.subscribe((ev) => events.push(ev));

    const leadWakeups: string[] = [];
    const leadToolsMap = new Map<string, (p: any) => Promise<any>>();
    const spawnedIds: string[] = [];
    let cancelResText = "";

    const sessionFactory: AgentSessionFactory = async (opts) => {
      spawnedIds.push(opts.agentId);
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      const emit = (ev: SessionStreamEvent) => {
        for (const fn of listeners) fn(ev);
      };

      if (opts.role === "lead") {
        for (const t of opts.customTools) {
          leadToolsMap.set(t.name, (p) => t.execute("lead-tc", p));
        }
        let turn = 0;
        const leadSession: AgentSession = {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt(message) {
            turn += 1;
            leadWakeups.push(message);

            if (turn === 1) {
              // Spawn inv-1 (which will call probe twice and return empty final text after mid-loop narration)
              await leadToolsMap.get("spawn_agent")!({
                role: "investigator",
                brief: "Audit app.go",
              });
              return "Dispatched inv-1";
            }

            if (turn === 2) {
              // After inv-1 finishes (having spawned probe-1 & probe-2), next child MUST be ver-2 (not ver-4!)
              await leadToolsMap.get("spawn_agent")!({
                role: "verifier",
                claimId: c1.id,
                brief: "Verify C-001",
              });
              return "Dispatched ver-2";
            }

            if (message.includes("[WATCHDOG ALERT: tool_stall]")) {
              const res = await leadToolsMap.get("cancel_agent")!({
                agentId: "ver-2",
                reason: "Go toolchain blocked offline",
                markEnvBlocked: true,
              });
              cancelResText = res.content[0].text;
              return "Cancelled ver-2 with ENV_BLOCKED closure";
            }

            return "Audit finalized cleanly.";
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
        return leadSession;
      }

      // Probe sessions
      if (opts.agentId.startsWith("probe-")) {
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt() {
            return `Probe answer from ${opts.agentId}`;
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

      // Investigator inv-1: invokes probe twice, emits mid-loop narration, writes a fact, returns empty final text
      if (opts.role === "investigator") {
        const probeTool = opts.customTools.find((t) => t.name === "probe")!;
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt() {
            emit({ type: "text_delta", delta: "I'll start by reading the repo structure." });
            await probeTool.execute("p1", { question: "Check helper A" });
            await probeTool.execute("p2", { question: "Check helper B" });
            opts.onBlackboardWrite?.("fact", "facts/F-001-check.md");
            // Simulate empty final delivery (no terminal prose emitted)
            return "";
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

      if (opts.disableNativeTools) {
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt() {
            return "NO_MATERIAL_GAPS";
          },
          deliverPrompt: async () => "queued" as const,
          abort: async () => {},
          compact: async () => {},
          subscribe: () => () => {},
          dispose: async () => {},
        };
      }

      // Verifier ver-2: stalls inside sandbox_prepare during post_setup phase until cancelled
      let abortedFlag = false;
      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => true,
        async prompt() {
          emit({
            type: "tool_start",
            toolCallId: "prep-1",
            toolName: "sandbox_prepare",
            argsPreview: '{"baseImage":"flint-snap-test:abc"}',
          });
          emit({
            type: "tool_output",
            toolCallId: "prep-1",
            toolName: "sandbox_prepare",
            chunk: "[flint] phase=setup running setupScript...\n-rwxr-xr-x 1 root root 120M /opt/flint/bin/app\n[flint] phase=post_setup fixing permissions...\n",
          });
          return await new Promise<string>((_resolve, reject) => {
            // Will be aborted when Lead calls cancel_agent
            const iv = setInterval(() => {
              if (abortedFlag) {
                clearInterval(iv);
                reject(new Error("aborted"));
              }
            }, 20);
            iv.unref();
          });
        },
        deliverPrompt: async () => "queued" as const,
        abort: async () => {
          abortedFlag = true;
        },
        compact: async () => {},
        subscribe: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        dispose: async () => {},
      };
    };

    const orchestrator = new AuditOrchestrator({
      config,
      blackboard: store,
      eventBus,
      telemetry,
      sessionFactory,
      sandboxRuntime: {
        prepareSnapshot: async () => {
          throw new Error("unused");
        },
        getPreparedSnapshot: () => undefined,
        runDeterministicReplay: async () => {
          throw new Error("unused");
        },
        cleanup: async () => {},
      },
      buildSystemPrompt: (o) =>
        buildRoleSystemPrompt({
          role: o.role,
          repoPath: repoDir,
          auditDir,
          agentId: o.agentId,
          claimId: o.claimId,
          isProbe: o.isProbe,
          enableDynamicVerification: true,
        }),
      getSkillsForRole: () => [],
      watchdog: {
        checkIntervalMs: 40,
        toolSilentStallMs: 120,
        toolLongRunCheckMs: 5000,
        idleStallMs: 5000,
        baseCooldownMs: 10_000,
      },
    });

    await orchestrator.start();

    // 1. Probes used independent IDs (`probe-1`, `probe-2`) and primary children stayed sequential (`inv-1`, `ver-2`)!
    expect(spawnedIds).toContain("inv-1");
    expect(spawnedIds).toContain("probe-1");
    expect(spawnedIds).toContain("probe-2");
    expect(spawnedIds).toContain("ver-2");
    expect(spawnedIds).not.toContain("ver-4");

    // 2. inv-1's empty final delivery MUST NOT hoist its Turn 1 narration ("I'll start by reading...")!
    const invCompleted = events.find((e) => e.type === "agent_completed" && e.agentId === "inv-1");
    expect(invCompleted).toBeDefined();
    if (invCompleted?.type === "agent_completed") {
      expect(invCompleted.summary).not.toContain("I'll start by reading");
      expect(invCompleted.summary).toContain("[INCOMPLETE — empty final response]");
      expect(invCompleted.summary).toContain("facts/F-001-check.md");
    }

    // 3. Watchdog wakeup for ver-2 included `phase=post_setup` and the explicit non-persistence warning
    const wdWake = leadWakeups.find((m) => m.includes("[WATCHDOG ALERT: tool_stall]"));
    expect(wdWake).toBeDefined();
    expect(wdWake).toContain("phase=post_setup");
    expect(wdWake).toContain("NOT persisted to any snapshot");

    // 4. cancel_agent(markEnvBlocked: true) recorded ENV_BLOCKED cleanly on C-001
    expect(cancelResText).toContain("Recorded ENV_BLOCKED on C-001");
    const updatedClaim = await store.getClaim(c1.id, false);
    expect(updatedClaim?.status).toBe("env_blocked");
    expect(updatedClaim?.verification?.verdict).toBe("ENV_BLOCKED");
    const verReport = await fs.readFile(path.join(auditDir, "verified", "C-001", "verification.md"), "utf8");
    expect(verReport).toContain("Go toolchain blocked offline");
  }, 15_000);

  it("6. Role contracts include V1.2 clarity (VERIFIER write tool for _env/, INVESTIGATOR native tools cwd, LEAD markEnvBlocked)", () => {
    const verPrompt = buildRoleSystemPrompt({
      role: "verifier",
      repoPath: repoDir,
      auditDir,
      agentId: "ver-1",
      claimId: "C-001",
      enableDynamicVerification: true,
    });
    expect(verPrompt).toContain("inside `bash`, `/audit/verified/_env/` is mounted read-only");
    expect(verPrompt).toContain("ALWAYS use the `write` tool");

    const invPrompt = buildRoleSystemPrompt({
      role: "investigator",
      repoPath: repoDir,
      auditDir,
      agentId: "inv-1",
    });
    expect(invPrompt).toContain("already rooted at");

    const leadPrompt = buildRoleSystemPrompt({
      role: "lead",
      repoPath: repoDir,
      auditDir,
      agentId: "lead",
      enableDynamicVerification: true,
    });
    expect(leadPrompt).toContain("markEnvBlocked: true");
  });
});
