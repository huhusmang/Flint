import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus } from "../src/blackboard/events.js";
import { BlackboardStore } from "../src/blackboard/store.js";
import { buildAuditConfig, createDefaultSavedConfig } from "../src/config.js";
import { generateAuditReport } from "../src/report.js";
import { buildRoleSystemPrompt } from "../src/roles/contracts.js";
import { FlintRunner } from "../src/runner.js";
import { DockerVerifierRuntime } from "../src/sandbox/docker.js";
import { detectStaticSandboxBackend } from "../src/sandbox/static.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import type { AgentSession, AgentSessionFactory, SessionStreamEvent } from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import type { AuditConfig, FlintEvent } from "../src/types.js";

const execFileAsync = promisify(execFile);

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

describe("Flint V1.3 Challenger, Fact Supersede, Cancel Guard, Salvage & Evidence Integrity Tests", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v13-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "auth.ts"), "export function check() { return true; }\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. Fact supersede lifecycle: SUPERSEDES header & supersedeFact() retire stale facts while preserving immutable files, resume separation, and report rendering", async () => {
    const eventBus = new AuditEventBus(auditDir, "v13-facts");
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();

    const events: FlintEvent[] = [];
    eventBus.subscribe((ev) => events.push(ev));

    const f1 = await store.writeFact({
      authorId: "inv-1",
      slug: "auth-global",
      title: "Middleware protects all v8 routes",
      content: "# Middleware protects all v8 routes\n`src/auth.ts:1`\n",
    });
    const f2 = await store.writeFact({
      authorId: "inv-2",
      slug: "upload-safe",
      title: "Upload path sanitized",
      content: "# Upload path sanitized\n`src/auth.ts:1`\n",
    });

    // External fact write declaring SUPERSEDES: F-001 must automatically retire F-001!
    const f3Rel = "facts/F-v0-bypass.md";
    await fs.writeFile(
      path.join(auditDir, f3Rel),
      "SUPERSEDES: F-001\n# Legacy v0 routes bypass auth middleware\n`src/auth.ts:1`\n",
      "utf8",
    );
    const f3 = await store.indexExternalFactWrite(f3Rel, "inv-3");
    expect(f3.supersedes).toEqual(["F-001"]);

    // Direct Lead supersedeFact() retires F-002
    const retiredF2 = await store.supersedeFact({
      factId: f2.id,
      supersededBy: "lead",
      reason: "Symlink escapes upload root",
    });
    expect(retiredF2.status).toBe("superseded");
    expect(retiredF2.supersededBy).toBe("lead");

    // Original immutable markdown files must remain intact on disk
    const f1Disk = await fs.readFile(f1.filePath, "utf8");
    expect(f1Disk).toContain("Middleware protects all v8 routes");

    // Events emitted cleanly
    const supEvents = events.filter((e) => e.type === "fact_superseded");
    expect(supEvents).toHaveLength(2);

    // Resume scan separates Active Facts vs Superseded Facts
    const scan = await store.scanForResume();
    expect(scan.resumeBrief).toContain("### Active Facts");
    expect(scan.resumeBrief).toContain(f3.id);
    expect(scan.resumeBrief).toContain("### Superseded / Retired Facts (2");
    expect(scan.resumeBrief).toContain("~~F-001~~");
    expect(scan.resumeBrief).toContain("~~F-002~~");

    // REPORT.md renders active facts and collapsed retired facts cleanly
    const cfg = makeTestConfig(repoDir, auditDir, "v13-facts");
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });
    const facts = await store.listFacts(false);
    const report = generateAuditReport({
      config: cfg,
      telemetry: telemetry.getSnapshot({
        activeAgents: 0,
        queuedAgents: 0,
        factsCount: facts.length,
        claims: [],
        sameFamilyWarning: false,
      }),
      facts,
      claims: [],
      leadSummary: "Done.",
    });
    expect(report).toContain("Legacy v0 routes bypass auth middleware");
    expect(report).toContain("已退役 / 被修正事实（2 条）");
    expect(report).toContain("~~**F-001**~~");
  });

  it("2. Blindspot Challenger hides notes/, injects active-only facts + expectedObservable/stopCondition; cancel_agent requires 2-step confirmation for uninspected running child and salvages artifacts on cancel/fail", async () => {
    const runId = "v13-orch";
    const config = makeTestConfig(repoDir, auditDir, runId);
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    const f1 = await store.writeFact({
      authorId: "inv-seed",
      slug: "stale-assumption",
      title: "Old disproven assumption",
      content: "# Old disproven assumption\n`src/auth.ts:1`\n",
    });
    const f2 = await store.writeFact({
      authorId: "inv-seed",
      slug: "active-surface",
      title: "Auth middleware assumed safe",
      content: "# Auth middleware assumed safe\n`src/auth.ts:1`\n",
    });
    await store.supersedeFact({ factId: f1.id, supersededBy: "lead", reason: "Outdated" });

    const leadWakeups: string[] = [];
    const leadToolsMap = new Map<string, (p: any) => Promise<any>>();
    let challengerOpts: { hideNotesDir: boolean; allowedNoteAgentId?: string; systemPrompt: string; initialPrompt: string } | null = null;
    let firstCancelResult: any = null;
    let secondCancelResult: any = null;
    let supersedeToolResult: any = null;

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
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => false,
          async prompt(message) {
            turn += 1;
            leadWakeups.push(message);

            if (turn === 1) {
              // 1) Spawn a running investigator that writes a fact then waits
              await leadToolsMap.get("spawn_agent")!({
                role: "investigator",
                brief: "Deep dive auth bypass",
                expectedObservable: "Unauthenticated route reaching handler",
                stopCondition: "Stop after confirming or ruling out v0/v8 auth routes",
              });

              // Wait briefly so inv-1 starts, emits active tool + writes a fact
              await new Promise((r) => setTimeout(r, 80));

              // 2) First cancel_agent WITHOUT prior inspect_agent or force -> MUST require confirmation & return liveSnapshot!
              firstCancelResult = await leadToolsMap.get("cancel_agent")!({
                agentId: "inv-1",
                reason: "Redirecting scope",
              });

              // 3) Second cancel_agent in same turn -> confirms and cancels inv-1!
              secondCancelResult = await leadToolsMap.get("cancel_agent")!({
                agentId: "inv-1",
                reason: "Redirecting scope",
              });

              // 4) Spawn Blindspot Challenger (challengeMode: true) + another investigator that fails after writing an artifact
              await leadToolsMap.get("spawn_agent")!({
                role: "investigator",
                brief: "Challenge auth safety assumption",
                challengeMode: true,
                expectedObservable: "Contradiction in auth middleware",
                stopCondition: "Stop after checking all middleware call sites",
              });

              // 5) Test Lead's supersede_fact tool
              supersedeToolResult = await leadToolsMap.get("supersede_fact")!({
                factId: f2.id,
                reason: "Superseded after challenger review",
              });

              return "Turn 1 complete";
            }

            return "Audit complete";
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

      // inv-1: writes a fact, starts a tool, emits progress, then blocks until cancelled
      if (opts.agentId === "inv-1") {
        let aborted = false;
        return {
          agentId: opts.agentId,
          role: opts.role,
          modelSpec: opts.model,
          isStreaming: () => true,
          async prompt() {
            emit({ type: "text_delta", delta: "Found interesting middleware fallback in src/auth.ts" });
            emit({ type: "tool_start", toolCallId: "t1", toolName: "bash", argsPreview: '{"command":"rg auth"}' });
            emit({ type: "tool_output", toolCallId: "t1", toolName: "bash", chunk: "src/auth.ts:1: check()\n" });
            await fs.writeFile(
              path.join(auditDir, "facts", "F-partial-inv1.md"),
              "# Partial auth finding\n`src/auth.ts:1`\n",
              "utf8",
            );
            opts.onBlackboardWrite?.("fact", "facts/F-partial-inv1.md");
            return await new Promise<string>((_res, rej) => {
              const iv = setInterval(() => {
                if (aborted) {
                  clearInterval(iv);
                  rej(new Error("aborted"));
                }
              }, 15);
              iv.unref();
            });
          },
          deliverPrompt: async () => "queued" as const,
          abort: async () => {
            aborted = true;
          },
          compact: async () => {},
          subscribe: (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
          },
          dispose: async () => {},
        };
      }

      // inv-2: Blindspot Challenger that writes a fact then fails to also test onFailed salvage
      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        async prompt(initialPrompt) {
          challengerOpts = {
            hideNotesDir: opts.hideNotesDir,
            allowedNoteAgentId: opts.allowedNoteAgentId,
            systemPrompt: opts.systemPrompt,
            initialPrompt,
          };
          await fs.writeFile(
            path.join(auditDir, "facts", "F-challenger-salvage.md"),
            "# Challenger partial lead\n`src/auth.ts:1`\n",
            "utf8",
          );
          opts.onBlackboardWrite?.("fact", "facts/F-challenger-salvage.md");
          emit({ type: "text_delta", delta: "Challenger spotted missing check before provider 500" });
          throw new Error("Simulated provider 500");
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
      config,
      blackboard: store,
      eventBus,
      telemetry,
      sessionFactory,
      buildSystemPrompt: (o) =>
        buildRoleSystemPrompt({
          role: o.role,
          repoPath: repoDir,
          auditDir,
          agentId: o.agentId,
          claimId: o.claimId,
          isProbe: o.isProbe,
          isChallenger: o.isChallenger,
          enableDynamicVerification: true,
        }),
      getSkillsForRole: () => [],
    });

    await orchestrator.start();

    // 1. Two-step cancel_agent confirmation worked
    expect(firstCancelResult.details.needsConfirmation).toBe(true);
    expect(firstCancelResult.details.ok).toBe(false);
    expect(firstCancelResult.content[0].text).toContain("Confirmation required before cancelling");
    expect(JSON.stringify(firstCancelResult.details.liveSnapshot)).toContain("src/auth.ts:1: check()");
    expect(secondCancelResult.details.ok).toBe(true);

    // 2. Blindspot Challenger physically hid notes/, received Challenger prompt, active-only facts, and bounded dispatch fields
    expect(challengerOpts).not.toBeNull();
    expect(challengerOpts!.hideNotesDir).toBe(true);
    expect(challengerOpts!.allowedNoteAgentId).toBeUndefined();
    expect(challengerOpts!.systemPrompt).toContain("Blindspot Challenger Mode (Negative Falsification)");
    expect(challengerOpts!.initialPrompt).toContain("Expected Observable**: Contradiction in auth middleware");
    expect(challengerOpts!.initialPrompt).toContain("Stop Condition**: Stop after checking all middleware call sites");
    expect(challengerOpts!.initialPrompt).toContain("Auth middleware assumed safe");
    expect(challengerOpts!.initialPrompt).not.toContain("Old disproven assumption");

    // 3. Lead supersede_fact tool succeeded
    expect(supersedeToolResult.details.ok).toBe(true);

    // 4. Both cancelled (inv-1) and failed (inv-2) wakeups salvaged written artifacts & last progress note!
    const allWakeText = leadWakeups.join("\n---\n");
    expect(allWakeText).toContain("Salvaged artifacts written before cancellation: facts/F-partial-inv1.md");
    expect(allWakeText).toContain("Found interesting middleware fallback");
    expect(allWakeText).toContain("Salvaged artifacts written before failure: facts/F-challenger-salvage.md");
    expect(allWakeText).toContain("Challenger spotted missing check");
  }, 15_000);

  it("3. Real Docker: Deterministic Replay computes SHA-256 of PoC & replay.log and embeds hashes into replay.log & REPORT.md", async () => {
    const dockerOk = (await detectStaticSandboxBackend("docker", true)) === "docker";
    if (!dockerOk) return;

    const runId = `v13-sha-${Date.now()}`;
    const runtime = new DockerVerifierRuntime({
      runId,
      repoPath: repoDir,
      auditDir,
      defaultImage: "node:22-slim",
    });

    try {
      const claimDir = path.join(auditDir, "verified", "C-001");
      await fs.mkdir(claimDir, { recursive: true });
      const pocContent = "#!/usr/bin/env bash\nset -euo pipefail\necho SHA_PROOF_OK\n";
      const pocPath = path.join(claimDir, "poc.sh");
      await fs.writeFile(pocPath, pocContent, "utf8");
      const expectedPocSha = crypto.createHash("sha256").update(pocContent, "utf8").digest("hex");

      const replay = await runtime.runDeterministicReplay({
        claimId: "C-001",
        pocRelPath: "/audit/verified/C-001/poc.sh",
        command: "bash /audit/verified/C-001/poc.sh",
      });

      expect(replay.passed).toBe(true);
      expect(replay.pocSha256).toBe(expectedPocSha);
      expect(replay.pocBytes).toBe(Buffer.byteLength(pocContent, "utf8"));
      expect(replay.replayLogSha256).toMatch(/^[0-9a-f]{64}$/);

      const replayLogDisk = await fs.readFile(path.join(claimDir, "replay.log"), "utf8");
      expect(replayLogDisk).toContain(`poc_sha256: ${expectedPocSha}`);
      expect(crypto.createHash("sha256").update(replayLogDisk, "utf8").digest("hex")).toBe(replay.replayLogSha256);

      // Persist verification record and check REPORT.md includes both SHA-256 hashes
      const store = new BlackboardStore(auditDir);
      await store.init();
      const claim = await store.submitClaim({
        authorId: "inv-1",
        title: "Demo verified vuln",
        severity: "high",
        content: "# [SEVERITY: high] Demo verified vuln\n`src/auth.ts:1`\n",
      });
      await store.recordVerificationResult({
        claimId: claim.id,
        verdict: "CONFIRMED",
        agentId: "ver-1",
        model: "test-model",
        tier: "L1",
        pocPath: "verified/C-001/poc.sh",
        pocCommand: "bash /audit/verified/C-001/poc.sh",
        pocSha256: replay.pocSha256,
        pocBytes: replay.pocBytes,
        replayExitCode: replay.exitCode,
        replayPassed: replay.passed,
        replayLogPath: replay.logPath,
        replayLogSha256: replay.replayLogSha256,
        summary: "Confirmed via replay.",
        reportMarkdown: "VERDICT: CONFIRMED\nSUMMARY: Confirmed.\n",
      });

      const claims = await store.listClaims(false);
      const report = generateAuditReport({
        config: makeTestConfig(repoDir, auditDir, runId),
        telemetry: new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 }).getSnapshot({
          activeAgents: 0,
          queuedAgents: 0,
          factsCount: 0,
          claims,
          sameFamilyWarning: false,
        }),
        facts: [],
        claims,
        leadSummary: "Confirmed.",
      });
      expect(report).toContain(expectedPocSha);
      expect(report).toContain(replay.replayLogSha256!);
    } finally {
      await runtime.cleanup();
    }
  }, 30_000);

  it("4. Git HEAD drift detection flags prior facts as reference_only on resumeAudit and startFreshRound", async () => {
    // Initialize a real git repo in repoDir with commit 1
    await execFileAsync("git", ["-C", repoDir, "init"]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.name", "Test"]);
    await execFileAsync("git", ["-C", repoDir, "add", "."]);
    await execFileAsync("git", ["-C", repoDir, "commit", "-m", "initial"]);
    const head1 = (await execFileAsync("git", ["-C", repoDir, "rev-parse", "HEAD"])).stdout.trim();

    const capturedPrompts: string[] = [];
    const runner = new FlintRunner({
      configPath: path.join(tmpRoot, "config.yaml"),
      runsDir: path.join(tmpRoot, "runs"),
      sessionFactory: async (opts) => ({
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        async prompt(msg) {
          capturedPrompts.push(msg);
          return "Done";
        },
        deliverPrompt: async () => "queued" as const,
        abort: async () => {},
        compact: async () => {},
        subscribe: () => () => {},
        dispose: async () => {},
      }),
    });

    // Run 1 at head1
    const run1 = await runner.startAudit({ repoPath: repoDir, auditDir, enableDynamicVerification: false });
    await run1.done;
    const savedMeta = await run1.blackboard.loadRunMeta();
    expect(savedMeta?.repoGitHead).toBe(head1);
    const branch = (await execFileAsync("git", ["-C", repoDir, "branch", "--show-current"])).stdout.trim();
    expect(savedMeta?.repoGitBranch).toBe(branch);
    expect((await runner.inspectRunDir(auditDir))?.summary.repoGitBranch).toBe(branch);

    // Advance target repo to commit 2
    await fs.writeFile(path.join(repoDir, "src", "auth.ts"), "export function check() { return false; }\n", "utf8");
    await execFileAsync("git", ["-C", repoDir, "add", "."]);
    await execFileAsync("git", ["-C", repoDir, "commit", "-m", "update auth"]);
    const head2 = (await execFileAsync("git", ["-C", repoDir, "rev-parse", "HEAD"])).stdout.trim();
    expect(head2).not.toBe(head1);

    // Resume at head2 -> Lead MUST receive REFERENCE_ONLY warning with both short SHAs
    capturedPrompts.length = 0;
    const resumed = await runner.resumeAudit(auditDir);
    await resumed.done;
    expect(capturedPrompts[0]).toContain("REFERENCE_ONLY — Target Git HEAD Changed");
    expect(capturedPrompts[0]).toContain(head1.slice(0, 12));
    expect(capturedPrompts[0]).toContain(head2.slice(0, 12));

    // Reset saved head back to head1 and verify startFreshRound also warns
    await resumed.blackboard.saveRunMeta({ repoGitHead: head1 });
    capturedPrompts.length = 0;
    const fresh = await runner.startFreshRound(auditDir, { enableDynamicVerification: false });
    await fresh.done;
    expect(capturedPrompts[0]).toContain("REFERENCE_ONLY — Target Git HEAD Changed");
    expect(capturedPrompts[0]).toContain(head1.slice(0, 12));
    expect(capturedPrompts[0]).toContain(head2.slice(0, 12));
  }, 15_000);

  it("5. markClaimDuplicate merges concurrent duplicate claims with strict guardrails, immutable file preservation, resume exclusion & report visibility", async () => {
    const eventBus = new AuditEventBus(auditDir, "v13-dup");
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();

    const c1 = await store.submitClaim({
      authorId: "inv-1",
      title: "Config-scope key leaks jwt_secret",
      severity: "critical",
      content: "# [SEVERITY: critical] Config-scope key leaks jwt_secret\n`src/auth.ts:1`\n",
    });
    const c2 = await store.submitClaim({
      authorId: "inv-2",
      title: "Concurrent duplicate jwt_secret leak via plugin path",
      severity: "high",
      content: "# [SEVERITY: high] Concurrent duplicate jwt_secret leak\n`src/auth.ts:1`\n",
    });
    const cRejected = await store.submitClaim({
      authorId: "inv-3",
      title: "False positive claim",
      severity: "low",
      content: "# [SEVERITY: low] False positive\n`src/auth.ts:1`\n",
    });
    await store.recordAdversaryResult({
      claimId: cRejected.id,
      claimVersion: 1,
      verdict: "REJECT",
      agentId: "adv-1",
      model: "other-model",
      family: "other",
      heterogeneous: true,
      sameFamilyWarning: false,
      summary: "Unreachable.",
      counterEvidenceAnchors: ["src/auth.ts:1"],
      reportMarkdown: "VERDICT: REJECT\nSUMMARY: Unreachable.\n",
    });

    // Guardrail 1: cannot self-merge
    await expect(
      store.markClaimDuplicate({ claimId: c2.id, duplicateOf: c2.id, reason: "self" }),
    ).rejects.toThrow("duplicate of itself");

    // Guardrail 2: cannot merge into a rejected claim
    await expect(
      store.markClaimDuplicate({ claimId: c2.id, duplicateOf: cRejected.id, reason: "bad target" }),
    ).rejects.toThrow("rejected");

    // Happy path: merge c2 into c1
    const merged = await store.markClaimDuplicate({
      claimId: c2.id,
      duplicateOf: c1.id,
      reason: "Same root cause and system-config entrypoint as C-001",
    });
    expect(merged.status).toBe("duplicate");
    expect(merged.duplicateOf).toBe(c1.id);

    // Original immutable .md file MUST still exist untouched on disk
    const rawDisk = await fs.readFile(c2.filePath, "utf8");
    expect(rawDisk).toContain("Concurrent duplicate jwt_secret leak");

    // Guardrail 3: cannot chain another duplicate into an already-duplicate claim
    const c4 = await store.submitClaim({
      authorId: "inv-4",
      title: "Third duplicate",
      severity: "medium",
      content: "# [SEVERITY: medium] Third duplicate\n`src/auth.ts:1`\n",
    });
    await expect(
      store.markClaimDuplicate({ claimId: c4.id, duplicateOf: c2.id, reason: "chain" }),
    ).rejects.toThrow("duplicate");

    // Guardrail 4: cannot mark a deterministically CONFIRMED claim as duplicate
    await store.recordVerificationResult({
      claimId: c1.id,
      verdict: "CONFIRMED",
      agentId: "ver-1",
      model: "test-model",
      tier: "L1",
      pocPath: "verified/C-001/poc.sh",
      pocCommand: "sh /audit/verified/C-001/poc.sh",
      replayPassed: true,
      replayExitCode: 0,
      summary: "Confirmed.",
      reportMarkdown: "VERDICT: CONFIRMED\n",
    });
    await expect(
      store.markClaimDuplicate({ claimId: c1.id, duplicateOf: c4.id, reason: "overwrite confirmed" }),
    ).rejects.toThrow("confirmed");

    // Resume scan excludes merged duplicate from pendingReviewClaims and lists it cleanly
    const scan = await store.scanForResume();
    expect(scan.pendingReviewClaims.map((c) => c.id)).toEqual([c4.id]);
    expect(scan.resumeBrief).toContain(`Merged / Duplicate Claims (1`);
    expect(scan.resumeBrief).toContain(`~~${c2.id}~~ -> ${c1.id}`);

    // Title index & telemetry reflect duplicate cleanly (not counted as pending)
    const idx = await store.getClaimsTitleIndex();
    expect(idx).toContain(`[high|duplicate->${c1.id}]`);
    const claims = await store.listClaims(false);
    const snap = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 }).getSnapshot({
      activeAgents: 0,
      queuedAgents: 0,
      factsCount: 0,
      claims,
      sameFamilyWarning: false,
    });
    expect(snap.claims.pending).toBe(1); // only c4

    // REPORT.md includes merged entry in section 5 transparently
    const report = generateAuditReport({
      config: makeTestConfig(repoDir, auditDir, "v13-dup"),
      telemetry: snap,
      facts: [],
      claims,
      leadSummary: "Done.",
    });
    expect(report).toContain(`已并入 **${c1.id}**`);
    expect(report).toContain(c2.relPath);
  });

  it("6. Honest deep directory telemetry, progressive role-scoped Active Facts index, and one-time coverage self-check (Wave 2 + no loop)", async () => {
    // Create a nested multi-subsystem repo mirroring real projects (e.g. AstrBot depth 3)
    const nestedRepo = path.join(tmpRoot, "nested-repo");
    const filesToCreate = [
      "astrbot/dashboard/routes.py",
      "astrbot/core/config/cfg.py",
      "astrbot/core/provider/p1.py",
      "astrbot/core/provider/p2.py",
      "astrbot/core/platform/qq.py",
      "astrbot/core/platform/lark.py",
      "astrbot/core/platform/dingtalk.py",
      "docs/readme.md",
    ];
    for (const rel of filesToCreate) {
      const abs = path.join(nestedRepo, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, "# stub\n", "utf8");
    }

    const telemetry = new TelemetryTracker({ repoPath: nestedRepo, budgetUsd: 0, wallClockMinutes: 0 });
    // Read cfg.py twice (idempotent check) and qq.py once
    telemetry.recordFileTouched(path.join(nestedRepo, "astrbot/core/config/cfg.py"));
    telemetry.recordFileTouched(path.join(nestedRepo, "astrbot/core/config/cfg.py"));
    telemetry.recordFileTouched(path.join(nestedRepo, "astrbot/core/platform/qq.py"));

    const snap = telemetry.getSnapshot({
      activeAgents: 0,
      queuedAgents: 0,
      factsCount: 1,
      claims: [],
      sameFamilyWarning: false,
    });
    expect(snap.touchedFilesCount).toBe(2);
    expect(snap.totalSourceFilesCount).toBe(8);
    // Partially-touched astrbot/core/ MUST drill down to expose untouched astrbot/core/provider/!
    expect(snap.untouchedDirs).toContain("astrbot/core/provider/");
    expect(snap.untouchedDirs).toContain("astrbot/dashboard/");
    expect(snap.untouchedDirs).toContain("docs/");
    expect(snap.untouchedDirs).not.toContain("astrbot/core/config/");

    const lowCov = telemetry.getLowCoverageDirs();
    expect(lowCov.some((d) => d.dir === "astrbot/core/provider/" && d.touched === 0 && d.total === 2)).toBe(true);
    expect(lowCov.some((d) => d.dir === "astrbot/core/platform/" && d.touched === 1 && d.total === 3)).toBe(true);
    expect(lowCov.some((d) => d.dir === "astrbot/core/config/")).toBe(false);
    // Everyday [Coverage] line stays clean & single-line without arbitrary top-N clipping;
    // full untruncated breakdown is delivered on-demand in Coverage Self-Check.
    expect(snap.formatted).toContain("read_touched=2/8 files | untouched_dirs=3");
    expect(snap.formatted).not.toContain("top_low_coverage=");

    // Now test progressive role-scoped Active Facts index + one-time self-check in AuditOrchestrator
    const runId = "v13-map-selfcheck";
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();

    await store.writeFact({
      authorId: "inv-0",
      slug: "attack-surface-map",
      title: "Global Attack Surface & Trust Boundary Map",
      content: "# Attack Surface Map\nSECRET_BODY_DO_NOT_INLINE\n- Auth: astrbot/dashboard/routes.py:1\n",
    });
    const staleFact = await store.writeFact({
      authorId: "inv-0",
      slug: "old-assumption",
      title: "Disproven stale assumption",
      content: "# Old assumption\n",
    });
    await store.supersedeFact({ factId: staleFact.id, supersededBy: "lead", reason: "Disproven" });

    const seenChildPrompts: Record<string, string> = {};
    const selfCheckPrompts: string[] = [];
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
              selfCheckPrompts.push(message);
              // Lead decides to dispatch a Wave 2 challenger on self-check!
              await leadTools.get("spawn_agent")!({
                role: "investigator",
                title: "Wave 2 provider blindspot check",
                brief: "Check astrbot/core/provider/ blindspot",
                challengeMode: true,
              });
              return "Dispatched Wave 2 challenger after coverage self-check.";
            }
            if (turn === 1) {
              await leadTools.get("spawn_agent")!({
                role: "investigator",
                title: "Wave 1 platform audit",
                brief: "Audit astrbot/core/platform/",
              });
              return "Wave 1 dispatched.";
            }
            if (message.includes("Child Completed") && message.includes("inv-1")) {
              await leadTools.get("spawn_agent")!({
                role: "adversary",
                claimId: "C-001",
                brief: "Falsify C-001",
              });
              return "Adversary dispatched.";
            }
            if (message.includes("Adversary Verdict for C-001")) {
              await leadTools.get("spawn_agent")!({
                role: "verifier",
                claimId: "C-001",
                brief: "Verify C-001",
              });
              return "Verifier dispatched.";
            }
            return "Final comprehensive audit summary.";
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
        async prompt(message) {
          seenChildPrompts[opts.agentId] = message;
          if (opts.agentId === "inv-1") {
            const cPath = path.join(auditDir, "claims", "C-platform-bug.md");
            await fs.writeFile(cPath, "# [SEVERITY: high] Platform bug\nAt astrbot/core/platform/qq.py:1\n", "utf8");
            opts.onBlackboardWrite?.("claim", "claims/C-platform-bug.md");
            return "Submitted C-001.";
          }
          if (opts.role === "adversary") {
            return "VERDICT: PASS\nCOUNTER_ANCHORS: none\nSUMMARY: Confirmed.";
          }
          if (opts.role === "verifier") {
            return "VERDICT: ENV_BLOCKED\nTIER: L1\nPOC_PATH: none\nPOC_COMMAND: none\nMISSING_DEPS: none\nSELF_CHECK: none\nSUMMARY: Env blocked for test.";
          }
          return "Wave 2 challenger done.";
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

    const dummySandboxRuntime = {
      prepareSnapshot: async () => {
        throw new Error("not used");
      },
      runDeterministicReplay: async () => ({
        passed: false,
        exitCode: 1,
        stdout: "",
        stderr: "",
        logPath: "",
        durationMs: 1,
      }),
      cleanup: async () => {},
    };

    const orchestrator = new AuditOrchestrator({
      config: makeTestConfig(nestedRepo, auditDir, runId),
      blackboard: store,
      eventBus,
      telemetry,
      sandboxRuntime: dummySandboxRuntime,
      sessionFactory,
      buildSystemPrompt: (o) =>
        buildRoleSystemPrompt({
          role: o.role,
          repoPath: nestedRepo,
          auditDir,
          agentId: o.agentId,
          claimId: o.claimId,
          isChallenger: o.isChallenger,
          enableDynamicVerification: true,
        }),
      getSkillsForRole: () => [],
    });

    const result = await orchestrator.start();

    // 1. Every role received the compact active facts index (title/path ONLY, never body, never superseded!)
    expect(seenChildPrompts["inv-1"]).toContain("Active Blackboard Facts Index (Read On Demand)");
    expect(seenChildPrompts["inv-1"]).toContain("Global Attack Surface & Trust Boundary Map");
    expect(seenChildPrompts["inv-1"]).not.toContain("SECRET_BODY_DO_NOT_INLINE");
    expect(seenChildPrompts["inv-1"]).not.toContain("Disproven stale assumption");

    expect(seenChildPrompts["adv-2"]).toContain("Navigation Coordinates ONLY");
    expect(seenChildPrompts["adv-2"]).toContain("Global Attack Surface & Trust Boundary Map");
    expect(seenChildPrompts["adv-2"]).not.toContain("SECRET_BODY_DO_NOT_INLINE");

    expect(seenChildPrompts["ver-3"]).toContain("Active Blackboard Facts Index (Read On Demand)");
    expect(seenChildPrompts["ver-3"]).toContain("runtime/config/DB layout");
    expect(seenChildPrompts["ver-3"]).toContain("Global Attack Surface & Trust Boundary Map");

    // 2. Coverage self-check fired EXACTLY ONCE, showed honest deep low-coverage dirs & active map,
    // allowed Lead to spawn Wave 2 challenger (inv-4), and exited cleanly afterwards without looping!
    expect(selfCheckPrompts).toHaveLength(1);
    expect(selfCheckPrompts[0]).toContain("Global Attack Surface & Trust Boundary Map");
    expect(selfCheckPrompts[0]).toContain("astrbot/core/provider/`: 0/2 files read");
    expect(selfCheckPrompts[0]).toContain("astrbot/core/platform/`: 1/3 files read");
    expect(seenChildPrompts["inv-4"]).toContain("Active Facts to Challenge Against Raw Source");
    expect(result.summary).toBe("Final comprehensive audit summary.");
  }, 15_000);

  it("7. Telemetry compresses single-child Java-style pass-through chains and returns full untruncated low-coverage dirs (>12)", async () => {
    const deepRepo = path.join(tmpRoot, "deep-java-repo");
    const files: string[] = [
      "src/main/java/com/acme/auth/LoginController.java",
      "src/main/java/com/acme/billing/PaymentService.java",
    ];
    for (let i = 1; i <= 15; i += 1) {
      files.push(`mod-${String(i).padStart(2, "0")}/handler.ts`);
    }
    for (const rel of files) {
      const abs = path.join(deepRepo, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, "// stub\n", "utf8");
    }

    const telemetry = new TelemetryTracker({ repoPath: deepRepo, budgetUsd: 0, wallClockMinutes: 0 });
    telemetry.recordFileTouched(path.join(deepRepo, "src/main/java/com/acme/auth/LoginController.java"));

    const snap = telemetry.getSnapshot({
      activeAgents: 0,
      queuedAgents: 0,
      factsCount: 0,
      claims: [],
      sameFamilyWarning: false,
    });

    // Pass-through chain `src/main/java/com/acme/` has 0 direct files & 1 child per hop,
    // so it does NOT burn MAX_REPORT_DEPTH=3 and still exposes untouched `billing/` at physical depth 6!
    expect(snap.untouchedDirs).toContain("src/main/java/com/acme/billing/");
    expect(snap.untouchedDirs).not.toContain("src/main/java/com/acme/auth/");

    // Default getLowCoverageDirs() MUST return all 16 untouched modules without any 12-item cap!
    const allLow = telemetry.getLowCoverageDirs();
    expect(allLow.length).toBe(16);
    expect(allLow.some((d) => d.dir === "src/main/java/com/acme/billing/")).toBe(true);
    expect(allLow.some((d) => d.dir === "mod-15/")).toBe(true);
  });
});
