import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus } from "../src/blackboard/events.js";
import { BlackboardStore, parseVerificationReport } from "../src/blackboard/store.js";
import {
  finalizeClaimVerification,
  parseUnifiedDiffFiles,
  reviewLocalFixPatchWithAdversary,
  validateLocalFixPatch,
} from "../src/blackboard/verification-finalize.js";
import { buildAuditConfig, createDefaultSavedConfig } from "../src/config.js";
import type { VerifierSandboxRuntime } from "../src/core-interfaces.js";
import { generateAuditReport } from "../src/report.js";
import { buildRoleSystemPrompt } from "../src/roles/contracts.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import type {
  AgentSession,
  AgentSessionFactory,
  AgentSessionOptions,
  SessionStreamEvent,
} from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import type { AuditConfig } from "../src/types.js";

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

function makeFakeSandboxRuntime(opts?: {
  replayPassed?: boolean;
  onReplay?: (claimId: string, command: string) => void;
}): VerifierSandboxRuntime {
  const passed = opts?.replayPassed ?? true;
  return {
    prepareSnapshot: async () => ({
      snapshotImage: "alpine:latest",
      baseImage: "alpine:latest",
      useInternalNetwork: false,
      logPath: "verified/_env/snap.log",
      cached: true,
    }),
    getPreparedSnapshot: () => undefined,
    runDeterministicReplay: async (input) => {
      opts?.onReplay?.(input.claimId, input.command);
      return {
        passed,
        exitCode: passed ? 0 : 1,
        stdout: passed ? "OK" : "",
        stderr: passed ? "" : "FAILED",
        logPath: `verified/${input.claimId}/replay.log`,
        pocSha256: "a".repeat(64),
        pocBytes: 128,
        replayLogSha256: "b".repeat(64),
        durationMs: 10,
      };
    },
    releaseClaimContainer: async () => {},
    cleanup: async () => {},
  };
}

const VALID_UPSTREAM_PATCH = [
  "--- a/libtiff/tif_color.c",
  "+++ b/libtiff/tif_color.c",
  "@@ -217,3 +217,4 @@",
  "     if (y < 0)",
  "         y = 0;",
  "+    if (y > 255) y = 255;",
  "     return y;",
  "",
].join("\n");

describe("Flint V1.13 Controlled Shadowed-Vulnerability Verification (after_local_fixes)", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v113-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    await fs.mkdir(path.join(repoDir, "libtiff"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "libtiff", "tif_color.c"), "int clamp(int y){return y;}\n", "utf8");
    await fs.writeFile(path.join(repoDir, "libtiff", "tif_getimage.c"), "int decode(int x){return x;}\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. parseUnifiedDiffFiles parses valid unified diffs, ignores ---/+++ inside hunks, and rejects binary/symlink/traversal", () => {
    const ok = parseUnifiedDiffFiles(VALID_UPSTREAM_PATCH);
    expect(ok.ok).toBe(true);
    expect(ok.files).toEqual(["libtiff/tif_color.c"]);

    // Inside a hunk, deleted `--count` renders as `--- count` and added `++idx` renders as `+++ idx`.
    // Hunk line-count tracking MUST NOT misparse them as extra file headers!
    const hunkWithDecrement = [
      "--- a/libtiff/tif_color.c",
      "+++ b/libtiff/tif_color.c",
      "@@ -10,3 +10,3 @@",
      " int f() {",
      "--- count;",
      "+++ idx;",
      " }",
    ].join("\n");
    const parsedHunk = parseUnifiedDiffFiles(hunkWithDecrement);
    expect(parsedHunk.ok).toBe(true);
    expect(parsedHunk.files).toEqual(["libtiff/tif_color.c"]);

    // Reject empty, hunkless, binary, symlink mode, traversal, absolute path, and escaping rename
    expect(parseUnifiedDiffFiles("").ok).toBe(false);
    expect(parseUnifiedDiffFiles("--- a/libtiff/tif_color.c\n+++ b/libtiff/tif_color.c\n").ok).toBe(false);
    expect(parseUnifiedDiffFiles("GIT binary patch\nliteral 4\n").ok).toBe(false);
    expect(parseUnifiedDiffFiles("Binary files a/foo and b/foo differ\n").ok).toBe(false);
    expect(
      parseUnifiedDiffFiles(
        "diff --git a/libtiff/tif_color.c b/libtiff/tif_color.c\nnew file mode 120000\n--- /dev/null\n+++ b/libtiff/tif_color.c\n@@ -0,0 +1 @@\n+/etc/passwd\n",
      ).ok,
    ).toBe(false);
    expect(
      parseUnifiedDiffFiles(
        "--- a/../../etc/passwd\n+++ b/../../etc/passwd\n@@ -1 +1 @@\n-root\n+x\n",
      ).ok,
    ).toBe(false);
    expect(
      parseUnifiedDiffFiles(
        "--- /etc/passwd\n+++ /etc/passwd\n@@ -1 +1 @@\n-root\n+x\n",
      ).ok,
    ).toBe(false);
    expect(
      parseUnifiedDiffFiles(
        "diff --git a/libtiff/tif_color.c b/libtiff/tif_color.c\nrename from libtiff/tif_color.c\nrename to ../escape.c\n@@ -1 +1 @@\n-a\n+b\n",
      ).ok,
    ).toBe(false);
  });

  it("2. parseVerificationReport parses SOURCE_BASIS, MASKED_BY, LOCAL_FIX_PATCH, and BLOCK_REASON headers", () => {
    const parsedAfterFix = parseVerificationReport(
      [
        "VERDICT: CONFIRMED",
        "TIER: L2",
        "PROOF_MODE: direct_import",
        "SOURCE_BASIS: after_local_fixes",
        "MASKED_BY: C-008",
        "LOCAL_FIX_PATCH: /audit/verified/C-003/masking-fix.patch",
        "POC_PATH: verified/C-003/poc.sh",
        "POC_COMMAND: sh /audit/verified/C-003/poc.sh",
        "SUMMARY: Reproduced downstream heap overflow after locally fixing C-008.",
      ].join("\n"),
    );
    expect(parsedAfterFix.sourceBasis).toBe("after_local_fixes");
    expect(parsedAfterFix.maskedByClaimId).toBe("C-008");
    expect(parsedAfterFix.localFixPatchPath).toBe("verified/C-003/masking-fix.patch");

    const parsedMasked = parseVerificationReport(
      [
        "VERDICT: ENV_BLOCKED",
        "TIER: L2",
        "BLOCK_REASON: masked",
        "MASKED_BY: C-008",
        "SUMMARY: Aborted at libtiff/tif_color.c:219 before reaching libtiff/tif_getimage.c:1304.",
      ].join("\n"),
    );
    expect(parsedMasked.verdict).toBe("ENV_BLOCKED");
    expect(parsedMasked.blockReason).toBe("masked");
    expect(parsedMasked.maskedByClaimId).toBe("C-008");
  });

  it("3. validateLocalFixPatch enforces Gate 1 (confirmed MASKED_BY) and Gate 2 (patch containment, symlink defense, anchor scope)", async () => {
    const store = new BlackboardStore(auditDir);
    await store.init();

    const c1 = await store.submitClaim({
      title: "Upstream crash in tif_color",
      severity: "high",
      authorId: "inv-1",
      content: "# [SEVERITY: high] Upstream crash\nAnchor: `libtiff/tif_color.c:219`\n",
    });
    const c2 = await store.submitClaim({
      title: "Shadowed crash in tif_getimage",
      severity: "high",
      authorId: "inv-1",
      content: "# [SEVERITY: high] Shadowed crash\nAnchor: `libtiff/tif_getimage.c:1304`\n",
    });

    await fs.mkdir(path.join(auditDir, "verified", c2.id), { recursive: true });
    const patchAbs = path.join(auditDir, "verified", c2.id, "masking-fix.patch");
    await fs.writeFile(patchAbs, VALID_UPSTREAM_PATCH, "utf8");

    // Gate 1: Rejects self-reference, nonexistent claim, and unconfirmed MASKED_BY
    expect(
      (await validateLocalFixPatch({ blackboard: store, claimId: c2.id, maskedByClaimId: c2.id, localFixPatchPath: `verified/${c2.id}/masking-fix.patch` })).ok,
    ).toBe(false);
    expect(
      (await validateLocalFixPatch({ blackboard: store, claimId: c2.id, maskedByClaimId: "C-999", localFixPatchPath: `verified/${c2.id}/masking-fix.patch` })).ok,
    ).toBe(false);
    const unconfirmedRes = await validateLocalFixPatch({
      blackboard: store,
      claimId: c2.id,
      maskedByClaimId: c1.id,
      localFixPatchPath: `verified/${c2.id}/masking-fix.patch`,
    });
    expect(unconfirmedRes.ok).toBe(false);
    expect(unconfirmedRes.error).toMatch(/not yet CONFIRMED/i);

    // Confirm c1
    await store.recordVerificationResult({
      claimId: c1.id,
      verdict: "CONFIRMED",
      agentId: "ver-1",
      model: "step-5",
      tier: "L2",
      replayPassed: true,
      replayExitCode: 0,
      summary: "Confirmed upstream OOB write at tif_color.c:219.",
      reportMarkdown: "VERDICT: CONFIRMED\nSUMMARY: ok\n",
    });

    // Gate 2: Rejects patch outside verified/<claimId>/ and reserved meta files
    expect(
      (await validateLocalFixPatch({ blackboard: store, claimId: c2.id, maskedByClaimId: c1.id, localFixPatchPath: `verified/${c1.id}/masking-fix.patch` })).ok,
    ).toBe(false);
    expect(
      (await validateLocalFixPatch({ blackboard: store, claimId: c2.id, maskedByClaimId: c1.id, localFixPatchPath: `verified/${c2.id}/adversary.md` })).ok,
    ).toBe(false);

    // Gate 2: Rejects intra-/audit symlink redirection escaping verified/<claimId>/
    await fs.mkdir(path.join(auditDir, "verified", c1.id), { recursive: true });
    const outsidePatch = path.join(auditDir, "verified", c1.id, "other.patch");
    await fs.writeFile(outsidePatch, VALID_UPSTREAM_PATCH, "utf8");
    const symPatch = path.join(auditDir, "verified", c2.id, "sym.patch");
    await fs.symlink(outsidePatch, symPatch);
    const symRes = await validateLocalFixPatch({
      blackboard: store,
      claimId: c2.id,
      maskedByClaimId: c1.id,
      localFixPatchPath: `verified/${c2.id}/sym.patch`,
    });
    expect(symRes.ok).toBe(false);
    expect(symRes.error).toMatch(/unsafe link|resolves outside/i);

    // Gate 2: Rejects patch touching a file outside confirmed MASKED_BY anchors (e.g. modifying downstream target!)
    const cheatingPatch = [
      "--- a/libtiff/tif_getimage.c",
      "+++ b/libtiff/tif_getimage.c",
      "@@ -1 +1 @@",
      "-int decode(int x){return x;}",
      "+int decode(int x){return *(int*)0;}",
    ].join("\n");
    await fs.writeFile(path.join(auditDir, "verified", c2.id, "cheat.patch"), cheatingPatch, "utf8");
    const scopeRes = await validateLocalFixPatch({
      blackboard: store,
      claimId: c2.id,
      maskedByClaimId: c1.id,
      localFixPatchPath: `verified/${c2.id}/cheat.patch`,
    });
    expect(scopeRes.ok).toBe(false);
    expect(scopeRes.error).toMatch(/outside confirmed MASKED_BY/i);

    // Gate 1 + Gate 2 PASS with exact SHA-256
    const good = await validateLocalFixPatch({
      blackboard: store,
      claimId: c2.id,
      maskedByClaimId: c1.id,
      localFixPatchPath: `verified/${c2.id}/masking-fix.patch`,
    });
    expect(good.ok).toBe(true);
    expect(good.maskedByClaimId).toBe(c1.id);
    expect(good.patchRelPath).toBe(`verified/${c2.id}/masking-fix.patch`);
    expect(good.patchSha256).toBe(
      crypto.createHash("sha256").update(VALID_UPSTREAM_PATCH, "utf8").digest("hex"),
    );
  });

  it("4. reviewLocalFixPatchWithAdversary enforces zero-tool/hidden-notes isolation and fails closed on invalid/ambiguous/error", async () => {
    const capturedOpts: AgentSessionOptions[] = [];
    const makeFactory = (replyOrError: string | Error): AgentSessionFactory => {
      return async (opts) => {
        capturedOpts.push(opts);
        const listeners: Array<(ev: SessionStreamEvent) => void> = [];
        const session: AgentSession = {
          agentId: opts.agentId,
          subscribe: (fn) => {
            listeners.push(fn);
            return () => {};
          },
          prompt: async () => {
            for (const fn of listeners) {
              fn({
                type: "usage",
                usage: {
                  inputTokens: 100,
                  outputTokens: 20,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  costUsd: 0.002,
                  pricingKnown: true,
                },
              });
            }
            if (replyOrError instanceof Error) throw replyOrError;
            return replyOrError;
          },
          deliverPrompt: async () => {},
          abort: async () => {},
          dispose: async () => {},
        };
        return session;
      };
    };

    const reviewInput = {
      claimId: "C-002",
      claimTitle: "Downstream overflow",
      claimAnchors: ["libtiff/tif_getimage.c:1304"],
      maskedByClaimId: "C-001",
      maskedByTitle: "Upstream overflow",
      maskedBySummary: "OOB write at tif_color.c:219",
      maskedByAnchors: ["libtiff/tif_color.c:219"],
      patchRelPath: "verified/C-002/masking-fix.patch",
      patchContent: VALID_UPSTREAM_PATCH,
      pocCommand: "sh /audit/verified/C-002/poc.sh",
    };
    const adversaryModel = { provider: "openai", model: "test-adv" };

    let trackedCost = 0;
    const valid = await reviewLocalFixPatchWithAdversary({
      sessionFactory: makeFactory("VERDICT: PATCH_VALID\nSUMMARY: Narrowly clamps y for C-001 without altering downstream logic."),
      repoPath: repoDir,
      auditDir,
      adversaryModel,
      review: reviewInput,
      onUsage: (_id, u) => {
        trackedCost += u.costUsd;
      },
    });
    expect(valid.approved).toBe(true);
    expect(trackedCost).toBeCloseTo(0.002, 6);
    expect(capturedOpts[0].disableNativeTools).toBe(true);
    expect(capturedOpts[0].hideNotesDir).toBe(true);
    expect(capturedOpts[0].allowFactWrite).toBe(false);
    expect(capturedOpts[0].allowClaimWrite).toBe(false);
    expect(capturedOpts[0].allowVerifiedWrite).toBe(false);

    const invalid = await reviewLocalFixPatchWithAdversary({
      sessionFactory: makeFactory("VERDICT: PATCH_INVALID\nSUMMARY: Patch weakens unrelated auth guard."),
      repoPath: repoDir,
      auditDir,
      adversaryModel,
      review: reviewInput,
    });
    expect(invalid.approved).toBe(false);
    expect(invalid.summary).toMatch(/auth guard/i);

    const ambiguous = await reviewLocalFixPatchWithAdversary({
      sessionFactory: makeFactory("Looks maybe fine to me."),
      repoPath: repoDir,
      auditDir,
      adversaryModel,
      review: reviewInput,
    });
    expect(ambiguous.approved).toBe(false);
    expect(ambiguous.summary).toMatch(/fail-closed/i);

    const errored = await reviewLocalFixPatchWithAdversary({
      sessionFactory: makeFactory(new Error("upstream 503")),
      repoPath: repoDir,
      auditDir,
      adversaryModel,
      review: reviewInput,
    });
    expect(errored.approved).toBe(false);
    expect(errored.summary).toMatch(/fail-closed.*503/i);
  });

  it("5. finalizeClaimVerification enforces all 4 gates, preserves original zero-overhead path, and records ENV_BLOCKED (masked)", async () => {
    const store = new BlackboardStore(auditDir);
    await store.init();
    const eventBus = new AuditEventBus(auditDir, "test-v113");

    const c1 = await store.submitClaim({
      title: "Upstream crash in tif_color",
      severity: "high",
      authorId: "inv-1",
      content: "# [SEVERITY: high] Upstream crash\nAnchor: `libtiff/tif_color.c:219`\n",
    });
    const c2 = await store.submitClaim({
      title: "Shadowed crash in tif_getimage",
      severity: "high",
      authorId: "inv-1",
      content: "# [SEVERITY: high] Shadowed crash\nAnchor: `libtiff/tif_getimage.c:1304`\n",
    });

    // Step A: Original claim verification NEVER calls reviewLocalFixPatch and sets sourceBasis="original"
    let reviewCalls = 0;
    let replayCalls = 0;
    const sandbox = makeFakeSandboxRuntime({
      replayPassed: true,
      onReplay: () => {
        replayCalls += 1;
      },
    });
    const out1 = await finalizeClaimVerification({
      blackboard: store,
      eventBus,
      sandboxRuntime: sandbox,
      claimId: c1.id,
      agentId: "ver-1",
      model: "step-5",
      rawText: [
        "VERDICT: CONFIRMED",
        "TIER: L2",
        "PROOF_MODE: direct_import",
        "POC_PATH: verified/C-001/poc.sh",
        "POC_COMMAND: sh /audit/verified/C-001/poc.sh",
        "SUMMARY: Upstream bug confirmed on unmodified /repo.",
      ].join("\n"),
      reviewLocalFixPatch: async () => {
        reviewCalls += 1;
        return { approved: true, summary: "should not run" };
      },
    });
    expect(out1.kind).toBe("recorded");
    if (out1.kind === "recorded") {
      expect(out1.record.verdict).toBe("CONFIRMED");
      expect(out1.record.sourceBasis).toBe("original");
    }
    expect(reviewCalls).toBe(0);
    expect(replayCalls).toBe(1);

    // Step B: Masked ENV_BLOCKED records blockReason="masked" cleanly
    const outMasked = await finalizeClaimVerification({
      blackboard: store,
      eventBus,
      sandboxRuntime: sandbox,
      claimId: c2.id,
      agentId: "ver-2",
      model: "step-5",
      rawText: [
        "VERDICT: ENV_BLOCKED",
        "TIER: L2",
        "BLOCK_REASON: masked",
        "MASKED_BY: C-001",
        "SUMMARY: Execution aborts at libtiff/tif_color.c:219 before reaching libtiff/tif_getimage.c:1304.",
      ].join("\n"),
    });
    expect(outMasked.kind).toBe("recorded");
    if (outMasked.kind === "recorded") {
      expect(outMasked.record.verdict).toBe("ENV_BLOCKED");
      expect(outMasked.record.blockReason).toBe("masked");
      expect(outMasked.record.maskedByClaimId).toBe("C-001");
      expect(outMasked.summary).toContain("ENV_BLOCKED (masked)");
    }

    // Write valid patch for C-002
    await fs.mkdir(path.join(auditDir, "verified", c2.id), { recursive: true });
    await fs.writeFile(path.join(auditDir, "verified", c2.id, "masking-fix.patch"), VALID_UPSTREAM_PATCH, "utf8");

    // Step C: Gate 3 rejects PATCH_INVALID BEFORE replay even runs!
    const afterFixRaw = [
      "VERDICT: CONFIRMED",
      "TIER: L2",
      "PROOF_MODE: direct_import",
      "SOURCE_BASIS: after_local_fixes",
      "MASKED_BY: C-001",
      "LOCAL_FIX_PATCH: verified/C-002/masking-fix.patch",
      "POC_PATH: verified/C-002/poc.sh",
      "POC_COMMAND: sh /audit/verified/C-002/poc.sh",
      "SUMMARY: Reproduced C-002 after patching C-001.",
    ].join("\n");
    const outRejectedPatch = await finalizeClaimVerification({
      blackboard: store,
      eventBus,
      sandboxRuntime: sandbox,
      claimId: c2.id,
      agentId: "ver-3",
      model: "step-5",
      rawText: afterFixRaw,
      reviewLocalFixPatch: async () => {
        reviewCalls += 1;
        return { approved: false, summary: "Patch modifies unrelated logic." };
      },
    });
    expect(reviewCalls).toBe(1);
    expect(replayCalls).toBe(1); // Replay was NOT run when Adversary rejected patch!
    expect(outRejectedPatch.kind).toBe("recorded");
    if (outRejectedPatch.kind === "recorded") {
      expect(outRejectedPatch.record.verdict).toBe("ENV_BLOCKED");
      expect(outRejectedPatch.record.blockReason).toBe("harness");
      expect(outRejectedPatch.record.sourceBasis).toBeUndefined();
      expect(outRejectedPatch.record.summary).toMatch(/independent Adversary rejected local fix patch/i);
    }

    // Step D: All 4 gates pass -> CONFIRMED with full after_local_fixes provenance
    const outApproved = await finalizeClaimVerification({
      blackboard: store,
      eventBus,
      sandboxRuntime: sandbox,
      claimId: c2.id,
      agentId: "ver-4",
      model: "step-5",
      rawText: afterFixRaw,
      reviewLocalFixPatch: async () => {
        reviewCalls += 1;
        return { approved: true, summary: "Minimal bounds clamp strictly fixing C-001." };
      },
    });
    expect(reviewCalls).toBe(2);
    expect(replayCalls).toBe(2);
    expect(outApproved.kind).toBe("recorded");
    if (outApproved.kind === "recorded") {
      expect(outApproved.record.verdict).toBe("CONFIRMED");
      expect(outApproved.record.sourceBasis).toBe("after_local_fixes");
      expect(outApproved.record.maskedByClaimId).toBe("C-001");
      expect(outApproved.record.localFixPatchPath).toBe("verified/C-002/masking-fix.patch");
      expect(outApproved.record.localFixPatchSha256).toHaveLength(64);
      expect(outApproved.record.localFixPatchReviewSummary).toBe(
        "Minimal bounds clamp strictly fixing C-001.",
      );
      expect(outApproved.summary).toContain("[after_local_fixes: masked by C-001]");
    }
  });

  it("6. End-to-end Orchestrator workflow: masked ENV_BLOCKED -> confirm upstream -> respawn Verifier with Already-Confirmed Claims -> Adversary diff review -> CONFIRMED & REPORT.md", async () => {
    const config = makeTestConfig(repoDir, auditDir, "run-v113-e2e");
    const store = new BlackboardStore(auditDir);
    await store.init();
    const eventBus = new AuditEventBus(auditDir, config.runId);
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });
    const sandbox = makeFakeSandboxRuntime({ replayPassed: true });

    // Pre-populate two adversary-PASS claims: C-001 (masking) and C-002 (shadowed)
    const c1 = await store.submitClaim({
      title: "Upstream OOB write in tif_color.c",
      severity: "high",
      authorId: "inv-1",
      content: "# [SEVERITY: high] Upstream OOB write\nAnchor: `libtiff/tif_color.c:219`\n",
    });
    const c2 = await store.submitClaim({
      title: "Downstream heap OOB write in tif_getimage.c",
      severity: "high",
      authorId: "inv-1",
      content: "# [SEVERITY: high] Downstream heap OOB write\nAnchor: `libtiff/tif_getimage.c:1304`\n",
    });
    for (const c of [c1, c2]) {
      await store.recordAdversaryResult({
        claimId: c.id,
        claimVersion: 1,
        verdict: "PASS",
        agentId: "adv-1",
        model: "adv-model",
        family: "anthropic",
        heterogeneous: true,
        sameFamilyWarning: false,
        summary: "Verified statically reachable.",
        counterEvidenceAnchors: [],
        reportMarkdown: "VERDICT: PASS\nSUMMARY: ok\n",
      });
    }

    let c2VerifierAttempt = 0;
    let c2SecondPrompt = "";
    let patchReviewTriggered = false;
    let leadStep = 0;

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const spawnTool = opts.customTools.find((t) => t.name === "spawn_agent");
      const session: AgentSession = {
        agentId: opts.agentId,
        subscribe: () => () => {},
        prompt: async (text) => {
          if (opts.role === "lead") {
            leadStep += 1;
            if (leadStep === 1) {
              // Dispatch shadowed C-002 FIRST (wrong order!)
              await spawnTool!.execute("tc-1", { role: "verifier", claimId: c2.id, brief: "Verify C-002" });
              return "Dispatched C-002 verifier.";
            }
            if (leadStep === 2) {
              // Woken by C-002 ENV_BLOCKED (masked) -> confirm upstream C-001 first!
              expect(text).toContain("ENV_BLOCKED (masked)");
              await spawnTool!.execute("tc-2", { role: "verifier", claimId: c1.id, brief: "Verify upstream C-001" });
              return "Dispatched upstream C-001 verifier.";
            }
            if (leadStep === 3) {
              // Woken by C-001 CONFIRMED -> respawn C-002 verifier under after_local_fixes!
              expect(text).toContain("CONFIRMED");
              await spawnTool!.execute("tc-3", {
                role: "verifier",
                claimId: c2.id,
                brief: "Upstream C-001 is now CONFIRMED; verify C-002 under after_local_fixes.",
              });
              return "Respawned C-002 verifier.";
            }
            return "All verification complete.";
          }

          if (opts.role === "adversary" && opts.agentId.startsWith("patch-review-")) {
            patchReviewTriggered = true;
            expect(opts.disableNativeTools).toBe(true);
            expect(opts.hideNotesDir).toBe(true);
            expect(text).toContain("libtiff/tif_color.c");
            return "VERDICT: PATCH_VALID\nSUMMARY: Minimal clamp for C-001 only.";
          }

          if (opts.role === "verifier" && opts.targetClaimId === c1.id) {
            return [
              "VERDICT: CONFIRMED",
              "TIER: L2",
              "PROOF_MODE: direct_import",
              "POC_PATH: verified/C-001/poc.sh",
              "POC_COMMAND: sh /audit/verified/C-001/poc.sh",
              "SUMMARY: Upstream C-001 confirmed.",
            ].join("\n");
          }

          if (opts.role === "verifier" && opts.targetClaimId === c2.id) {
            c2VerifierAttempt += 1;
            if (c2VerifierAttempt === 1) {
              return [
                "VERDICT: ENV_BLOCKED",
                "TIER: L2",
                "BLOCK_REASON: masked",
                "MASKED_BY: none",
                "SUMMARY: Aborted at libtiff/tif_color.c:219 before reaching libtiff/tif_getimage.c:1304.",
              ].join("\n");
            }
            c2SecondPrompt = text;
            await fs.mkdir(path.join(auditDir, "verified", c2.id), { recursive: true });
            await fs.writeFile(
              path.join(auditDir, "verified", c2.id, "masking-fix.patch"),
              VALID_UPSTREAM_PATCH,
              "utf8",
            );
            return [
              "VERDICT: CONFIRMED",
              "TIER: L2",
              "PROOF_MODE: direct_import",
              "SOURCE_BASIS: after_local_fixes",
              "MASKED_BY: C-001",
              "LOCAL_FIX_PATCH: verified/C-002/masking-fix.patch",
              "OBSERVED_IMPACT: ASan heap-buffer-overflow at tif_getimage.c:1304",
              "NEGATIVE_CONTROL: Clean 2x2 TIFF decodes without error after fixing C-001",
              "POC_PATH: verified/C-002/poc.sh",
              "POC_COMMAND: sh /audit/verified/C-002/poc.sh",
              "SUMMARY: Confirmed C-002 after minimal local fix for C-001.",
            ].join("\n");
          }

          return "done";
        },
        deliverPrompt: async () => {},
        abort: async () => {},
        dispose: async () => {},
      };
      return session;
    };

    const orchestrator = new AuditOrchestrator({
      config,
      blackboard: store,
      eventBus,
      telemetry,
      sessionFactory,
      sandboxRuntime: sandbox,
      buildSystemPrompt: ({ role, agentId, claimId, isProbe, isChallenger }) =>
        buildRoleSystemPrompt({
          role,
          repoPath: "/repo",
          auditDir: "/audit",
          agentId,
          claimId,
          isProbe,
          isChallenger,
          enableDynamicVerification: true,
        }),
      getSkillsForRole: () => [],
    });

    await orchestrator.start("Run masked verification E2E");

    expect(c2VerifierAttempt).toBe(2);
    expect(c2SecondPrompt).toContain("Already-Confirmed Claims");
    expect(c2SecondPrompt).toContain("C-001: Upstream OOB write in tif_color.c (libtiff/tif_color.c:219)");
    expect(patchReviewTriggered).toBe(true);

    const claims = await store.listClaims(true);
    const finalC1 = claims.find((c) => c.id === c1.id)!;
    const finalC2 = claims.find((c) => c.id === c2.id)!;
    expect(finalC1.status).toBe("confirmed");
    expect(finalC1.verification?.sourceBasis).toBe("original");
    expect(finalC2.status).toBe("confirmed");
    expect(finalC2.verification?.sourceBasis).toBe("after_local_fixes");
    expect(finalC2.verification?.maskedByClaimId).toBe(c1.id);
    expect(finalC2.verification?.localFixPatchPath).toBe(`verified/${c2.id}/masking-fix.patch`);
    expect(finalC2.verification?.localFixPatchReviewSummary).toBe("Minimal clamp for C-001 only.");

    // Also add a still-masked claim C-003 to test REPORT.md rendering for both states
    const c3 = await store.submitClaim({
      title: "Still-masked crash",
      severity: "medium",
      authorId: "inv-1",
      content: "# [SEVERITY: medium] Still-masked crash\nAnchor: `libtiff/tif_getimage.c:1400`\n",
    });
    await store.recordVerificationResult({
      claimId: c3.id,
      verdict: "ENV_BLOCKED",
      blockReason: "masked",
      maskedByClaimId: c1.id,
      agentId: "ver-9",
      model: "step-5",
      tier: "L2",
      summary: "Blocked by upstream C-001.",
      reportMarkdown: "VERDICT: ENV_BLOCKED\nBLOCK_REASON: masked\nSUMMARY: blocked\n",
    });

    const reportMd = generateAuditReport({
      config,
      telemetry: telemetry.getSnapshot({
        activeAgents: 0,
        queuedAgents: 0,
        factsCount: 0,
        claims: await store.listClaims(true),
        sameFamilyWarning: false,
      }),
      facts: [],
      claims: await store.listClaims(true),
      leadSummary: "Done.",
    });
    expect(reportMd).toContain("含 1 条修复前置漏洞后复现");
    expect(reportMd).toContain("1 条前置漏洞遮蔽待解封项");
    expect(reportMd).toContain("（修复前置 C-001 后）");
    expect(reportMd).toContain("`ENV_BLOCKED (前置遮蔽: C-001)`");
    expect(reportMd).toContain("前置修复补丁");
    expect(reportMd).toContain("补丁独立复核");
    expect(reportMd).toContain("Minimal clamp for C-001 only.");
  });
});
