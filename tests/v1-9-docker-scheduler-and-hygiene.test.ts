import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus } from "../src/blackboard/events.js";
import {
  BlackboardStore,
  derivePocPathFromCommand,
} from "../src/blackboard/store.js";
import {
  buildAuditConfig,
  createDefaultSavedConfig,
  inferModelFamily,
} from "../src/config.js";
import { generateAuditReport } from "../src/report.js";
import { DockerVerifierRuntime } from "../src/sandbox/docker.js";
import {
  AsyncSemaphore,
  HostDockerScheduler,
  SandboxInfraError,
  isSandboxInfraError,
} from "../src/sandbox/docker-scheduler.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import type { AgentSessionFactory, SessionStreamEvent } from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import type { AuditConfig } from "../src/types.js";

const execFileAsync = promisify(execFile);

async function isDockerAvailable(): Promise<boolean> {
  try {
    await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function pickLocalBaseImage(): Promise<string> {
  for (const candidate of ["node:22-slim", "python:3.12-slim", "alpine:3.20"]) {
    try {
      await execFileAsync("docker", ["image", "inspect", candidate], { timeout: 5000 });
      return candidate;
    } catch {
      // try next
    }
  }
  return "node:22-slim";
}

function makeTestConfig(repoPath: string, auditDir: string, runId: string): AuditConfig {
  const saved = createDefaultSavedConfig();
  return buildAuditConfig(
    {
      repoPath,
      auditDir,
      budgetUsd: 0,
      wallClockMinutes: 0,
      enableDynamicVerification: true,
    },
    saved,
    runId,
  );
}

describe("Flint V1.9 Host Docker Scheduler, Persistent Containers, Watchdog & Blackboard Hygiene", () => {
  let rootDir: string;
  let repoDir: string;
  let auditDir: string;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v19-"));
    repoDir = path.join(rootDir, "repo-sample");
    auditDir = path.join(rootDir, "audit");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.mkdir(auditDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "app.ts"), "export const ok = true;\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it("1. AsyncSemaphore & HostDockerScheduler serialize commits (max=1) and clean aborted waiters without leaking slots", async () => {
    const sem = new AsyncSemaphore(1);
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const p1 = sem.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push("p1-start");
      await firstGate;
      order.push("p1-end");
      active -= 1;
    });

    const ac2 = new AbortController();
    let waitedPos = 0;
    const p2 = sem
      .run(
        async () => {
          order.push("p2-should-not-run");
        },
        { signal: ac2.signal, onWaitStart: (pos) => (waitedPos = pos) },
      )
      .catch((e) => e);

    const p3 = sem.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push("p3-run");
      active -= 1;
    });

    expect(waitedPos).toBe(1);
    expect(sem.active).toBe(1);
    expect(sem.queued).toBe(2);

    // Abort waiter p2 while queued: must reject immediately and NOT leak a slot
    ac2.abort();
    const err2 = await p2;
    expect(err2).toBeInstanceOf(Error);
    expect((err2 as Error).message).toBe("aborted");
    expect(sem.queued).toBe(1);

    releaseFirst();
    await Promise.all([p1, p3]);
    expect(maxActive).toBe(1);
    expect(order).toEqual(["p1-start", "p1-end", "p3-run"]);
    expect(sem.active).toBe(0);
    expect(sem.queued).toBe(0);

    const scheduler = new HostDockerScheduler({ maxConcurrentCommits: 1, maxConcurrentPrepares: 2, maxConcurrentStarts: 4 });
    scheduler.recordStartLatency(6000);
    expect(scheduler.formatPressureSummary()).toContain("container_start_p50=6.0s");
    expect(isSandboxInfraError(new SandboxInfraError("container_start_timeout", "slow"))).toBe(true);
  });

  it("2. Real Docker: persistent container reuses container via docker exec, cleans timed-out process trees, allows stock image selection with 0 commits, fixes /work exec in replay, and leaks 0 containers/images", async () => {
    if (!(await isDockerAvailable())) return;
    const baseImage = await pickLocalBaseImage();
    const runId = `v19-persist-${Date.now()}`;
    const scheduler = new HostDockerScheduler({ maxConcurrentPrepares: 2, maxConcurrentCommits: 1, maxConcurrentStarts: 4 });
    const runtime = new DockerVerifierRuntime({
      runId,
      repoPath: repoDir,
      auditDir,
      defaultImage: baseImage,
      scheduler,
    });

    try {
      // A. Direct stock base-image selection without setupScript -> 0 commits, 0 log file!
      const stock = await runtime.prepareSnapshot({
        baseImage,
        claimId: "C-001",
      });
      expect(stock.snapshotImage).toBe(baseImage);
      expect(stock.cached).toBe(true);
      expect(stock.logPath).toBe("");

      // B. Two consecutive execVerifierCommand calls reuse the EXACT SAME persistent container (hostname identical, /tmp persists)
      const out1: string[] = [];
      const r1 = await runtime.execVerifierCommand({
        claimId: "C-001",
        command: "hostname && echo persist-marker > /tmp/p1 && cat /tmp/p1",
        timeoutSec: 15,
        onData: (b) => out1.push(b.toString("utf8")),
      });
      expect(r1.exitCode).toBe(0);

      const out2: string[] = [];
      const r2 = await runtime.execVerifierCommand({
        claimId: "C-001",
        command: "hostname && cat /tmp/p1",
        timeoutSec: 15,
        onData: (b) => out2.push(b.toString("utf8")),
      });
      expect(r2.exitCode).toBe(0);
      const host1 = out1.join("").trim().split(/\r?\n/)[0];
      const host2 = out2.join("").trim().split(/\r?\n/)[0];
      expect(host1).toBe(host2);
      expect(out2.join("")).toContain("persist-marker");

      // C. Command timeout honors 2s accurately and kills the container child cleanly without killing the persistent container
      const tStart = Date.now();
      await expect(
        runtime.execVerifierCommand({
          claimId: "C-001",
          command: "sleep 30",
          timeoutSec: 2,
        }),
      ).rejects.toThrow("timeout:2");
      expect(Date.now() - tStart).toBeLessThan(12_000);

      // Persistent container still healthy immediately after timed-out exec cleanup
      const out3: string[] = [];
      const r3 = await runtime.execVerifierCommand({
        claimId: "C-001",
        command: "echo still-healthy",
        timeoutSec: 10,
        onData: (b) => out3.push(b.toString("utf8")),
      });
      expect(r3.exitCode).toBe(0);
      expect(out3.join("")).toContain("still-healthy");

      // D. Clean-room Deterministic Replay executes an executable binary/script written into `/work` (proves `--tmpfs /work:rw,exec` fixed `noexec`!)
      const claimDir = path.join(auditDir, "verified", "C-001");
      await fs.mkdir(claimDir, { recursive: true });
      const pocScript = [
        "#!/bin/sh",
        "set -eu",
        "cat <<'EOF' > /work/run_bin.sh",
        "#!/bin/sh",
        "echo WORK_EXEC_OK",
        "EOF",
        "chmod +x /work/run_bin.sh",
        "/work/run_bin.sh",
      ].join("\n");
      await fs.writeFile(path.join(claimDir, "poc.sh"), pocScript, { mode: 0o755 });

      const selfCheck = await runtime.runDeterministicReplay({
        claimId: "C-001",
        pocRelPath: "verified/C-001/poc.sh",
        command: "/bin/sh /audit/verified/C-001/poc.sh",
        timeoutSec: 45,
        mode: "self_check",
      });
      expect(selfCheck.passed).toBe(true);
      expect(selfCheck.stdout).toContain("WORK_EXEC_OK");

      // Final replay #1 & #2: second replay archives first replay.log to replay.prev-1.log losslessly
      const final1 = await runtime.runDeterministicReplay({
        claimId: "C-001",
        pocRelPath: "verified/C-001/poc.sh",
        command: "/bin/sh /audit/verified/C-001/poc.sh",
        mode: "final_gate",
      });
      expect(final1.passed).toBe(true);
      const final2 = await runtime.runDeterministicReplay({
        claimId: "C-001",
        pocRelPath: "verified/C-001/poc.sh",
        command: "/bin/sh /audit/verified/C-001/poc.sh",
        mode: "final_gate",
      });
      expect(final2.passed).toBe(true);
      const archived = await fs.readFile(path.join(claimDir, "replay.prev-1.log"), "utf8");
      expect(archived).toContain("WORK_EXEC_OK");

      // E. releaseClaimContainer removes the claim's persistent container immediately
      await runtime.releaseClaimContainer("C-001");
    } finally {
      await runtime.cleanup();
    }

    const { stdout: remContainers } = await execFileAsync("docker", [
      "ps",
      "-aq",
      "--filter",
      `label=flint.run_id=${runId}`,
    ]);
    expect(remContainers.trim()).toBe("");
  }, 90_000);

  it("3. Real Docker 4-Run Concurrent Stress Test: 3 concurrent prepare+commit runs + 1 zero-prepare control run complete with 0 false timeouts and 0 leftover containers/images", async () => {
    if (!(await isDockerAvailable())) return;
    const baseImage = await pickLocalBaseImage();
    const sharedScheduler = new HostDockerScheduler({
      maxConcurrentPrepares: 2,
      maxConcurrentCommits: 1,
      maxConcurrentStarts: 4,
    });
    const ts = Date.now();
    const runIds = [0, 1, 2, 3].map((i) => `v19-stress-${ts}-${i}`);
    const runtimes: DockerVerifierRuntime[] = [];

    for (let i = 0; i < 4; i += 1) {
      const rAudit = path.join(rootDir, `stress-audit-${i}`);
      await fs.mkdir(rAudit, { recursive: true });
      runtimes.push(
        new DockerVerifierRuntime({
          runId: runIds[i],
          repoPath: repoDir,
          auditDir: rAudit,
          defaultImage: baseImage,
          scheduler: sharedScheduler,
        }),
      );
    }

    try {
      // Runs 0, 1, 2 run distinct `sandbox_prepare` builds (forcing 3 simultaneous setup+commit calls across runs!)
      const prepPromises = [0, 1, 2].map((i) =>
        runtimes[i].prepareSnapshot({
          baseImage,
          setupScript: `echo build-${i} > /opt/flint/marker-${i}.txt`,
          claimId: `C-00${i + 1}`,
        }),
      );

      // Run 3 (zero-prepare control, mirroring `5099`) runs 6 sequential fast `bash` commands concurrently with the 3 builds!
      const controlPromise = (async () => {
        for (let k = 0; k < 6; k += 1) {
          const out: string[] = [];
          const res = await runtimes[3].execVerifierCommand({
            claimId: "C-001",
            command: `echo control-step-${k}`,
            timeoutSec: 10,
            onData: (b) => out.push(b.toString("utf8")),
          });
          expect(res.exitCode).toBe(0);
          expect(out.join("")).toContain(`control-step-${k}`);
        }
      })();

      const [prepResults] = await Promise.all([Promise.all(prepPromises), controlPromise]);
      for (let i = 0; i < 3; i += 1) {
        expect(prepResults[i].snapshotImage).toContain("flint-snap-");
        const out: string[] = [];
        const verifyRes = await runtimes[i].execVerifierCommand({
          claimId: `C-00${i + 1}`,
          command: `cat /opt/flint/marker-${i}.txt`,
          timeoutSec: 10,
          onData: (b) => out.push(b.toString("utf8")),
        });
        expect(verifyRes.exitCode).toBe(0);
        expect(out.join("")).toContain(`build-${i}`);
      }
    } finally {
      await Promise.all(runtimes.map((rt) => rt.cleanup()));
    }

    for (const rid of runIds) {
      const { stdout: remC } = await execFileAsync("docker", ["ps", "-aq", "--filter", `label=flint.run_id=${rid}`]);
      const { stdout: remI } = await execFileAsync("docker", ["images", "-q", "--filter", `label=flint.run_id=${rid}`]);
      expect(remC.trim()).toBe("");
      expect(remI.trim()).toBe("");
    }
  }, 120_000);

  it("4. .v2 resolves slug & .md RESUBMIT_OF to canonical C-xxx, enforces ^C-\\d+$ ID invariant, supports WITHDRAWN, derives POC_PATH, archives verification.md, fixes inferModelFamily & REPORT.md zero host-path leak", async () => {
    const eventBus = new AuditEventBus(auditDir, "v19-blackboard-hygiene");
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();

    // 1. Seed 3 slug-named v1 claims (C-001, C-002, C-003)
    await fs.writeFile(
      path.join(auditDir, "claims/C-host-link-scope-bypass.md"),
      "# [SEVERITY: high] Host link scope bypass\n`src/app.ts:1`\n",
      "utf8",
    );
    const c1 = await store.indexExternalClaimWrite("claims/C-host-link-scope-bypass.md", "inv-1", "openai");
    expect(c1.id).toBe("C-001");

    await fs.writeFile(
      path.join(auditDir, "claims/C-mcp-pending-approval-exhaustion.md"),
      "# [SEVERITY: medium] MCP approval exhaustion\n`src/app.ts:1`\n",
      "utf8",
    );
    const c2 = await store.indexExternalClaimWrite("claims/C-mcp-pending-approval-exhaustion.md", "inv-1", "openai");
    expect(c2.id).toBe("C-002");

    await fs.writeFile(
      path.join(auditDir, "claims/C-webdav-escape.md"),
      "# [SEVERITY: high] WebDAV escape\n`src/app.ts:1`\n",
      "utf8",
    );
    const c3 = await store.indexExternalClaimWrite("claims/C-webdav-escape.md", "inv-1", "openai");
    expect(c3.id).toBe("C-003");

    // 2. Resubmit using slug (`RESUBMIT_OF: C-host-link-scope-bypass`) -> upgrades C-001 to v2!
    await fs.writeFile(
      path.join(auditDir, "claims/C-host-link-scope-bypass.v2.md"),
      "RESUBMIT_OF: C-host-link-scope-bypass\n# [SEVERITY: high] Host link scope bypass (v2)\n`src/app.ts:1`\n",
      "utf8",
    );
    const c1v2 = await store.indexExternalClaimWrite("claims/C-host-link-scope-bypass.v2.md", "inv-2", "openai");
    expect(c1v2.id).toBe("C-001");
    expect(c1v2.version).toBe(2);

    // 3. Resubmit using `.md` suffix (`RESUBMIT_OF: C-mcp-pending-approval-exhaustion.md`) -> upgrades C-002 to v2!
    await fs.writeFile(
      path.join(auditDir, "claims/C-mcp-pending-approval-exhaustion.v2.md"),
      "RESUBMIT_OF: C-mcp-pending-approval-exhaustion.md\n# [SEVERITY: medium] MCP approval exhaustion (v2)\n`src/app.ts:1`\n",
      "utf8",
    );
    const c2v2 = await store.indexExternalClaimWrite("claims/C-mcp-pending-approval-exhaustion.v2.md", "inv-2", "openai");
    expect(c2v2.id).toBe("C-002");
    expect(c2v2.version).toBe(2);

    // 4. Withdrawal `.v2.md` (`# WITHDRAWN: ...`) -> marks C-003 rejected with withdrawnReason!
    await fs.writeFile(
      path.join(auditDir, "claims/C-webdav-escape.v2.md"),
      "RESUBMIT_OF: C-webdav-escape\n# WITHDRAWN: Not reachable through HTTP handler\n",
      "utf8",
    );
    const c3Withdrawn = await store.indexExternalClaimWrite("claims/C-webdav-escape.v2.md", "inv-2", "openai");
    expect(c3Withdrawn.id).toBe("C-003");
    expect(c3Withdrawn.status).toBe("rejected");
    expect(c3Withdrawn.withdrawnReason).toContain("Not reachable");

    // 5. Unknown slug RESUBMIT_OF must NEVER pollute ClaimRecord.id (allocates canonical C-004!)
    await fs.writeFile(
      path.join(auditDir, "claims/C-unmatched-slug.v2.md"),
      "RESUBMIT_OF: C-nonexistent-slug.md\n# [SEVERITY: low] Fresh claim\n`src/app.ts:1`\n",
      "utf8",
    );
    const c4 = await store.indexExternalClaimWrite("claims/C-unmatched-slug.v2.md", "inv-3", "openai");
    expect(c4.id).toBe("C-004");

    // Reopen store -> verify reconcileClaims keeps exact 4 canonical claims (0 phantom resurrections!)
    const reopened = new BlackboardStore(auditDir, eventBus);
    await reopened.init();
    const allClaims = await reopened.listClaims(false);
    expect(allClaims.map((c) => `${c.id}:v${c.version}:${c.status}`)).toEqual([
      "C-001:v2:pending",
      "C-002:v2:pending",
      "C-003:v1:rejected",
      "C-004:v1:pending",
    ]);

    // 6. POC_PATH derivation fallback
    expect(derivePocPathFromCommand("python3 /audit/verified/C-001/poc.py --flag", "C-001")).toBe("verified/C-001/poc.py");
    expect(derivePocPathFromCommand("bash verified/C-002/run_poc.sh", "C-002")).toBe("verified/C-002/run_poc.sh");
    expect(derivePocPathFromCommand("python3 /tmp/other.py", "C-001")).toBeUndefined();

    // 7. Lossless verification.md archival on re-verification
    await reopened.recordVerificationResult({
      claimId: "C-001",
      verdict: "ENV_BLOCKED",
      blockReason: "infra",
      agentId: "ver-1",
      model: "test",
      tier: "L1",
      summary: "Docker start timeout",
      reportMarkdown: "VERDICT: ENV_BLOCKED\nSUMMARY: First attempt\n",
    });
    await reopened.recordVerificationResult({
      claimId: "C-001",
      verdict: "ENV_BLOCKED",
      blockReason: "target",
      agentId: "ver-2",
      model: "test",
      tier: "L2",
      summary: "Missing proprietary driver",
      reportMarkdown: "VERDICT: ENV_BLOCKED\nSUMMARY: Second attempt\n",
    });
    const prevVer = await fs.readFile(path.join(auditDir, "verified/C-001/verification.prev-1.md"), "utf8");
    expect(prevVer).toContain("First attempt");

    // Record infra-blocked on C-002 so REPORT.md shows both infra and target ENV_BLOCKED cleanly
    await reopened.recordVerificationResult({
      claimId: "C-002",
      verdict: "ENV_BLOCKED",
      blockReason: "infra",
      agentId: "ver-3",
      model: "test",
      tier: "L1",
      summary: "Container startup timeout",
      reportMarkdown: "VERDICT: ENV_BLOCKED\nSUMMARY: Container startup timeout\n",
    });

    // 8. inferModelFamily fixes openai-compatible misclassification
    expect(inferModelFamily({ provider: "openai-compatible", model: "deepseek-r1" })).toBe("deepseek");
    expect(inferModelFamily({ provider: "openai-compatible", model: "glm-4.5" })).toBe("glm");
    expect(inferModelFamily({ provider: "openai-compatible", model: "qwen3-coder-plus" })).toBe("qwen");
    expect(inferModelFamily({ provider: "openai-compatible", model: "claude-opus-4" })).toBe("anthropic");
    expect(inferModelFamily({ provider: "openai-compatible", model: "step-5" })).toBe("stepfun");
    expect(inferModelFamily({ provider: "openai", model: "o3" })).toBe("openai");
    expect(inferModelFamily({ provider: "openai-compatible", model: "custom-foo1-model" })).toBe("openai-compatible");

    // 9. REPORT.md leaks ZERO host repo paths, distinguishes INFRA vs TARGET ENV_BLOCKED, and renders withdrawal honestly
    const claimsFinal = await reopened.listClaims(true);
    const snap = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 }).getSnapshot({
      activeAgents: 0,
      queuedAgents: 0,
      factsCount: 0,
      claims: claimsFinal,
      sameFamilyWarning: false,
    });
    const report = generateAuditReport({
      config: makeTestConfig(repoDir, auditDir, "v19-report"),
      telemetry: snap,
      facts: [],
      claims: claimsFinal,
      leadSummary: "Done.",
    });
    expect(report).not.toContain(rootDir);
    expect(report).toContain("`repo-sample`");
    expect(report).toContain("`ENV_BLOCKED (INFRA)`");
    expect(report).toContain("验证基础设施受阻待重跑项");
    expect(report).toContain("调查员主动撤回");
  });

  it("5. Watchdog never fires false idle_stall during finalizeVerifier deterministic_replay, infraFailure keeps claim passed (not ENV_BLOCKED), and prepare failure_loop does not repeat alerts on normal reads", async () => {
    const config = makeTestConfig(repoDir, auditDir, "v19-watchdog-replay");
    const eventBus = new AuditEventBus(auditDir, config.runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    const c1 = await store.submitClaim({
      authorId: "inv-0",
      title: "Claim with infra-failed replay",
      severity: "high",
      content: "# [SEVERITY: high] Infra replay test\n`src/app.ts:1`\n",
    });
    await store.recordAdversaryResult({
      claimId: c1.id,
      claimVersion: 1,
      verdict: "PASS",
      agentId: "adv-0",
      model: "test",
      family: "anthropic",
      heterogeneous: true,
      sameFamilyWarning: false,
      summary: "Reachable",
      counterEvidenceAnchors: [],
      reportMarkdown: "VERDICT: PASS\nSUMMARY: Reachable\n",
    });

    const watchdogEvents: Array<{ reason: string; detail: string }> = [];
    eventBus.subscribe((ev) => {
      if (ev.type === "watchdog_alert") {
        watchdogEvents.push({ reason: ev.reason, detail: ev.detail });
      }
    });

    let releaseReplay!: () => void;
    const replayGate = new Promise<void>((r) => {
      releaseReplay = r;
    });
    let replayCalled = false;
    let releasedClaimContainer = "";

    const fakeRuntime = {
      prepareSnapshot: async () => {
        throw new Error("prepare failed");
      },
      getPreparedSnapshot: () => undefined,
      getHostPressureSummary: () => "commits=1/1 (+2 queued), container_start_p50=12.0s (max 18.0s)",
      releaseClaimContainer: async (cid: string) => {
        releasedClaimContainer = cid;
      },
      runDeterministicReplay: async () => {
        replayCalled = true;
        // Hold replay past `idleStallMs` (80ms) to prove Watchdog sees `deterministic_replay` and does NOT fire idle_stall!
        await replayGate;
        return {
          passed: false,
          exitCode: -1,
          stdout: "",
          stderr: "[Flint Sandbox Infra: container_start_timeout] slow",
          logPath: "verified/C-001/replay.log",
          durationMs: 120,
          infraFailure: true,
        };
      },
      cleanup: async () => {},
    };

    const leadTools = new Map<string, (p: any) => Promise<any>>();
    let leadTurn = 0;
    const leadWakeups: string[] = [];

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      const emit = (ev: SessionStreamEvent) => {
        for (const fn of listeners) fn(ev);
      };

      if (opts.role === "lead") {
        for (const t of opts.customTools) {
          leadTools.set(t.name, (p) => t.execute("call", p, new AbortController().signal));
        }
        return {
          agentId: "lead",
          role: "lead",
          modelSpec: opts.model,
          isStreaming: () => false,
          subscribe: (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          async prompt(msg: string) {
            leadTurn += 1;
            leadWakeups.push(msg);
            if (leadTurn === 1) {
              await leadTools.get("spawn_agent")!({
                role: "verifier",
                title: "Verify C-001",
                brief: "Verify C-001",
                claimId: c1.id,
              });
              return "Dispatched verifier.";
            }
            return "Done.";
          },
          deliverPrompt: async () => "queued" as const,
          abort: async () => {},
          compact: async () => {},
          dispose: async () => {},
        };
      }

      // Verifier: simulate 2 prepare failures + 2 normal successful reads (must NOT re-fire failure_loop!),
      // then return CONFIRMED with omitted POC_PATH (derived from POC_COMMAND!) so final replay runs.
      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        subscribe: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        async prompt() {
          for (let i = 1; i <= 2; i += 1) {
            emit({ type: "tool_start", toolCallId: `p${i}`, toolName: "sandbox_prepare", argsPreview: "{}" });
            emit({ type: "tool_end", toolCallId: `p${i}`, toolName: "sandbox_prepare", isError: true, resultPreview: "failed" });
          }
          // Normal successful reads must NOT cause the same prepare failure count (2) to re-alert!
          for (let j = 1; j <= 2; j += 1) {
            emit({ type: "tool_start", toolCallId: `r${j}`, toolName: "read", argsPreview: "{}" });
            emit({ type: "tool_end", toolCallId: `r${j}`, toolName: "read", isError: false, resultPreview: "ok" });
            await new Promise((r) => setTimeout(r, 40));
          }

          // Release replay after 160ms (> 2x idleStallMs=80ms)
          setTimeout(() => releaseReplay(), 160);

          // Deliberately omit `POC_PATH:` to test `derivePocPathFromCommand` fallback!
          return [
            "VERDICT: CONFIRMED",
            "TIER: L1",
            "POC_COMMAND: python3 /audit/verified/C-001/poc.py",
            "SUMMARY: Exploited C-001.",
          ].join("\n");
        },
        deliverPrompt: async () => "queued" as const,
        abort: async () => {},
        compact: async () => {},
        dispose: async () => {},
      };
    };

    const orchestrator = new AuditOrchestrator({
      config,
      blackboard: store,
      eventBus,
      telemetry,
      sessionFactory,
      sandboxRuntime: fakeRuntime,
      buildSystemPrompt: () => "system",
      getSkillsForRole: () => [],
      watchdog: {
        checkIntervalMs: 25,
        idleStallMs: 80,
        toolSilentStallMs: 80,
        toolLongRunCheckMs: 5000,
        baseCooldownMs: 20,
      },
    });

    await orchestrator.start();

    expect(replayCalled).toBe(true);
    expect(releasedClaimContainer).toBe("C-001");

    // 1. ZERO false `idle_stall` alerts even though replay held 160ms (> 80ms idleStallMs)!
    expect(watchdogEvents.filter((e) => e.reason === "idle_stall")).toHaveLength(0);

    // 2. `sandbox_prepare` failure_loop fired ONCE (not repeated after the 2 normal reads!)
    const prepAlerts = watchdogEvents.filter((e) => e.reason === "failure_loop" && e.detail.includes("sandbox_prepare"));
    expect(prepAlerts).toHaveLength(1);

    // 3. Infra replay failure did NOT overwrite C-001 into ENV_BLOCKED — claim stays `passed` for retry!
    const updated = await store.getClaim("C-001", false);
    expect(updated?.status).toBe("passed");
    expect(leadWakeups.some((w) => w.includes("Verifier Infra Failure for C-001"))).toBe(true);
  });
});
