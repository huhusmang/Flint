import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AuditEventBus,
  safeAtomicWriteAuditFileSync,
} from "../src/blackboard/events.js";
import {
  BlackboardStore,
  parseAdversaryReport,
  parseVerificationReport,
} from "../src/blackboard/store.js";
import { finalizeClaimVerification } from "../src/blackboard/verification-finalize.js";
import {
  buildAuditConfig,
  createDefaultSavedConfig,
  inferModelFamily,
} from "../src/config.js";
import type { IFlintRunner, VerifierSandboxRuntime } from "../src/core-interfaces.js";
import { generateAuditReport } from "../src/report.js";
import { FlintRunner } from "../src/runner.js";
import {
  DockerVerifierRuntime,
  stripUnquotedShellComments,
} from "../src/sandbox/docker.js";
import {
  HostDockerScheduler,
  reclaimOrphanedFlintContainers,
} from "../src/sandbox/docker-scheduler.js";
import { createFlintOperations } from "../src/sandbox/operations.js";
import { StaticSandboxRunner } from "../src/sandbox/static.js";
import { RunManager, RunManagerError } from "../src/server/run-manager.js";
import type { AgentSession, AgentSessionFactory } from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import type { AuditConfig, FlintEvent } from "../src/types.js";
import { inferModelFamily as webInferModelFamily } from "../web/src/lib/family.js";
import {
  applyBackfillEvents,
  applyLiveStreamEvent,
  type EventStreamSlice,
} from "../web/src/lib/stream-reducer.js";
import { HAS_BWRAP, HAS_DOCKER, pickLocalBaseImageSync } from "./helpers/docker-probe.js";

const execFileAsync = promisify(execFile);

function makeFakeSessionFactory(
  handler: (opts: Parameters<AgentSessionFactory>[0], prompt: string) => Promise<string>,
): AgentSessionFactory {
  return async (opts) => {
    const session: AgentSession = {
      agentId: opts.agentId,
      role: opts.role,
      subscribe: () => () => {},
      prompt: async (text) => handler(opts, text),
      steer: async () => {},
      followUp: async () => {},
      abort: async () => {},
      isStreaming: () => false,
      getLastAssistantText: () => "",
      getContextUsageRatio: () => 0,
      dispose: async () => {},
    };
    return session;
  };
}

describe("Flint V1.10 Security Boundaries, Sandbox Leases, Single-Source State & UI Fidelity", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v110-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.mkdir(auditDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "app.ts"), "export const v = 'flint-v110';\n", "utf8");
    await fs.writeFile(path.join(repoDir, "-dash-file.txt"), "dash-ok\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it.skipIf(!HAS_BWRAP)(
    "1. P0-1 Real bwrap: PID 1 (/proc/1/environ) leaks ZERO host environment secrets",
    async () => {
      const canaryName = "FLINT_TEST_PID1_CANARY_KEY";
      const canaryVal = "sk-flint-ultra-secret-canary-987654321";
      process.env[canaryName] = canaryVal;

      try {
        const runner = new StaticSandboxRunner({
          role: "investigator",
          repoPath: repoDir,
          auditDir,
          hideNotesDir: false,
          allowFactWrite: true,
          allowClaimWrite: true,
          allowVerifiedWrite: false,
          preferredMode: "bwrap",
        });

        const chunks: Buffer[] = [];
        const { exitCode } = await runner.exec({
          command:
            'echo "---PID1---" && tr "\\0" "\\n" < /proc/1/environ && echo "---SELF---" && env',
          cwd: repoDir,
          onData: (c) => chunks.push(c),
        });
        expect(exitCode).toBe(0);
        const output = Buffer.concat(chunks).toString("utf8");
        expect(output).toContain("---PID1---");
        expect(output).toContain("---SELF---");
        expect(output).not.toContain(canaryName);
        expect(output).not.toContain(canaryVal);
      } finally {
        delete process.env[canaryName];
      }
    },
  );

  it("2. P0-2 Symlink-proof atomic audit writes: dangling & existing symlinks in verified/<C>/ cannot create or overwrite host files", async () => {
    const store = new BlackboardStore(auditDir);
    await store.init();

    const claim = await store.submitClaim({
      authorId: "inv-1",
      title: "Symlink test vulnerability",
      severity: "high",
      content: "# Claim\nANCHOR: src/app.ts:1\n",
    });

    const verifiedClaimDir = path.join(auditDir, "verified", claim.id);
    await fs.mkdir(verifiedClaimDir, { recursive: true });

    const hostNonExistentReplay = path.join(tmpRoot, "host-pwned-replay.txt");
    const hostNonExistentVer = path.join(tmpRoot, "host-pwned-verification.txt");
    const hostExistingVerdict = path.join(tmpRoot, "host-existing-verdict.txt");
    await fs.writeFile(hostExistingVerdict, "ORIGINAL_HOST_CONTENT", "utf8");

    // Hostile container leaves dangling symlinks & symlink to existing host file inside writable verified/<C>/
    await fs.symlink(hostNonExistentReplay, path.join(verifiedClaimDir, "replay.log"));
    await fs.symlink(hostNonExistentVer, path.join(verifiedClaimDir, "verification.md"));
    await fs.symlink(hostExistingVerdict, path.join(verifiedClaimDir, "verdict.md"));

    // (a) Direct safeAtomicWriteAuditFileSync on dangling replay.log symlink
    safeAtomicWriteAuditFileSync(auditDir, `verified/${claim.id}/replay.log`, "SAFE_REPLAY_LOG\n", {
      archivePrevious: true,
    });
    await expect(fs.access(hostNonExistentReplay)).rejects.toThrow();
    const replayLstat = await fs.lstat(path.join(verifiedClaimDir, "replay.log"));
    expect(replayLstat.isSymbolicLink()).toBe(false);
    expect(replayLstat.isFile()).toBe(true);
    expect(await fs.readFile(path.join(verifiedClaimDir, "replay.log"), "utf8")).toBe(
      "SAFE_REPLAY_LOG\n",
    );

    // (b) recordVerificationResult with hostile verification.md & verdict.md symlinks must NOT write host files or crash
    const rec = await store.recordVerificationResult({
      claimId: claim.id,
      verdict: "ENV_BLOCKED",
      blockReason: "harness",
      agentId: "ver-1",
      model: "test-model",
      tier: "L1",
      replayPassed: false,
      replayExitCode: 1,
      summary: "Replay failed safely",
      reportMarkdown: "VERDICT: CONFIRMED\nSUMMARY: Claimed confirmed\n",
    });
    expect(rec.verdict).toBe("ENV_BLOCKED");
    await expect(fs.access(hostNonExistentVer)).rejects.toThrow();
    expect(await fs.readFile(hostExistingVerdict, "utf8")).toBe("ORIGINAL_HOST_CONTENT");
    const verLstat = await fs.lstat(path.join(verifiedClaimDir, "verification.md"));
    expect(verLstat.isSymbolicLink()).toBe(false);
  });

  it("3. Shell comment stripping blocks `true # poc.sh` while preserving quoted `#` arguments", () => {
    expect(stripUnquotedShellComments("true # /audit/verified/C-001/poc.sh")).toBe("true");
    expect(stripUnquotedShellComments("true # /audit/verified/C-001/poc.sh")).not.toContain("poc.sh");
    expect(
      stripUnquotedShellComments('python3 /audit/verified/C-001/poc.py --tag "#1" # trailing note'),
    ).toBe('python3 /audit/verified/C-001/poc.py --tag "#1"');
    expect(
      stripUnquotedShellComments("bash /audit/verified/C-001/poc.sh 'arg#with#hash'"),
    ).toContain("poc.sh");
  });

  it.skipIf(!HAS_DOCKER)(
    "4. Real Docker: agentId lease isolation prevents ver-1 killing ver-2, comment-bypass replay rejected, scopeToOwnResources isolates cleanup, and dead-PID orphan GC sweeps leaked running containers",
    async () => {
      const baseImage = pickLocalBaseImageSync();
      const runId = `v110-lease-${Date.now()}`;
      const scheduler = new HostDockerScheduler({
        maxConcurrentPrepares: 2,
        maxConcurrentCommits: 1,
        maxConcurrentStarts: 4,
      });

      const runtimeA = new DockerVerifierRuntime({
        runId,
        repoPath: repoDir,
        auditDir,
        defaultImage: baseImage,
        scheduler,
      });
      const runtimeB = new DockerVerifierRuntime({
        runId,
        repoPath: repoDir,
        auditDir,
        defaultImage: baseImage,
        scheduler,
        scopeToOwnResources: true,
      });

      let fakeDeadContainerName = "";
      try {
        // (a) Two leases for the SAME claimId C-001 with distinct agentIds
        const out1: string[] = [];
        const r1 = await runtimeA.execVerifierCommand({
          claimId: "C-001",
          agentId: "ver-1",
          command: "hostname && echo v1 > /tmp/who",
          timeoutSec: 20,
          onData: (b) => out1.push(b.toString("utf8")),
        });
        expect(r1.exitCode).toBe(0);

        const out2: string[] = [];
        const r2 = await runtimeA.execVerifierCommand({
          claimId: "C-001",
          agentId: "ver-2",
          command: "hostname && echo v2-alive > /tmp/who",
          timeoutSec: 20,
          onData: (b) => out2.push(b.toString("utf8")),
        });
        expect(r2.exitCode).toBe(0);
        const host1 = out1.join("").trim().split(/\r?\n/)[0];
        const host2 = out2.join("").trim().split(/\r?\n/)[0];
        expect(host1).not.toBe(host2);

        // Releasing ver-1 MUST NOT destroy ver-2's container!
        await runtimeA.releaseClaimContainer("C-001", "ver-1");
        const out2Check: string[] = [];
        const r2Check = await runtimeA.execVerifierCommand({
          claimId: "C-001",
          agentId: "ver-2",
          command: "hostname && cat /tmp/who",
          timeoutSec: 20,
          onData: (b) => out2Check.push(b.toString("utf8")),
        });
        expect(r2Check.exitCode).toBe(0);
        expect(out2Check.join("")).toContain(host2);
        expect(out2Check.join("")).toContain("v2-alive");

        // (b) scopeToOwnResources runtimeB sharing the same runId must NOT kill runtimeA's ver-2 container on cleanup()
        await runtimeB.execVerifierCommand({
          claimId: "C-002",
          agentId: "ver-ondemand-b",
          command: "echo scoped-ok",
          timeoutSec: 20,
        });
        await runtimeB.cleanup();

        const out2AfterB: string[] = [];
        const r2AfterB = await runtimeA.execVerifierCommand({
          claimId: "C-001",
          agentId: "ver-2",
          command: "cat /tmp/who",
          timeoutSec: 20,
          onData: (b) => out2AfterB.push(b.toString("utf8")),
        });
        expect(r2AfterB.exitCode).toBe(0);
        expect(out2AfterB.join("")).toContain("v2-alive");

        // (c) Comment-bypass `true # poc.sh` is rejected by deterministic replay gate
        const claimDir = path.join(auditDir, "verified", "C-001");
        await fs.mkdir(claimDir, { recursive: true });
        await fs.writeFile(path.join(claimDir, "poc.sh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

        const bypassAttempt = await runtimeA.runDeterministicReplay({
          claimId: "C-001",
          pocRelPath: "verified/C-001/poc.sh",
          command: "true # /audit/verified/C-001/poc.sh",
          mode: "final_gate",
        });
        expect(bypassAttempt.passed).toBe(false);
        expect(bypassAttempt.stderr).toContain("POC_COMMAND must execute the PoC artifact");

        // (d) Dead-PID orphan GC sweeps leaked `running` keepalive containers while protecting live process.pid containers
        fakeDeadContainerName = `flint-deadpid-${Date.now()}`;
        await execFileAsync("docker", [
          "run",
          "-d",
          "--name",
          fakeDeadContainerName,
          "--label",
          "flint.managed=true",
          "--label",
          `flint.run_id=dead-run-${Date.now()}`,
          "--label",
          "flint.owner_pid=999999999",
          "--network=none",
          baseImage,
          "/bin/sh",
          "-c",
          "while :; do sleep 60; done",
        ]);

        const swept = await reclaimOrphanedFlintContainers({
          includeLegacyCreated: false,
        });
        expect(swept.removed).toBeGreaterThanOrEqual(1);
        expect(swept.failed).toBe(0);
        // Dead-PID keepalive container must be physically gone!
        await expect(
          execFileAsync("docker", ["inspect", "--format", "{{.Id}}", fakeDeadContainerName]),
        ).rejects.toThrow();
        // Live runtimeA container owned by current process.pid MUST remain intact!
        const { stdout: liveStillRunning } = await execFileAsync("docker", [
          "ps",
          "-q",
          "--filter",
          `label=flint.run_id=${runId}`,
        ]);
        expect(liveStillRunning.trim()).not.toBe("");
        fakeDeadContainerName = "";
      } finally {
        if (fakeDeadContainerName) {
          await execFileAsync("docker", ["rm", "-f", fakeDeadContainerName]).catch(() => {});
        }
        await runtimeB.cleanup().catch(() => {});
        await runtimeA.cleanup().catch(() => {});
      }

      const { stdout: remaining } = await execFileAsync("docker", [
        "ps",
        "-aq",
        "--filter",
        `label=flint.run_id=${runId}`,
      ]);
      expect(remaining.trim()).toBe("");
    },
    90_000,
  );

  it("5. Claim state single source of truth, confirmed immutability, stale verifier version guard, strict verdict parser, PROOF_MODE & lease-before-replay ordering", async () => {
    const eventBus = new AuditEventBus(auditDir, "v110-state");
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();

    // (a) C-001-xss.md on empty board allocates C-001 (NOT C-002)
    await fs.writeFile(
      path.join(auditDir, "claims", "C-001-xss.md"),
      "# Stored XSS\nSEVERITY: high\nANCHOR: src/app.ts:1\n",
      "utf8",
    );
    const c1 = await store.indexExternalClaimWrite("claims/C-001-xss.md", "inv-1", "anthropic");
    expect(c1.id).toBe("C-001");
    expect(c1.version).toBe(1);

    // Confirm C-001 via shared finalizeClaimVerification + verify releaseClaimContainer runs BEFORE replay!
    const callOrder: string[] = [];
    const mockRuntime: VerifierSandboxRuntime = {
      prepareSnapshot: async () => {
        throw new Error("unused");
      },
      runDeterministicReplay: async (opts) => {
        callOrder.push(`replay:${opts.claimId}`);
        return {
          passed: true,
          exitCode: 0,
          stdout: "EXPLOIT_OK\n",
          stderr: "",
          logPath: `verified/${opts.claimId}/replay.log`,
          pocSha256: "a".repeat(64),
          pocBytes: 42,
          replayLogSha256: "b".repeat(64),
        };
      },
      releaseClaimContainer: async (claimId, agentId) => {
        callOrder.push(`release:${claimId}:${agentId ?? ""}`);
      },
      cleanup: async () => {},
    };

    const fin1 = await finalizeClaimVerification({
      blackboard: store,
      eventBus,
      sandboxRuntime: mockRuntime,
      claimId: "C-001",
      expectedClaimVersion: 1,
      agentId: "ver-1",
      model: "claude-opus-4",
      rawText: [
        "VERDICT: CONFIRMED",
        "TIER: L1",
        "PROOF_MODE: real_service",
        "POC_PATH: verified/C-001/poc.sh",
        "POC_COMMAND: sh /audit/verified/C-001/poc.sh",
        "SUMMARY: Exploited live HTTP service.",
      ].join("\n"),
    });
    expect(fin1.kind).toBe("recorded");
    expect(callOrder).toEqual(["release:C-001:ver-1", "replay:C-001"]);
    if (fin1.kind === "recorded") {
      expect(fin1.record.verdict).toBe("CONFIRMED");
      expect(fin1.record.proofMode).toBe("real_service");
    }

    // (b) Plain `claims/C-001.md` without RESUBMIT_OF must NOT overwrite confirmed C-001 — allocates C-002!
    await fs.writeFile(
      path.join(auditDir, "claims", "C-001.md"),
      "# Unrelated SSRF\nSEVERITY: critical\nANCHOR: src/app.ts:1\n",
      "utf8",
    );
    const c2 = await store.indexExternalClaimWrite("claims/C-001.md", "inv-2", "deepseek");
    expect(c2.id).toBe("C-002");
    expect(c2.version).toBe(1);
    const c1After = await store.getClaim("C-001");
    expect(c1After?.status).toBe("confirmed");
    expect(c1After?.verification?.verdict).toBe("CONFIRMED");

    // (c) Withdrawal file targeting confirmed C-001 MUST NOT downgrade C-001 in live OR reconcileClaims!
    await fs.writeFile(
      path.join(auditDir, "claims", "C-001.v2.md"),
      "STATUS: WITHDRAWN\nRESUBMIT_OF: C-001\n# Attempted withdrawal\n",
      "utf8",
    );
    const afterWithdraw = await store.indexExternalClaimWrite("claims/C-001.v2.md", "inv-1", "anthropic");
    expect(afterWithdraw.status).toBe("confirmed");

    // Reopen BlackboardStore to force reconcileClaims() on disk -> C-001 STILL confirmed!
    const reopened = new BlackboardStore(auditDir);
    await reopened.init();
    const c1Reopened = await reopened.getClaim("C-001");
    expect(c1Reopened?.status).toBe("confirmed");
    expect(c1Reopened?.verification?.verdict).toBe("CONFIRMED");

    // (d) Stale v1 verifier finishing after C-002 upgraded to v2 is rejected cleanly!
    await fs.writeFile(
      path.join(auditDir, "claims", "C-002.v2.md"),
      "RESUBMIT_OF: C-002\n# Upgraded SSRF v2\nSEVERITY: critical\nANCHOR: src/app.ts:1\n",
      "utf8",
    );
    const c2v2 = await store.indexExternalClaimWrite("claims/C-002.v2.md", "inv-2", "deepseek");
    expect(c2v2.id).toBe("C-002");
    expect(c2v2.version).toBe(2);

    const staleOutcome = await finalizeClaimVerification({
      blackboard: store,
      eventBus,
      sandboxRuntime: mockRuntime,
      claimId: "C-002",
      expectedClaimVersion: 1,
      agentId: "ver-stale",
      model: "claude-opus-4",
      rawText: "VERDICT: CONFIRMED\nPOC_PATH: verified/C-002/poc.sh\nPOC_COMMAND: sh /audit/verified/C-002/poc.sh\n",
    });
    expect(staleOutcome.kind).toBe("stale_version");
    expect((await store.getClaim("C-002"))?.status).toBe("pending");

    // (e) Zero keyword regex in blockReason: mentioning "windows" does NOT fabricate `"platform"`
    const envBlockedOutcome = await finalizeClaimVerification({
      blackboard: store,
      eventBus,
      sandboxRuntime: mockRuntime,
      claimId: "C-002",
      expectedClaimVersion: 2,
      agentId: "ver-2",
      model: "claude-opus-4",
      rawText:
        "VERDICT: ENV_BLOCKED\nTIER: L2\nPROOF_MODE: extracted_harness\nSUMMARY: Requires proprietary Windows COM server.\n",
    });
    expect(envBlockedOutcome.kind).toBe("recorded");
    if (envBlockedOutcome.kind === "recorded") {
      expect(envBlockedOutcome.record.blockReason).toBe("target");
      // proofMode is only populated for CONFIRMED verdicts
      expect(envBlockedOutcome.record.proofMode).toBeUndefined();
    }

    // (f) Strict verdictHeader: lowercase prose "does not pass scrutiny" throws instead of matching PASS
    expect(() =>
      parseAdversaryReport("This claim does not pass scrutiny.\nSUMMARY: Safe implementation."),
    ).toThrow(/Expected verdict header/);
    expect(
      parseVerificationReport(
        "VERDICT: CONFIRMED\nTIER: L1\nPROOF_MODE: direct_import\nSUMMARY: ok\n",
      ).proofMode,
    ).toBe("direct_import");

    // (g) REPORT.md renders honest proofMode label
    const cfg = buildAuditConfig({ repoPath: repoDir, auditDir }, createDefaultSavedConfig(), "v110-state");
    const claims = await store.listClaims(true);
    const report = generateAuditReport({
      config: cfg,
      telemetry: new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 }).getSnapshot({
        activeAgents: 0,
        queuedAgents: 0,
        factsCount: 0,
        claims,
        sameFamilyWarning: false,
      }),
      facts: [],
      claims,
      leadSummary: "Original lead closing summary.",
    });
    expect(report).toContain("**CONFIRMED** (真实服务)");
    expect(report).toContain("验证形态：真实服务");
  });

  it("6. RunManager mutex rejects concurrent resume & live verifyClaim with 409; resumeAudit restores config; verifyClaim preserves Lead summary", async () => {
    // (a) Concurrent resumeRun mutex + live verifyClaim rejection
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    let resumeCalls = 0;

    const fakeOrchestrator = {
      getLeadWorkState: () => "working" as const,
      getAgentsSnapshot: () => [],
      getTelemetrySnapshot: () =>
        new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 }).getSnapshot({
          activeAgents: 0,
          queuedAgents: 0,
          factsCount: 0,
          claims: [],
          sameFamilyWarning: false,
        }),
      abort: async () => {},
      deliverHumanPrompt: async () => ({ targetAgentId: "lead", behavior: "steer" as const, delivered: "queued" as const }),
      cancelAgent: async () => false,
    };

    const fakeRunner = {
      listPersistedRuns: async () => [
        {
          runId: "run-lock-test",
          repoPath: repoDir,
          auditDir,
          status: "completed" as const,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          freshRound: false,
          sameFamilyWarning: false,
          totalCostUsd: 0,
          budgetUsd: 0,
          factsCount: 0,
          claimsCount: 0,
          confirmedCount: 0,
          refutedCount: 0,
          envBlockedCount: 0,
          activeAgents: 0,
          queuedAgents: 0,
          isLive: false,
        },
      ],
      inspectRunDir: async () => null,
      resumeAudit: async () => {
        resumeCalls += 1;
        await resumeGate;
        const bus = new AuditEventBus(auditDir, "run-lock-test");
        const bb = new BlackboardStore(auditDir, bus);
        await bb.init();
        return {
          runId: "run-lock-test",
          auditDir,
          config: buildAuditConfig({ repoPath: repoDir, auditDir }, createDefaultSavedConfig(), "run-lock-test"),
          orchestrator: fakeOrchestrator,
          eventBus: bus,
          blackboard: bb,
          done: new Promise<void>(() => {}),
        };
      },
      verifyClaim: async () => {
        throw new Error("should not be reached while live");
      },
    } as unknown as IFlintRunner;

    const manager = new RunManager(fakeRunner);
    const p1 = manager.resumeRun("run-lock-test");
    await expect(manager.resumeRun("run-lock-test")).rejects.toSatisfy(
      (err: unknown) => err instanceof RunManagerError && err.statusCode === 409,
    );
    releaseResume();
    await p1;
    expect(resumeCalls).toBe(1);

    // Live run MUST reject on-demand verifyClaim with 409
    await expect(manager.verifyClaim("run-lock-test", "C-001")).rejects.toSatisfy(
      (err: unknown) => err instanceof RunManagerError && err.statusCode === 409,
    );
    await manager.shutdown();

    // (b) resumeAudit restores businessContextText, skillsDirs, unsafeHostBash & staticSandboxMode from run-meta.json
    const runAuditDir = path.join(tmpRoot, "resume-audit");
    const store = new BlackboardStore(runAuditDir);
    await store.init();
    const customSkillsDir = path.join(tmpRoot, "custom-skills");
    await fs.mkdir(customSkillsDir, { recursive: true });
    await store.saveRunMeta({
      runId: "run-resume-cfg",
      repoPath: repoDir,
      auditDir: runAuditDir,
      status: "failed",
      config: {
        repoPath: repoDir,
        businessContextText: "Focus strictly on multi-tenant billing isolation.",
        skillsDirs: [customSkillsDir],
        unsafeHostBash: true,
        staticSandboxMode: "docker",
        enableDynamicVerification: false,
      },
    });
    const savedCfg = createDefaultSavedConfig();
    const cfgPath = path.join(tmpRoot, "flint-config.yaml");
    await fs.writeFile(cfgPath, "budgetUsd: 0\n", "utf8");

    const runner = new FlintRunner({
      configPath: cfgPath,
      runsDir: path.join(tmpRoot, "runs"),
      sessionFactory: makeFakeSessionFactory(async () => "Done resuming."),
    });
    const resumed = await runner.resumeAudit(runAuditDir);
    await resumed.done;
    const restoredMeta = await store.loadRunMeta();
    expect(restoredMeta?.config?.businessContextText).toBe(
      "Focus strictly on multi-tenant billing isolation.",
    );
    expect(restoredMeta?.config?.skillsDirs).toEqual([customSkillsDir]);
    expect(restoredMeta?.config?.unsafeHostBash).toBe(true);
    expect(restoredMeta?.config?.staticSandboxMode).toBe("docker");

    // (c) verifyClaim preserves existing Lead summary in REPORT.md
    const claim = await store.submitClaim({
      authorId: "inv-1",
      title: "Sample claim",
      severity: "medium",
      content: "# Sample\nANCHOR: src/app.ts:1\n",
    });
    await store.writeReport(
      generateAuditReport({
        config: buildAuditConfig({ repoPath: repoDir, auditDir: runAuditDir }, savedCfg, "run-resume-cfg"),
        telemetry: new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 }).getSnapshot({
          activeAgents: 0,
          queuedAgents: 0,
          factsCount: 0,
          claims: [claim],
          sameFamilyWarning: false,
        }),
        facts: [],
        claims: [claim],
        leadSummary: "CRITICAL_LEAD_CLOSING_SUMMARY_MUST_SURVIVE",
      }),
    );

    const verifyRunner = new FlintRunner({
      configPath: cfgPath,
      runsDir: path.join(tmpRoot, "runs"),
      sessionFactory: makeFakeSessionFactory(
        async () => "VERDICT: REFUTED\nTIER: L1\nSUMMARY: Validated input sanitization blocks payload.\n",
      ),
    });
    const verRec = await verifyRunner.verifyClaim(runAuditDir, claim.id);
    expect(verRec.verdict).toBe("REFUTED");
    const updatedReport = await store.readReport();
    expect(updatedReport).toContain("CRITICAL_LEAD_CLOSING_SUMMARY_MUST_SURVIVE");
    expect(updatedReport).toContain(`按需验证更新：\`${claim.id}\` -> **REFUTED**`);
  });

  it("7. Single-source inferModelFamily parity (backend == web), frontend backfill seq-set dedup, toolCallId pairing & fd `-` pattern safety", async () => {
    // (a) Gateway profile with `family: "openai"` MUST NOT override true model family
    const saved = createDefaultSavedConfig();
    saved.providers = [
      {
        id: "my-gateway",
        name: "My Gateway",
        provider: "openai-compatible",
        api: "openai-completions",
        baseUrl: "https://gw.example/v1",
        apiKeyEnv: "OPENAI_API_KEY",
        family: "openai",
        models: ["step-5", "deepseek-r1", "claude-opus-4"],
        enabled: true,
      },
    ];
    const built = buildAuditConfig(
      {
        repoPath: repoDir,
        auditDir,
        roles: {
          investigator: { model: { provider: "my-gateway", model: "step-5", family: "openai" } },
          adversary: { model: { provider: "my-gateway", model: "deepseek-r1", family: "openai" } },
        },
      },
      saved,
      "v110-family",
    );
    expect(built.roles.investigator.model.family).toBe("stepfun");
    expect(built.roles.adversary.model.family).toBe("deepseek");
    expect(webInferModelFamily({ provider: "my-gateway", model: "step-5", family: "openai" })).toBe(
      inferModelFamily({ provider: "my-gateway", model: "step-5", family: "openai" }),
    );
    expect(webInferModelFamily({ provider: "my-gateway", model: "deepseek-r1", family: "openai" })).toBe(
      "deepseek",
    );

    // (b) Frontend reducer: early live WS event (seq 401) MUST NOT wipe historical backfill (seq 1..400)!
    let slice: EventStreamSlice = {
      timeline: [],
      streams: {},
      lastEventSeq: 0,
      backfilledSeq: 0,
      seenEventSeqs: new Set<number>(),
    };
    const mkNote = (seq: number): FlintEvent => ({
      seq,
      ts: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
      runId: "r1",
      type: "note_written",
      agentId: "lead",
      relPath: `notes/lead-${seq}.md`,
    });

    // Live WS arrives first with seq 401
    slice = applyLiveStreamEvent(slice, mkNote(401))!;
    expect(slice.lastEventSeq).toBe(401);
    expect(slice.timeline).toHaveLength(1);

    // Backfill resolves later with seq 1..400 (+ overlapping 401)
    const historical: FlintEvent[] = [];
    for (let i = 1; i <= 401; i += 1) historical.push(mkNote(i));
    slice = applyBackfillEvents(slice, historical);
    expect(slice.timeline).toHaveLength(401);
    expect(slice.timeline[0].event.seq).toBe(1);
    expect(slice.timeline[400].event.seq).toBe(401);

    // (c) Frontend reducer: parallel same-name `read` calls pair strictly by toolCallId (not LIFO!)
    let toolSlice: EventStreamSlice = {
      timeline: [],
      streams: {},
      lastEventSeq: 0,
      backfilledSeq: 0,
      seenEventSeqs: new Set<number>(),
    };
    const ts = new Date().toISOString();
    toolSlice = applyLiveStreamEvent(toolSlice, {
      seq: 1,
      ts,
      runId: "r1",
      type: "agent_tool_start",
      agentId: "inv-1",
      toolCallId: "tc-file-a",
      toolName: "read",
      argsPreview: "/repo/a.ts",
    })!;
    toolSlice = applyLiveStreamEvent(toolSlice, {
      seq: 2,
      ts,
      runId: "r1",
      type: "agent_tool_start",
      agentId: "inv-1",
      toolCallId: "tc-file-b",
      toolName: "read",
      argsPreview: "/repo/b.ts",
    })!;
    // First call (`tc-file-a`) finishes FIRST while `tc-file-b` is still running
    toolSlice = applyLiveStreamEvent(toolSlice, {
      seq: 3,
      ts,
      runId: "r1",
      type: "agent_tool_end",
      agentId: "inv-1",
      toolCallId: "tc-file-a",
      toolName: "read",
      isError: false,
      resultPreview: "CONTENT_OF_A",
    })!;
    toolSlice = applyLiveStreamEvent(toolSlice, {
      seq: 4,
      ts,
      runId: "r1",
      type: "agent_tool_end",
      agentId: "inv-1",
      toolCallId: "tc-file-b",
      toolName: "read",
      isError: false,
      resultPreview: "CONTENT_OF_B",
    })!;
    const items = toolSlice.streams["inv-1"] ?? [];
    expect(items).toHaveLength(2);
    expect(items[0].kind === "tool" && items[0].argsPreview).toBe("/repo/a.ts");
    expect(items[0].kind === "tool" && items[0].resultPreview).toBe("CONTENT_OF_A");
    expect(items[1].kind === "tool" && items[1].argsPreview).toBe("/repo/b.ts");
    expect(items[1].kind === "tool" && items[1].resultPreview).toBe("CONTENT_OF_B");

    // (d) fd `--` separator handles patterns starting with `-`
    const ops = await createFlintOperations({
      agentId: "inv-fd",
      role: "investigator",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      hideNotesDir: false,
      allowFactWrite: true,
      allowClaimWrite: true,
      allowVerifiedWrite: false,
      sandboxMode: "static",
    });
    const found = await ops.find.glob("-dash-*", repoDir, { ignore: [], limit: 20 });
    expect(found.some((p) => p.endsWith("-dash-file.txt"))).toBe(true);
  });
});
