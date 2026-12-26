import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus, persistedEvents, readAgentTraceFromFile } from "../src/blackboard/events.js";
import { BlackboardStore, parseVerificationReport } from "../src/blackboard/store.js";
import { buildAuditConfig, createDefaultSavedConfig } from "../src/config.js";
import { buildRoleSystemPrompt } from "../src/roles/contracts.js";
import {
  buildSafePrepareProxyExports,
  DockerVerifierRuntime,
} from "../src/sandbox/docker.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import type { AgentSession, AgentSessionFactory, SessionStreamEvent } from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import { createVerifierReplayCheckHandler } from "../src/tools/handlers.js";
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
  for (const candidate of ["node:22-slim", "python:3.12-slim", "python:3.11-slim", "alpine:3.20"]) {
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

describe("Flint V1.8 Verifier Sandbox Parity, Single-Flight Provisioning & Claim Dispatch Guard", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v18-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "app.ts"), "export const secret = 'flint-v18-canary';\n", "utf8");
    await fs.mkdir(auditDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. buildSafePrepareProxyExports strips credentialed & loopback proxies while preserving clean build mirrors", () => {
    const exports = buildSafePrepareProxyExports(
      {
        GOPROXY: "https://goproxy.cn,direct",
        PIP_INDEX_URL: "https://pypi.tuna.tsinghua.edu.cn/simple",
        NPM_CONFIG_REGISTRY: "https://registry.npmmirror.com",
        HTTP_PROXY: "http://127.0.0.1:7890", // loopback in bridge mode -> MUST skip
        HTTPS_PROXY: "http://user:secretpass@proxy.corp.local:8080", // embedded credentials -> MUST skip
        http_proxy: "http://10.0.0.5:3128", // clean LAN proxy -> allowed
        NO_PROXY: "localhost,127.0.0.1",
      },
      "bridge",
    );
    const joined = exports.join("\n");
    expect(joined).toContain("export GOPROXY='https://goproxy.cn,direct'");
    expect(joined).toContain("export PIP_INDEX_URL='https://pypi.tuna.tsinghua.edu.cn/simple'");
    expect(joined).toContain("export NPM_CONFIG_REGISTRY='https://registry.npmmirror.com'");
    expect(joined).toContain("export http_proxy='http://10.0.0.5:3128'");
    expect(joined).toContain("export NO_PROXY='localhost,127.0.0.1'");
    expect(joined).not.toContain("127.0.0.1:7890");
    expect(joined).not.toContain("secretpass");
  });

  it("2. Real Docker: non-root --tmpfs /work is writable, verify_poc_replay catches EROFS before exit and lets Verifier self-heal without touching final replay.log", async () => {
    if (!(await isDockerAvailable())) return;
    const baseImage = await pickLocalBaseImage();
    const runId = `v18-parity-${Date.now()}`;
    const runtime = new DockerVerifierRuntime({
      runId,
      repoPath: repoDir,
      auditDir,
      defaultImage: baseImage,
    });

    const claimDir = path.join(auditDir, "verified", "C-001");
    await fs.mkdir(claimDir, { recursive: true });
    const pocFile = path.join(claimDir, "poc.sh");
    const finalLogPath = path.join(claimDir, "replay.log");

    try {
      // Phase 1: Broken PoC that writes runtime output into `/audit/verified/C-001/` (exact LangBot C-012/C-017 bug)
      await fs.writeFile(
        pocFile,
        "#!/bin/sh\nset -e\necho evidence > /audit/verified/C-001/runtime-out.txt\n",
        "utf8",
      );

      const selfCheckTool = createVerifierReplayCheckHandler(runtime, "C-001");
      const firstTry = await selfCheckTool.execute("tc-sc-1", {
        pocPath: "verified/C-001/poc.sh",
        command: "sh /audit/verified/C-001/poc.sh",
      });
      expect((firstTry.details as { passed?: boolean })?.passed).toBe(false);
      expect(firstTry.content[0]?.text).toContain("REPLAY SELF-CHECK FAILED");
      expect(firstTry.content[0]?.text).toMatch(/Read-only file system/i);
      // Self-check MUST NOT create or overwrite final engine-owned `verified/C-001/replay.log`
      await expect(fs.access(finalLogPath)).rejects.toThrow();

      // Phase 2: Verifier self-heals by writing scratch & $HOME cache into `/work` (previously EACCES on root-owned tmpfs!)
      await fs.writeFile(
        pocFile,
        [
          "#!/bin/sh",
          "set -e",
          "mkdir -p /work/evidence \"$HOME/.cache/test\"",
          "grep -q 'flint-v18-canary' /repo/src/app.ts",
          "echo 'EXPLOIT_EVIDENCE_OK' > /work/evidence/out.txt",
          "echo 'cache-ok' > \"$HOME/.cache/test/item\"",
          "cat /work/evidence/out.txt",
        ].join("\n") + "\n",
        "utf8",
      );

      const secondTry = await selfCheckTool.execute("tc-sc-2", {
        pocPath: "verified/C-001/poc.sh",
        command: "sh /audit/verified/C-001/poc.sh",
      });
      expect((secondTry.details as { passed?: boolean })?.passed).toBe(true);
      expect(secondTry.content[0]?.text).toContain("REPLAY SELF-CHECK PASSED");
      expect(secondTry.content[0]?.text).toContain("EXPLOIT_EVIDENCE_OK");
      await expect(fs.access(finalLogPath)).rejects.toThrow();

      // Phase 3: Engine independent final_gate replay runs & writes immutable `replay.log` with SHA-256 hashes
      const finalGate = await runtime.runDeterministicReplay({
        claimId: "C-001",
        pocRelPath: "verified/C-001/poc.sh",
        command: "sh /audit/verified/C-001/poc.sh",
        mode: "final_gate",
      });
      expect(finalGate.passed).toBe(true);
      expect(finalGate.exitCode).toBe(0);
      expect(finalGate.pocSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(finalGate.replayLogSha256).toMatch(/^[0-9a-f]{64}$/);
      const logText = await fs.readFile(finalLogPath, "utf8");
      expect(logText).toContain("EXPLOIT_EVIDENCE_OK");
    } finally {
      await runtime.cleanup();
    }
  }, 60_000);

  it("3. Real Docker: ref-counted single-flight prepareSnapshot survives cancelling caller A while B finishes, preserves /tmp & Go VCS defaults, never bakes proxy envs, and cleanup() leaks zero images", async () => {
    if (!(await isDockerAvailable())) return;
    const baseImage = await pickLocalBaseImage();
    const runId = `v18-singleflight-${Date.now()}`;
    const runtime = new DockerVerifierRuntime({
      runId,
      repoPath: repoDir,
      auditDir,
      defaultImage: baseImage,
      prepareNetwork: "none",
      commitHeartbeatMs: 500,
    });

    const prevGoProxy = process.env.GOPROXY;
    process.env.GOPROXY = "https://goproxy.cn,direct";

    try {
      const setupScript = [
        "set -e",
        'test "$GOFLAGS" = "-buildvcs=false"',
        'test "$GIT_CONFIG_KEY_0" = "safe.directory"',
        'test "$GOPROXY" = "https://goproxy.cn,direct"',
        "mkdir -p /opt/flint/bin",
        "echo 'built-once' > /opt/flint/bin/marker.txt",
        // Verify `/tmp` fixtures (like CowAgent C-017) are NOT wiped by `post_setup`
        "echo 'tmp-fixture-ok' > /tmp/flint-v18-fixture.txt",
        "sleep 2",
      ].join("\n");

      const abortA = new AbortController();
      const abortB = new AbortController();
      const outputsB: string[] = [];

      const pA = runtime.prepareSnapshot({
        baseImage,
        setupScript,
        claimId: "C-001",
        signal: abortA.signal,
      });

      // Wait briefly so A's build is registered in-flight, then join with B
      await new Promise((r) => setTimeout(r, 150));
      const peerIndexDuringBuild = await runtime.formatPeerEnvIndex();
      expect(peerIndexDuringBuild).toContain("In-Progress Peer Builds");

      const pB = runtime.prepareSnapshot({
        baseImage,
        setupScript,
        claimId: "C-002",
        signal: abortB.signal,
        onOutput: (chunk) => outputsB.push(chunk),
      });

      // Cancel Caller A while Caller B is waiting — ref-counted single-flight MUST NOT abort the shared build!
      abortA.abort();
      await expect(pA).rejects.toThrow(/aborted/i);

      const resB = await pB;
      expect(resB.cached).toBe(true);
      expect(outputsB.join("")).toContain("phase=wait_peer_build");
      expect(outputsB.join("")).toContain("phase=docker_commit");

      // Verify labels exist & proxy env was NEVER baked into the committed image config!
      const { stdout: inspectJson } = await execFileAsync(
        "docker",
        ["image", "inspect", resB.snapshotImage],
        { timeout: 5000 },
      );
      const inspected = JSON.parse(inspectJson)[0];
      expect(inspected.Config.Labels?.["flint.managed"]).toBe("true");
      expect(inspected.Config.Labels?.["flint.run_id"]).toBe(runId);
      const envList: string[] = inspected.Config.Env ?? [];
      expect(envList.some((e) => e.startsWith("GOPROXY="))).toBe(false);

      // Verify `/opt/flint/bin/marker.txt` AND `/tmp/flint-v18-fixture.txt` survived into the snapshot
      const checkOut: string[] = [];
      const execRes = await runtime.execVerifierCommand({
        claimId: "C-002",
        command: "cat /opt/flint/bin/marker.txt && cat /tmp/flint-v18-fixture.txt",
        onData: (b) => checkOut.push(b.toString("utf8")),
      });
      expect(execRes.exitCode).toBe(0);
      expect(checkOut.join("")).toContain("built-once");
      expect(checkOut.join("")).toContain("tmp-fixture-ok");

      // Cleanup MUST reclaim 100% of images & containers tagged for this runId
      await runtime.cleanup();
      const { stdout: remainingImages } = await execFileAsync(
        "docker",
        ["images", "-q", "--filter", `label=flint.run_id=${runId}`],
        { timeout: 5000 },
      );
      expect(remainingImages.trim()).toBe("");
    } finally {
      if (prevGoProxy === undefined) delete process.env.GOPROXY;
      else process.env.GOPROXY = prevGoProxy;
      await runtime.cleanup();
    }
  }, 60_000);

  it("4. Claim-Scoped Dispatch Guard blocks duplicate active specialists, enforces Adversary PASS before Verifier, allows env_blocked retries, and exempts docker_commit from silent-stall false alarms", async () => {
    const runId = "v18-dispatch-guard";
    const config = makeTestConfig(repoDir, auditDir, runId);
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    // Seed 5 claims representing every lifecycle state:
    // C-001: pending (never reviewed)
    const c1 = await store.submitClaim({
      authorId: "inv-seed",
      title: "Pending unreviewed claim",
      severity: "high",
      content: "# [SEVERITY: high] Pending\n`src/app.ts:1`\n",
    });
    // C-002: duplicate -> C-001
    const c2 = await store.submitClaim({
      authorId: "inv-seed",
      title: "Duplicate claim",
      severity: "high",
      content: "# [SEVERITY: high] Duplicate\n`src/app.ts:1`\n",
    });
    await store.markClaimDuplicate({ claimId: c2.id, duplicateOf: c1.id, reason: "Same root cause" });
    // C-003: adversary NEED_EVIDENCE (exact SillyTavern C-004 bug)
    const c3 = await store.submitClaim({
      authorId: "inv-seed",
      title: "Need evidence claim",
      severity: "high",
      content: "# [SEVERITY: high] Need evidence\n`src/app.ts:1`\n",
    });
    await store.recordAdversaryResult({
      claimId: c3.id,
      claimVersion: 1,
      verdict: "NEED_EVIDENCE",
      agentId: "adv-seed-3",
      model: "test",
      family: "anthropic",
      heterogeneous: true,
      sameFamilyWarning: false,
      summary: "Missing hop",
      counterEvidenceAnchors: [],
      reportMarkdown: "VERDICT: NEED_EVIDENCE\nSUMMARY: Missing hop\n",
    });
    // C-004: adversary PASS + prior ENV_BLOCKED (must be ALLOWED to retry verification!)
    const c4 = await store.submitClaim({
      authorId: "inv-seed",
      title: "Passed env-blocked claim",
      severity: "high",
      content: "# [SEVERITY: high] Env blocked\n`src/app.ts:1`\n",
    });
    await store.recordAdversaryResult({
      claimId: c4.id,
      claimVersion: 1,
      verdict: "PASS",
      agentId: "adv-seed-4",
      model: "test",
      family: "anthropic",
      heterogeneous: true,
      sameFamilyWarning: false,
      summary: "Reachable",
      counterEvidenceAnchors: [],
      reportMarkdown: "VERDICT: PASS\nSUMMARY: Reachable\n",
    });
    await store.recordVerificationResult({
      claimId: c4.id,
      verdict: "ENV_BLOCKED",
      agentId: "ver-seed-4",
      model: "test",
      tier: "L2",
      summary: "Prior build failed",
      reportMarkdown: "VERDICT: ENV_BLOCKED\nSUMMARY: Prior build failed\n",
    });
    // C-005: already CONFIRMED
    const c5 = await store.submitClaim({
      authorId: "inv-seed",
      title: "Already confirmed claim",
      severity: "high",
      content: "# [SEVERITY: high] Confirmed\n`src/app.ts:1`\n",
    });
    await store.recordAdversaryResult({
      claimId: c5.id,
      claimVersion: 1,
      verdict: "PASS",
      agentId: "adv-seed-5",
      model: "test",
      family: "anthropic",
      heterogeneous: true,
      sameFamilyWarning: false,
      summary: "Reachable",
      counterEvidenceAnchors: [],
      reportMarkdown: "VERDICT: PASS\nSUMMARY: Reachable\n",
    });
    await store.recordVerificationResult({
      claimId: c5.id,
      verdict: "CONFIRMED",
      agentId: "ver-seed-5",
      model: "test",
      tier: "L1",
      replayPassed: true,
      summary: "Confirmed",
      reportMarkdown: "VERDICT: CONFIRMED\nSUMMARY: Confirmed\n",
    });

    const results: Record<string, string> = {};
    let verifierToolNames: string[] = [];
    const watchdogAlerts: string[] = [];
    let releaseVer1!: () => void;
    const ver1Gate = new Promise<void>((r) => {
      releaseVer1 = r;
    });
    let ver1Started!: () => void;
    const ver1Ready = new Promise<void>((r) => {
      ver1Started = r;
    });
    let ver1Emit: ((ev: SessionStreamEvent) => void) | null = null;

    const fakeSandboxRuntime = {
      prepareSnapshot: async () => ({
        snapshotImage: "snap:1",
        baseImage: "node:22-slim",
        useInternalNetwork: false,
        logPath: "logs/prep.log",
        cached: false,
      }),
      getPreparedSnapshot: () => undefined,
      runDeterministicReplay: async () => ({
        passed: true,
        exitCode: 0,
        stdout: "OK",
        stderr: "",
        logPath: "verified/C-004/replay.log",
        durationMs: 10,
      }),
      cleanup: async () => {},
    };

    const leadTools = new Map<string, (p: any) => Promise<any>>();
    let verCount = 0;

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      const emit = (ev: SessionStreamEvent) => {
        for (const fn of listeners) fn(ev);
      };

      if (opts.role === "lead") {
        for (const t of opts.customTools) {
          leadTools.set(t.name, (p) => t.execute("lead-tc", p));
        }
        let turn = 0;
        return {
          agentId: "lead",
          role: "lead",
          modelSpec: opts.model,
          isStreaming: () => false,
          subscribe: (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          async prompt(msg) {
            turn += 1;
            if (msg.includes("[WATCHDOG ALERT:")) {
              watchdogAlerts.push(msg);
              // Cancel ver-1 and verify re-spawn on C-004 is immediately allowed after cancellation!
              await leadTools.get("cancel_agent")!({ agentId: "ver-1", reason: "Respawn test", force: true });
              const respawn = await leadTools.get("spawn_agent")!({
                role: "verifier",
                claimId: c4.id,
                brief: "Second verifier after cancel",
              });
              results.afterCancelRespawn = respawn.content[0].text;
              return "Respawned cleanly.";
            }

            if (turn === 1) {
              // 1. All illegal dispatches MUST be rejected cleanly
              results.pendingVer = (
                await leadTools.get("spawn_agent")!({ role: "verifier", claimId: c1.id, brief: "illegal pending" })
              ).content[0].text;
              results.dupVer = (
                await leadTools.get("spawn_agent")!({ role: "verifier", claimId: c2.id, brief: "illegal dup" })
              ).content[0].text;
              results.needEvVer = (
                await leadTools.get("spawn_agent")!({ role: "verifier", claimId: c3.id, brief: "illegal need_ev" })
              ).content[0].text;
              results.confirmedVer = (
                await leadTools.get("spawn_agent")!({ role: "verifier", claimId: c5.id, brief: "illegal confirmed" })
              ).content[0].text;
              results.sameVersionAdv = (
                await leadTools.get("spawn_agent")!({ role: "adversary", claimId: c3.id, brief: "illegal re-adv" })
              ).content[0].text;

              // 2. Retrying verifier on PASS + ENV_BLOCKED claim C-004 MUST succeed
              results.firstC4Ver = (
                await leadTools.get("spawn_agent")!({ role: "verifier", claimId: c4.id, brief: "First C-004 ver" })
              ).content[0].text;
              await ver1Ready;

              // 3. Spawning a SECOND concurrent verifier on C-004 MUST be rejected (LangBot 21-duplicate storm guard!)
              results.dupActiveC4Ver = (
                await leadTools.get("spawn_agent")!({ role: "verifier", claimId: c4.id, brief: "Duplicate C-004 ver" })
              ).content[0].text;

              // 4. Simulate sandbox_prepare entering `phase=docker_commit` for > silentStallMs (80ms)
              //    Watchdog MUST NOT fire silent-stall alert during docker_commit, ONLY once longRunCheckMs (300ms) is crossed!
              ver1Emit?.({
                type: "tool_start",
                toolCallId: "prep-1",
                toolName: "sandbox_prepare",
                argsPreview: '{"baseImage":"golang:1.26"}',
              });
              ver1Emit?.({
                type: "tool_output",
                toolCallId: "prep-1",
                toolName: "sandbox_prepare",
                chunk: "[flint] phase=docker_commit committing snapshot flint-snap-test:abc...\n",
              });
              await new Promise((r) => setTimeout(r, 140));
              // Past toolSilentStallMs (80ms), still below toolLongRunCheckMs (320ms): zero alerts yet!
              results.alertsAt140ms = String(watchdogAlerts.length);

              return "Waiting for long-run watchdog check.";
            }

            return "Audit complete.";
          },
          deliverPrompt: async () => "queued" as const,
          abort: async () => {},
          compact: async () => {},
          dispose: async () => {},
        };
      }

      verCount += 1;
      const myNum = verCount;
      if (myNum === 1) {
        verifierToolNames = opts.customTools.map((t) => t.name);
        ver1Emit = emit;
      }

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
          if (myNum === 1) {
            ver1Started();
            await ver1Gate;
          }
          return "VERDICT: ENV_BLOCKED\nTIER: L1\nSUMMARY: Done.\n";
        },
        deliverPrompt: async () => "queued" as const,
        abort: async () => {
          if (myNum === 1) releaseVer1();
        },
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
      sandboxRuntime: fakeSandboxRuntime,
      buildSystemPrompt: () => "system",
      getSkillsForRole: () => [],
      watchdog: {
        checkIntervalMs: 30,
        toolSilentStallMs: 80,
        toolLongRunCheckMs: 320,
        idleStallMs: 10_000,
        baseCooldownMs: 10_000,
      },
    });

    await orchestrator.start();

    expect(results.pendingVer).toContain("has not passed independent Adversary review");
    expect(results.dupVer).toContain("already marked duplicate");
    expect(results.needEvVer).toContain("has not passed independent Adversary review");
    expect(results.confirmedVer).toContain("already CONFIRMED");
    expect(results.sameVersionAdv).toContain("already has an Adversary verdict");

    expect(results.firstC4Ver).toContain("Spawned ver-1");
    expect(results.dupActiveC4Ver).toContain("already has an active verifier (ver-1");
    expect(verifierToolNames).toContain("sandbox_prepare");
    expect(verifierToolNames).toContain("verify_poc_replay");

    // Silent-stall (80ms) was suppressed during `phase=docker_commit`, then long-run check (320ms) DID fire with `[phase=docker_commit]`!
    expect(results.alertsAt140ms).toBe("0");
    expect(watchdogAlerts.length).toBeGreaterThanOrEqual(1);
    expect(watchdogAlerts[0]).toContain("[phase=docker_commit]");

    // After cancelling ver-1, respawning verifier on C-004 succeeded cleanly!
    expect(results.afterCancelRespawn).toContain("Spawned ver-2");
  });

  it("5. Claims index includes relPath, .v2 resubmission never resurrects v1 slug on restart, replay-downgraded verification.md/verdict.md stay consistent, and prompts document .v2", async () => {
    const eventBus = new AuditEventBus(auditDir, "v18-board-consistency");
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();

    // 1. External slug-named v1 claim -> indexed as C-001 with relPath in title index
    const v1Rel = "claims/C-auth-bypass.md";
    await fs.writeFile(
      path.join(auditDir, v1Rel),
      "# [SEVERITY: high] Auth bypass in admin API\n`src/auth.ts:42`\n",
      "utf8",
    );
    const c1 = await store.indexExternalClaimWrite(v1Rel, "inv-1", "openai");
    expect(c1.id).toBe("C-001");
    expect(c1.version).toBe(1);
    expect(await store.getClaimsTitleIndex()).toContain("(claims/C-auth-bypass.md)");

    // 2. Resubmit via C-001.v2.md with noisy lowercase RESUBMIT_OF -> upgrades C-001 to v2 cleanly
    const v2Rel = "claims/C-001.v2.md";
    await fs.writeFile(
      path.join(auditDir, v2Rel),
      "RESUBMIT_OF: c-001 (corrected anchors)\n# [SEVERITY: high] Auth bypass in admin API (v2)\n`src/auth.ts:55`\n",
      "utf8",
    );
    const c1v2 = await store.indexExternalClaimWrite(v2Rel, "inv-2", "openai");
    expect(c1v2.id).toBe("C-001");
    expect(c1v2.version).toBe(2);
    expect(c1v2.relPath).toBe(v2Rel);
    expect(c1v2.previousRelPaths).toEqual([v1Rel]);

    // 3. Re-instantiate BlackboardStore (reconcileClaims on resume/restart) — v1 slug must NOT resurrect as C-002!
    const reopened = new BlackboardStore(auditDir, eventBus);
    await reopened.init();
    const claimsAfterRestart = await reopened.listClaims(false);
    expect(claimsAfterRestart).toHaveLength(1);
    expect(claimsAfterRestart[0].id).toBe("C-001");
    expect(claimsAfterRestart[0].version).toBe(2);
    expect(await reopened.getClaimsTitleIndex()).toContain("(claims/C-001.v2.md)");

    // 4. Replay-downgraded verification reconciles both verification.md AND pre-existing verifier verdict.md
    const rawConf = [
      "VERDICT: CONFIRMED",
      "TIER: L1",
      "POC_PATH: verified/C-001/poc.py",
      "POC_COMMAND: python3 /audit/verified/C-001/poc.py",
      "SUMMARY: Verifier thought it passed.",
      "",
      "Original verifier evidence line.",
    ].join("\n");
    const verdictDir = path.join(auditDir, "verified", "C-001");
    await fs.mkdir(verdictDir, { recursive: true });
    await fs.writeFile(path.join(verdictDir, "verdict.md"), rawConf, "utf8");

    await reopened.recordVerificationResult({
      claimId: "C-001",
      verdict: "ENV_BLOCKED",
      agentId: "ver-1",
      model: "test-model",
      tier: "L1",
      pocPath: "verified/C-001/poc.py",
      pocCommand: "python3 /audit/verified/C-001/poc.py",
      replayPassed: false,
      replayExitCode: 2,
      replayLogPath: "verified/C-001/replay.log",
      summary: "Deterministic Replay FAILED (exit=2).",
      reportMarkdown: rawConf,
    });

    const verificationMd = await fs.readFile(path.join(verdictDir, "verification.md"), "utf8");
    const verdictAliasMd = await fs.readFile(path.join(verdictDir, "verdict.md"), "utf8");
    expect(parseVerificationReport(verificationMd).verdict).toBe("ENV_BLOCKED");
    expect(verificationMd).toContain("REPLAY_GATE: FAILED (exit=2)");
    expect(verificationMd).toContain("Original verifier evidence line.");
    expect(parseVerificationReport(verdictAliasMd).verdict).toBe("ENV_BLOCKED");
    expect(verdictAliasMd).toContain("Original verifier evidence line.");

    // Idempotent on repeat call: verdict.md does not accumulate duplicate headers
    await reopened.recordVerificationResult({
      claimId: "C-001",
      verdict: "ENV_BLOCKED",
      agentId: "ver-1",
      model: "test-model",
      tier: "L1",
      replayPassed: false,
      replayExitCode: 2,
      replayLogPath: "verified/C-001/replay.log",
      summary: "Deterministic Replay FAILED (exit=2).",
      reportMarkdown: rawConf,
    });
    const verdictAliasAfterRepeat = await fs.readFile(path.join(verdictDir, "verdict.md"), "utf8");
    expect(verdictAliasAfterRepeat.match(/Flint Engine Authoritative Verdict/g)?.length).toBe(1);

    // 5. Role contracts clearly document .v2 resubmission & Current Claims Index discipline
    const invPrompt = buildRoleSystemPrompt({
      role: "investigator",
      repoPath: "/repo",
      auditDir: "/audit",
      agentId: "inv-1",
    });
    const leadPrompt = buildRoleSystemPrompt({
      role: "lead",
      repoPath: "/repo",
      auditDir: "/audit",
      agentId: "lead",
    });
    expect(invPrompt).toContain("RESUBMIT_OF: C-xxx");
    expect(invPrompt).toContain("C-xxx.v2.md");
    expect(leadPrompt).toContain("Current Claims Index");
  });

  it("6. Every Lead wake carries deduplicated Current Claims Index (with relPath & duplicate->C-xxx) and Fresh-Eyes emits coverage_review into events & Lead trace", async () => {
    const config = makeTestConfig(repoDir, auditDir, "v18-wake-and-coverage");
    const eventBus = new AuditEventBus(auditDir, config.runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({
      repoPath: repoDir,
      budgetUsd: 0,
      wallClockMinutes: 0,
    });

    // Seed two claims with one merged duplicate so board index shows both relPath and duplicate->C-001
    const c1 = await store.submitClaim({
      authorId: "inv-0",
      title: "Canonical auth bypass",
      severity: "high",
      content: "# [SEVERITY: high] Canonical auth bypass\n`src/app.ts:1`\n",
    });
    const c2 = await store.submitClaim({
      authorId: "inv-0",
      title: "Duplicate auth bypass",
      severity: "high",
      content: "# [SEVERITY: high] Duplicate auth bypass\n`src/app.ts:1`\n",
    });
    await store.markClaimDuplicate({
      claimId: c2.id,
      duplicateOf: c1.id,
      reason: "Same root cause",
    });

    const leadPrompts: string[] = [];
    const leadTools = new Map<string, (p: any) => Promise<any>>();
    let leadTurn = 0;

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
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
          async prompt(message: string) {
            leadTurn += 1;
            leadPrompts.push(message);
            if (leadTurn === 1) {
              // Spawn an investigator (no new claim written) and an adversary on C-001:
              // 1) non-claim-writing wakes must STILL carry Current Claims Index once;
              // 2) completing an investigator enables the one-time Fresh-Eyes Coverage Review before wrap-up.
              await leadTools.get("spawn_agent")!({
                role: "investigator",
                title: "Inspect auth handlers",
                brief: "Inspect auth handlers",
              });
              await leadTools.get("spawn_agent")!({
                role: "adversary",
                title: "Vet C-001",
                brief: "Check C-001",
                claimId: c1.id,
              });
              return "Dispatched investigator and adversary.";
            }
            return "Audit finalized cleanly.";
          },
          deliverPrompt: async () => "queued" as const,
          abort: async () => {},
          compact: async () => {},
          dispose: async () => {},
        };
      }

      if (opts.agentId === "coverage-review") {
        return {
          agentId: "coverage-review",
          role: "adversary",
          modelSpec: opts.model,
          isStreaming: () => false,
          subscribe: (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          async prompt() {
            return "1. Check sibling webhook handlers in src/webhooks/ for missing HMAC verification.";
          },
          deliverPrompt: async () => "queued" as const,
          abort: async () => {},
          compact: async () => {},
          dispose: async () => {},
        };
      }

      // Investigator or Adversary on C-001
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
          if (opts.role === "investigator") {
            return "Reviewed auth handlers; no additional claims beyond C-001.";
          }
          return "VERDICT: PASS\nCOUNTER_ANCHORS: none\nSUMMARY: Verified reachable.\n";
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
      buildSystemPrompt: () => "system",
      getSkillsForRole: () => [],
    });

    await orchestrator.start();

    // 1. Adversary completion wake carries full board Current Claims Index once (with relPath & duplicate->C-001)
    const advWake = leadPrompts.find((p) => p.includes("[Child Completed] adv-"));
    expect(advWake).toBeDefined();
    expect(advWake!.match(/Current Claims Index:/g)?.length).toBe(1);
    expect(advWake).toContain("C-001 (v1) [high|passed] (claims/C-001.md)");
    expect(advWake).toContain("C-002 (v1) [high|duplicate->C-001] (claims/C-002.md)");

    // 2. Fresh-Eyes Coverage Review emitted structured `coverage_review` event and appears in persisted Lead trace
    const coverageEvents = [...persistedEvents(eventBus.eventsFilePath)].filter(
      (e) => e.type === "coverage_review",
    );
    expect(coverageEvents).toHaveLength(1);
    expect(coverageEvents[0]).toMatchObject({
      type: "coverage_review",
      hasGaps: true,
      opinion: expect.stringContaining("sibling webhook handlers"),
    });

    const leadTrace = readAgentTraceFromFile(eventBus.eventsFilePath, "lead");
    const coverageMilestone = leadTrace.find(
      (item) => item.kind === "milestone" && item.title.includes("独立盲区复审"),
    );
    expect(coverageMilestone).toBeDefined();
    expect(coverageMilestone?.detail).toContain("sibling webhook handlers");
  });
});
