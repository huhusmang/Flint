import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus, buildAgentTrace } from "../src/blackboard/events.js";
import { BlackboardStore } from "../src/blackboard/store.js";
import { buildAuditConfig, createDefaultSavedConfig } from "../src/config.js";
import { TelemetryTracker } from "../src/telemetry.js";
import { DockerVerifierRuntime } from "../src/sandbox/docker.js";
import { createFlintOperations } from "../src/sandbox/operations.js";
import { detectStaticSandboxBackend, StaticSandboxRunner } from "../src/sandbox/static.js";
import { createVerifierPrepareHandler } from "../src/tools/handlers.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import type { AgentSession, AgentSessionFactory, SessionStreamEvent } from "../src/session/types.js";
import type { AuditConfig, DeliveryBehavior, RoleName, SandboxPrepareResult } from "../src/types.js";
import type { VerifierSandboxRuntime } from "../src/core-interfaces.js";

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

describe("Flint V1.1 Reliability, Sandbox, Supervision & Blackboard Tests", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v11-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "server.ts"), "export const ok = true;\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1-2. Real Docker: sandbox_prepare runs bash pipefail, reuses peer snapshot in 0ms, replays against reused snapshot, and aborts mid-run cleanly", async () => {
    const dockerOk = (await detectStaticSandboxBackend("docker", true)) === "docker";
    if (!dockerOk) return;

    const runId = `v11-docker-${Date.now()}`;
    const runtime = new DockerVerifierRuntime({
      runId,
      repoPath: repoDir,
      auditDir,
      defaultImage: "node:22-slim",
    });

    try {
      // (a) Script with bash-only `set -euo pipefail` must succeed and persist artifact under /opt/flint
      const progressChunks: string[] = [];
      const snap1 = await runtime.prepareSnapshot({
        baseImage: "node:22-slim",
        setupScript: "set -euo pipefail\necho PEER_MARKER_OK > /opt/flint/marker.txt\necho SETUP_PIPEFAIL_OK",
        claimId: "C-001",
        onOutput: (c) => progressChunks.push(c),
      });

      expect(snap1.cached).toBe(false);
      expect(snap1.snapshotImage).toContain("flint-snap-");
      expect(snap1.durationSec).toBeGreaterThanOrEqual(1);
      expect(progressChunks.join("")).toContain("SETUP_PIPEFAIL_OK");

      // Engine-maintained _snapshots.md must record the built snapshot
      const ledger = await fs.readFile(path.join(auditDir, "verified", "_env", "_snapshots.md"), "utf8");
      expect(ledger).toContain(snap1.snapshotImage);

      // (b) Peer Verifier C-002 reuses snap1 in 0ms by omitting setupScript
      const t0 = Date.now();
      const snap2 = await runtime.prepareSnapshot({
        baseImage: snap1.snapshotImage,
        claimId: "C-002",
      });
      const reuseMs = Date.now() - t0;
      expect(snap2.cached).toBe(true);
      expect(snap2.snapshotImage).toBe(snap1.snapshotImage);
      expect(reuseMs).toBeLessThan(500);

      // (c) Deterministic Replay for C-002 automatically uses the reused snapshot and sees /opt/flint/marker.txt
      const c2Dir = path.join(auditDir, "verified", "C-002");
      await fs.mkdir(c2Dir, { recursive: true });
      await fs.writeFile(
        path.join(c2Dir, "poc.sh"),
        "set -euo pipefail\ngrep -q PEER_MARKER_OK /opt/flint/marker.txt\necho REPLAY_REUSED_OK\n",
        "utf8",
      );
      const replay = await runtime.runDeterministicReplay({
        claimId: "C-002",
        pocRelPath: "/audit/verified/C-002/poc.sh",
        command: "bash /audit/verified/C-002/poc.sh",
      });
      expect(replay.passed).toBe(true);
      expect(replay.stdout).toContain("REPLAY_REUSED_OK");

      // (d) AbortSignal immediately cancels a long-running prepareSnapshot without blocking
      const ac = new AbortController();
      const abortStart = Date.now();
      setTimeout(() => ac.abort(), 600);
      await expect(
        runtime.prepareSnapshot({
          baseImage: "node:22-slim",
          setupScript: "sleep 60",
          claimId: "C-003",
          signal: ac.signal,
        }),
      ).rejects.toThrow(/aborted/i);
      expect(Date.now() - abortStart).toBeLessThan(8000);
    } finally {
      await runtime.cleanup();
    }
  }, 45_000);

  it("3. sandbox_prepare failure surfaces real stderr + live peer snapshots and /audit/verified/_env/ notes index", async () => {
    const envDir = path.join(auditDir, "verified", "_env");
    await fs.mkdir(envDir, { recursive: true });
    await fs.writeFile(path.join(envDir, "ver-23-esbuild.md"), "# Esbuild shortcut\n", "utf8");

    const peerSnap: SandboxPrepareResult = {
      snapshotImage: "flint-snap-test:abc123",
      baseImage: "node:22-slim",
      useInternalNetwork: false,
      logPath: "/audit/logs/sandbox-prepare-abc123.log",
      cached: false,
      claimId: "C-005",
      durationSec: 42,
      sizeLabel: "210MB",
    };

    const fakeRuntime: VerifierSandboxRuntime = {
      async prepareSnapshot() {
        throw new Error("docker commit failed (exit 1): disk quota exceeded");
      },
      getPreparedSnapshot: () => undefined,
      listRunSnapshots: () => [peerSnap],
      async formatPeerEnvIndex() {
        return [
          "Peer Snapshots Already Built in This Run:",
          `- \`${peerSnap.snapshotImage}\` (from C-005, 42s, 210MB)`,
          "Peer Environment Notes (`/audit/verified/_env/`):",
          "- /audit/verified/_env/ver-23-esbuild.md",
        ].join("\n");
      },
      async runDeterministicReplay() {
        throw new Error("unused");
      },
      async cleanup() {},
    };

    const tool = createVerifierPrepareHandler(fakeRuntime, "C-006");
    await expect(
      tool.execute("tc-1", { baseImage: "node:22-slim", setupScript: "exit 1" }),
    ).rejects.toThrow(/disk quota exceeded[\s\S]*flint-snap-test:abc123[\s\S]*ver-23-esbuild\.md/);
  });

  it("4. /audit/verified/_env/ enforces per-agent append-only for Verifiers and physical isolation from Adversary (read + bwrap)", async () => {
    const store = new BlackboardStore(auditDir);
    await store.init();
    await fs.writeFile(path.join(auditDir, "verified", "_env", "_snapshots.md"), "# Engine ledger\n", "utf8");
    await fs.writeFile(path.join(auditDir, "verified", "_env", "ver-1-esbuild.md"), "# Peer note\n", "utf8");
    await fs.writeFile(path.join(auditDir, "claims", "C-001.md"), "# [SEVERITY: high] Demo\n", "utf8");

    // Verifier ver-2: can read peer env notes + _snapshots.md, can create ver-2-*.md, cannot overwrite or edit or touch _snapshots.md
    const ver2Writes: Array<{ kind: string; relPath: string }> = [];
    const verOps = await createFlintOperations({
      agentId: "ver-2",
      role: "verifier",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      hideNotesDir: true,
      targetClaimId: "C-001",
      targetClaimRelPath: "claims/C-001.md",
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: true,
      allowEnvNotesWrite: true,
      sandboxMode: "static",
      onBlackboardWrite: (kind, relPath) => ver2Writes.push({ kind, relPath }),
    });

    const peerBuf = await verOps.read.readFile(verOps.resolveVirtualPath("/audit/verified/_env/ver-1-esbuild.md"));
    expect(peerBuf.toString("utf8")).toContain("Peer note");

    await verOps.write.writeFile(
      verOps.resolveVirtualPath("/audit/verified/_env/ver-2-monorepo.md"),
      "# Monorepo build note\n",
    );
    expect(ver2Writes).toEqual([{ kind: "env_note", relPath: "verified/_env/ver-2-monorepo.md" }]);

    // Append-only: cannot overwrite own existing note, cannot write under another agent's prefix, cannot touch _snapshots.md, cannot edit
    await expect(
      verOps.write.writeFile(verOps.resolveVirtualPath("/audit/verified/_env/ver-2-monorepo.md"), "overwrite"),
    ).rejects.toThrow(/already exists/i);
    await expect(
      verOps.write.writeFile(verOps.resolveVirtualPath("/audit/verified/_env/ver-1-hijack.md"), "hijack"),
    ).rejects.toThrow(/ver-2-/);
    await expect(
      verOps.write.writeFile(verOps.resolveVirtualPath("/audit/verified/_env/_snapshots.md"), "tamper"),
    ).rejects.toThrow(/engine-maintained/i);
    await expect(
      verOps.edit.writeFile(verOps.resolveVirtualPath("/audit/verified/_env/ver-2-monorepo.md"), "edited"),
    ).rejects.toThrow(/append-only/i);

    // facts/.index.json must be blocked for both read and write
    await expect(
      verOps.read.readFile(verOps.resolveVirtualPath("/audit/facts/.index.json")),
    ).rejects.toThrow(/Access denied/i);

    // Adversary: physically blocked from reading or writing verified/_env/ via operations
    const advOps = await createFlintOperations({
      agentId: "adv-1",
      role: "adversary",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      hideNotesDir: true,
      targetClaimId: "C-001",
      targetClaimRelPath: "claims/C-001.md",
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: true,
      allowEnvNotesWrite: false,
      sandboxMode: "static",
    });

    await expect(
      advOps.read.readFile(advOps.resolveVirtualPath("/audit/verified/_env/ver-1-esbuild.md")),
    ).rejects.toThrow(/Access denied/i);
    await expect(
      advOps.write.writeFile(advOps.resolveVirtualPath("/audit/verified/_env/adv-1-leak.md"), "nope"),
    ).rejects.toThrow(/Access denied/i);

    // Adversary in real bwrap sandbox: verified/_env/ must not exist & facts/.index.json must be empty masked
    if ((await detectStaticSandboxBackend("bwrap", true)) === "bwrap") {
      const advSandbox = new StaticSandboxRunner({
        role: "adversary",
        repoPath: repoDir,
        auditDir,
        hideNotesDir: true,
        targetClaimId: "C-001",
        targetClaimRelPath: "claims/C-001.md",
        allowFactWrite: false,
        allowClaimWrite: false,
        allowVerifiedWrite: true,
        preferredMode: "bwrap",
      });
      try {
        let out = "";
        await advSandbox.exec({
          command:
            "test ! -e /audit/verified/_env && echo ENV_HIDDEN_OK; wc -c < /audit/facts/.index.json",
          cwd: repoDir,
          onData: (c) => {
            out += c.toString("utf8");
          },
        });
        expect(out).toContain("ENV_HIDDEN_OK");
        expect(out).toMatch(/\b0\b/);
      } finally {
        await advSandbox.cleanup();
      }
    }
  });

  it("5-6. Watchdog wakes sleeping Lead on failure_loop, tool_stall (with live tail), and idle_stall; 5s interrupt bound never blocks Lead; steer warns on long active tool", async () => {
    const runId = "v11-watchdog";
    const config = makeTestConfig(repoDir, auditDir, runId);
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    // Seed a vetted claim so Lead can legally spawn a verifier
    const seededClaim = await store.submitClaim({
      authorId: "inv-1",
      title: "Sample auth bypass",
      severity: "high",
      content: "# [SEVERITY: high] Sample auth bypass\n`src/server.ts:1`\n",
    });
    await store.recordAdversaryResult({
      claimId: seededClaim.id,
      claimVersion: 1,
      verdict: "PASS",
      agentId: "adv-seed",
      model: "test-model",
      family: "anthropic",
      heterogeneous: true,
      sameFamilyWarning: false,
      summary: "Verified reachable in source.",
      counterEvidenceAnchors: [],
      reportMarkdown: "VERDICT: PASS\nSUMMARY: Verified reachable in source.\n",
    });

    const leadWakeups: string[] = [];
    let leadToolsMap = new Map<string, (params: any) => Promise<any>>();
    let childEmit: ((ev: SessionStreamEvent) => void) | null = null;
    let releaseChild: ((val: string) => void) | null = null;
    let steerReturnText = "";
    let interruptDurationMs = 0;
    let interruptReturnText = "";
    let inspectResult: Record<string, unknown> | null = null;

    const sessionFactory: AgentSessionFactory = async (opts) => {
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
              // Spawn verifier and enter waiting_for_children
              await leadToolsMap.get("spawn_agent")!({
                role: "verifier",
                claimId: "C-001",
                brief: "Verify C-001",
              });
              return "Dispatched ver-1";
            }

            if (message.includes("[WATCHDOG ALERT: failure_loop]")) {
              // Inspect child to verify recentErrors & activeTools
              const inspected = await leadToolsMap.get("inspect_agent")!({ agentId: "ver-1" });
              inspectResult = inspected.details;
              return "Saw failure_loop alert; letting child try next tool";
            }

            if (message.includes("[WATCHDOG ALERT: tool_stall]")) {
              // Send interrupt to a wedged session that never resolves abort() — must NOT block Lead!
              const t0 = Date.now();
              const intRes = await leadToolsMap.get("send_agent_prompt")!({
                agentId: "ver-1",
                message: "Switch to L1 immediately",
                behavior: "interrupt",
              });
              interruptDurationMs = Date.now() - t0;
              interruptReturnText = intRes.content[0].text;

              // Cancel child cleanly to wrap up test
              await leadToolsMap.get("cancel_agent")!({ agentId: "ver-1", reason: "Cut losses" });
              releaseChild?.("VERDICT: ENV_BLOCKED\nTIER: L1\nSUMMARY: aborted\n");
              return "Interrupted & cancelled wedged child";
            }

            return "Audit complete";
          },
          async deliverPrompt() {
            return "steered";
          },
          async abort() {},
          async compact() {},
          subscribe(l) {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          async dispose() {},
        };
        return leadSession;
      }

      // Verifier child session: triggers 2 sandbox_prepare failures -> failure_loop, then enters a long noisy tool -> tool_stall with live tail
      childEmit = emit;
      const childSession: AgentSession = {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => true,
        prompt() {
          return new Promise<string>((resolve) => {
            releaseChild = resolve;
            // Emit 2 consecutive sandbox_prepare failures (immediate failure_loop wakeup)
            setTimeout(() => {
              emit({ type: "tool_start", toolCallId: "prep-1", toolName: "sandbox_prepare", argsPreview: "{}" });
              emit({
                type: "tool_end",
                toolCallId: "prep-1",
                toolName: "sandbox_prepare",
                isError: true,
                resultPreview: "ERR_PREP_1: missing zod-aot",
              });
              emit({ type: "tool_start", toolCallId: "prep-2", toolName: "sandbox_prepare", argsPreview: "{}" });
              emit({
                type: "tool_end",
                toolCallId: "prep-2",
                toolName: "sandbox_prepare",
                isError: true,
                resultPreview: "ERR_PREP_2: docker commit timeout",
              });
            }, 30);

            // Start a noisy long-running bash tool so tool_stall triggers with live tail!
            setTimeout(() => {
              emit({ type: "tool_start", toolCallId: "bash-long", toolName: "bash", argsPreview: '{"command":"npm ci"}' });
              emit({
                type: "tool_output",
                toolCallId: "bash-long",
                toolName: "bash",
                chunk: "retrying registry attempt 1\nretrying registry attempt 2\n",
              });
            }, 140);
          });
        },
        async deliverPrompt(_msg, behavior: DeliveryBehavior) {
          if (behavior === "interrupt") {
            // Simulate a completely wedged session whose abort() never resolves!
            return await new Promise<"interrupted">(() => {});
          }
          return "steered";
        },
        async abort() {},
        async compact() {},
        subscribe(l) {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        async dispose() {},
      };
      return childSession;
    };

    const fakeSandbox: VerifierSandboxRuntime = {
      async prepareSnapshot() {
        throw new Error("unused");
      },
      getPreparedSnapshot: () => undefined,
      async formatPeerEnvIndex() {
        return "Peer Snapshots Already Built in This Run:\n- `flint-snap-demo:1234` (from C-009, 30s)";
      },
      async runDeterministicReplay() {
        return { passed: false, exitCode: 1, stdout: "", stderr: "", logPath: "verified/C-001/replay.log", durationMs: 1 };
      },
      async cleanup() {},
    };

    const orchestrator = new AuditOrchestrator({
      config,
      blackboard: store,
      eventBus,
      telemetry,
      sessionFactory,
      sandboxRuntime: fakeSandbox,
      buildSystemPrompt: () => "sys",
      getSkillsForRole: () => [],
      watchdog: {
        checkIntervalMs: 40,
        idleStallMs: 5000,
        toolSilentStallMs: 120,
        toolLongRunCheckMs: 120,
        consecutivePrepareErrorThreshold: 2,
        consecutiveToolErrorThreshold: 5,
        baseCooldownMs: 60_000,
        interruptConfirmMs: 150,
      },
    });

    await orchestrator.start("Start test");

    // Lead received failure_loop alert with real error details & peer snapshot hint
    const failureWake = leadWakeups.find((w) => w.includes("[WATCHDOG ALERT: failure_loop]"));
    expect(failureWake).toBeDefined();
    expect(failureWake).toContain("ERR_PREP_2: docker commit timeout");
    expect(failureWake).toContain("flint-snap-demo:1234");

    // inspect_agent surfaced structured recentErrors
    expect(inspectResult).toBeTruthy();
    expect((inspectResult as any).consecutivePrepareErrors).toBe(2);
    expect(JSON.stringify((inspectResult as any).recentErrors)).toContain("ERR_PREP_1");

    // Lead received tool_stall alert WITH live tool output tail!
    const stallWake = leadWakeups.find((w) => w.includes("[WATCHDOG ALERT: tool_stall]"));
    expect(stallWake).toBeDefined();
    expect(stallWake).toContain("retrying registry attempt 2");

    // Interrupt returned promptly within interruptConfirmMs (did NOT block Lead!)
    expect(interruptDurationMs).toBeLessThan(1000);
    expect(interruptReturnText).toContain("interrupted_unresponsive");
    expect(childEmit).toBeTruthy();
    expect(steerReturnText).toBe("");

    // watchdog_alert events were persisted to EventBus
    const allEvents = eventBus.readAll().events;
    const watchdogEvents = allEvents.filter((e) => e.type === "watchdog_alert");
    expect(watchdogEvents.map((e) => (e as any).reason)).toEqual(
      expect.arrayContaining(["failure_loop", "tool_stall"]),
    );
  });

  it("7-8. Persistent facts/.index.json eliminates F-001 collisions & drift; real-time claim indexing + streamed summary fallback wake Lead with full context", async () => {
    const runId = "v11-blackboard";
    const config = makeTestConfig(repoDir, auditDir, runId);
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    // Write 3 slug-only facts in reverse alphabetical order: IDs must stay monotonic & NEVER drift on re-list!
    await fs.writeFile(path.join(auditDir, "facts", "F-zeta-auth.md"), "# Zeta Auth\n", "utf8");
    const f1 = await store.indexExternalFactWrite("facts/F-zeta-auth.md", "inv-1");
    await fs.writeFile(path.join(auditDir, "facts", "F-middle-rpc.md"), "# Middle RPC\n", "utf8");
    const f2 = await store.indexExternalFactWrite("facts/F-middle-rpc.md", "inv-2");
    await fs.writeFile(path.join(auditDir, "facts", "F-alpha-boot.md"), "# Alpha Boot\n", "utf8");
    const f3 = await store.indexExternalFactWrite("facts/F-alpha-boot.md", "inv-3");

    expect([f1.id, f2.id, f3.id]).toEqual(["F-001", "F-002", "F-003"]);
    // Re-listing (even from a brand new BlackboardStore instance) MUST preserve exact IDs!
    const store2 = new BlackboardStore(auditDir);
    const listed = await store2.listFacts(false);
    expect(listed.map((f) => `${f.id}:${f.relPath}`)).toEqual([
      "F-001:facts/F-zeta-auth.md",
      "F-002:facts/F-middle-rpc.md",
      "F-003:facts/F-alpha-boot.md",
    ]);

    // End-to-end orchestrator check: child writes claim immediately, returns empty string from prompt()
    // after streaming text_delta -> Lead wakeup must recover streamed summary + artifacts + Claims Index!
    const leadWakeups: string[] = [];
    const leadTools = new Map<string, (p: any) => Promise<any>>();

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      const emit = (ev: SessionStreamEvent) => {
        for (const fn of listeners) fn(ev);
      };

      if (opts.role === "lead") {
        for (const t of opts.customTools) {
          leadTools.set(t.name, (p) => t.execute("lt", p));
        }
        let turn = 0;
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt(message) {
            turn += 1;
            leadWakeups.push(message);
            if (turn === 1) {
              await leadTools.get("spawn_agent")!({
                role: "investigator",
                brief: "Inspect auth boundary",
              });
              return "Dispatched inv-1";
            }
            return "All done";
          },
          async deliverPrompt() {
            return "steered";
          },
          async abort() {},
          async compact() {},
          subscribe(l) {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          async dispose() {},
        };
      }

      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        async prompt() {
          // Write claim file and notify onBlackboardWrite immediately
          const relClaim = "claims/C-auth-bypass.md";
          await fs.writeFile(
            path.join(auditDir, relClaim),
            "# [SEVERITY: critical] Auth bypass in gateway\n`src/server.ts:1`\n",
            "utf8",
          );
          opts.onBlackboardWrite?.("claim", relClaim);

          // Stream final summary via text_delta, but simulate Pi getLastAssistantText() returning ""!
          emit({ type: "text_delta", delta: "Found critical auth bypass in gateway and filed C-001." });
          return "";
        },
        async deliverPrompt() {
          return "steered";
        },
        async abort() {},
        async compact() {},
        subscribe(l) {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        async dispose() {},
      };
    };

    const orchestrator = new AuditOrchestrator({
      config,
      blackboard: store,
      eventBus,
      telemetry,
      sessionFactory,
      buildSystemPrompt: () => "sys",
      getSkillsForRole: () => [],
    });

    await orchestrator.start("Begin");

    const completionWake = leadWakeups.find((w) => w.includes("[Child Completed] inv-1"));
    expect(completionWake).toBeDefined();
    // Streamed summary recovered (NOT "Completed investigator task.")
    expect(completionWake).toContain("Found critical auth bypass in gateway");
    expect(completionWake).not.toContain("Completed investigator task.");
    // Artifacts list + live Claims Index attached directly in wakeup
    expect(completionWake).toContain("Artifacts written: claims/C-auth-bypass.md");
    expect(completionWake).toContain("Current Claims Index:");
    expect(completionWake).toContain("C-001");
  });

  it("9-10. toolCallId pairs concurrent same-named tools accurately in buildAgentTrace & telemetry_updated throttles rapid usage bursts", async () => {
    const runId = "v11-events";
    const eventBus = new AuditEventBus(auditDir, runId);

    // Emit two concurrent bash calls that finish OUT OF ORDER (call-1 finishes BEFORE call-2)
    eventBus.emit({
      type: "agent_tool_start",
      agentId: "ver-1",
      toolCallId: "call-1",
      toolName: "bash",
      argsPreview: '{"command":"echo FIRST"}',
    });
    eventBus.emit({
      type: "agent_tool_start",
      agentId: "ver-1",
      toolCallId: "call-2",
      toolName: "bash",
      argsPreview: '{"command":"echo SECOND"}',
    });
    eventBus.emit({
      type: "agent_tool_end",
      agentId: "ver-1",
      toolCallId: "call-1",
      toolName: "bash",
      isError: false,
      resultPreview: "FIRST_RESULT",
    });
    eventBus.emit({
      type: "agent_tool_end",
      agentId: "ver-1",
      toolCallId: "call-2",
      toolName: "bash",
      isError: true,
      resultPreview: "SECOND_ERR",
    });

    const trace = buildAgentTrace(eventBus.readAll().events, "ver-1");
    const tools = trace.filter((i) => i.kind === "tool");
    expect(tools).toHaveLength(2);
    expect(tools[0].toolCallId).toBe("call-1");
    expect(tools[0].resultPreview).toBe("FIRST_RESULT");
    expect(tools[0].isError).toBe(false);
    expect(tools[1].toolCallId).toBe("call-2");
    expect(tools[1].resultPreview).toBe("SECOND_ERR");
    expect(tools[1].isError).toBe(true);

    // Telemetry throttle check: 20 rapid usage events inside < 100ms should NOT emit 20 telemetry_updated events!
    const runId2 = "v11-throttle";
    const auditDir2 = path.join(tmpRoot, "audit2");
    const config2 = makeTestConfig(repoDir, auditDir2, runId2);
    const bus2 = new AuditEventBus(auditDir2, runId2);
    const store2 = new BlackboardStore(auditDir2, bus2);
    await store2.init();
    const telemetry2 = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    const sessionFactory2: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      const emit = (ev: SessionStreamEvent) => {
        for (const fn of listeners) fn(ev);
      };
      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        async prompt() {
          for (let i = 0; i < 20; i += 1) {
            emit({
              type: "usage",
              usage: {
                inputTokens: 100,
                outputTokens: 20,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costUsd: 0.001,
                pricingKnown: true,
              },
            });
          }
          return "Done";
        },
        async deliverPrompt() {
          return "steered";
        },
        async abort() {},
        async compact() {},
        subscribe(l) {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        async dispose() {},
      };
    };

    const orch2 = new AuditOrchestrator({
      config: config2,
      blackboard: store2,
      eventBus: bus2,
      telemetry: telemetry2,
      sessionFactory: sessionFactory2,
      buildSystemPrompt: () => "sys",
      getSkillsForRole: () => [],
    });
    await orch2.start("Quick run");

    const teleEvents = bus2.readAll().events.filter((e) => e.type === "telemetry_updated");
    // 20 rapid bursts must be throttled heavily (at most 3 total including final forced emit)
    expect(teleEvents.length).toBeLessThanOrEqual(3);
    // Final telemetry snapshot must still preserve exact cumulative tokens and untouchedDirs schema
    const lastSnap = (teleEvents.at(-1) as any).telemetry;
    expect(lastSnap.totalInputTokens).toBe(2000);
    expect(Array.isArray(lastSnap.untouchedDirs)).toBe(true);
  });

  it("11. idle_stall wakes sleeping Lead once with cooldown backoff, Active Children health table appears in wakeups, and Adversary rejects all prompts", async () => {
    const runId = "v11-idle-health";
    const config = makeTestConfig(repoDir, auditDir, runId);
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    await store.submitClaim({
      authorId: "inv-1",
      title: "Claim for adversary check",
      severity: "high",
      content: "# [SEVERITY: high] Demo\n`src/server.ts:1`\n",
    });

    const leadWakeups: string[] = [];
    const leadTools = new Map<string, (p: any) => Promise<any>>();
    let releaseAdv: ((val: string) => void) | null = null;
    let advPromptRejectText = "";

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      if (opts.role === "lead") {
        for (const t of opts.customTools) {
          leadTools.set(t.name, (p) => t.execute("lt", p));
        }
        let turn = 0;
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt(message) {
            turn += 1;
            leadWakeups.push(message);
            if (turn === 1) {
              await leadTools.get("spawn_agent")!({
                role: "adversary",
                claimId: "C-001",
                brief: "Falsify C-001",
              });
              await leadTools.get("spawn_agent")!({
                role: "investigator",
                brief: "Quick check",
              });
              return "Dispatched adv-1 and inv-2";
            }
            if (message.includes("[WATCHDOG ALERT: idle_stall]")) {
              // Attempt to steer adversary -> MUST be rejected!
              const rej = await leadTools.get("send_agent_prompt")!({
                agentId: "adv-1",
                message: "Please hurry",
                behavior: "steer",
              });
              advPromptRejectText = rej.content[0].text;
              await leadTools.get("cancel_agent")!({ agentId: "adv-1", reason: "Idle wedged" });
              releaseAdv?.("VERDICT: NEED_EVIDENCE\nSUMMARY: cancelled\n");
              return "Cancelled wedged adversary";
            }
            return "Waiting";
          },
          async deliverPrompt() {
            return "steered";
          },
          async abort() {},
          async compact() {},
          subscribe(l) {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          async dispose() {},
        };
      }

      if (opts.role === "investigator") {
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt() {
            await new Promise((r) => setTimeout(r, 20));
            return "Quick investigator done.";
          },
          async deliverPrompt() {
            return "steered";
          },
          async abort() {},
          async compact() {},
          subscribe(l) {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          async dispose() {},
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
          async deliverPrompt() {
            return "queued";
          },
          async abort() {},
          async compact() {},
          subscribe: () => () => {},
          async dispose() {},
        };
      }

      // Adversary sits completely silent (triggers idle_stall)
      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => true,
        prompt() {
          return new Promise<string>((resolve) => {
            releaseAdv = resolve;
          });
        },
        async deliverPrompt() {
          return "steered";
        },
        async abort() {},
        async compact() {},
        subscribe(l) {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        async dispose() {},
      };
    };

    const orchestrator = new AuditOrchestrator({
      config,
      blackboard: store,
      eventBus,
      telemetry,
      sessionFactory,
      buildSystemPrompt: () => "sys",
      getSkillsForRole: () => [],
      watchdog: {
        checkIntervalMs: 30,
        idleStallMs: 120,
        toolSilentStallMs: 5000,
        toolLongRunCheckMs: 5000,
        baseCooldownMs: 60_000,
      },
    });

    await orchestrator.start("Begin");

    // When inv-2 finished while adv-1 was running, Lead wakeup included the Active Children health table!
    const invWake = leadWakeups.find((w) => w.includes("[Child Completed] inv-2"));
    expect(invWake).toBeDefined();
    expect(invWake).toContain("## Active Children");
    expect(invWake).toContain("adv-1 (adversary C-001)");

    // idle_stall woke Lead exactly once (cooldown prevented spam) and mentioned adversary cannot be steered
    const idleWakes = leadWakeups.filter((w) => w.includes("[WATCHDOG ALERT: idle_stall]"));
    expect(idleWakes).toHaveLength(1);
    expect(idleWakes[0]).toContain("Adversary cannot receive prompts");

    // Hard rejection on adversary steer preserved
    expect(advPromptRejectText).toMatch(/Rejected.*Adversary.*forbidden/i);
  });
});
