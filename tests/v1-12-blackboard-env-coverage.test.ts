import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus } from "../src/blackboard/events.js";
import { BlackboardStore } from "../src/blackboard/store.js";
import { buildAuditConfig, createDefaultSavedConfig } from "../src/config.js";
import { buildRoleSystemPrompt } from "../src/roles/contracts.js";
import { createFlintOperations } from "../src/sandbox/operations.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import type { AgentSession, AgentSessionFactory, SessionStreamEvent } from "../src/session/types.js";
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
      enableDynamicVerification: false,
      freshRound: false,
    },
    createDefaultSavedConfig(),
    runId,
  );
}

describe("Flint V1.12 Blackboard Flat-Markdown Guard, /env/* Prompt Visibility & Full-Facts Coverage Review", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v112-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "app.ts"), "export const ok = true;\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. Operations write guard rejects non-.md files, dotfiles, and nested subdirectories in /audit/claims/ and /audit/facts/", async () => {
    const store = new BlackboardStore(auditDir);
    await store.init();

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

    // Reject script files, dotfiles, and nested subdirectories inside /audit/claims/
    await expect(ops.write.writeFile("/audit/claims/C-001-reproduce.py", "print(1)")).rejects.toThrow(
      /top-level Markdown claim files/i,
    );
    await expect(ops.write.writeFile("/audit/claims/C-001.sh", "#!/bin/sh\n")).rejects.toThrow(
      /top-level Markdown claim files/i,
    );
    await expect(ops.write.writeFile("/audit/claims/repro/C-001.md", "# nested")).rejects.toThrow(
      /top-level Markdown claim files/i,
    );
    await expect(ops.write.writeFile("/audit/claims/.hidden.md", "# hidden")).rejects.toThrow(
      /hidden or engine index/i,
    );

    // Reject script files, dotfiles, and nested subdirectories inside /audit/facts/
    await expect(ops.write.writeFile("/audit/facts/helper.py", "print(1)")).rejects.toThrow(
      /top-level Markdown files/i,
    );
    await expect(ops.write.writeFile("/audit/facts/nested/F-001.md", "# nested")).rejects.toThrow(
      /top-level Markdown files/i,
    );
    await expect(ops.write.writeFile("/audit/facts/.hidden.md", "# hidden")).rejects.toThrow(
      /hidden or engine index/i,
    );

    // Legitimate top-level Markdown files succeed cleanly
    await ops.write.writeFile("/audit/facts/F-invariants.md", "# Core invariants\n`src/app.ts:1`\n");
    await ops.write.writeFile(
      "/audit/claims/C-real-bug.md",
      "# [SEVERITY: high] Real Bug\nATTACKER_CLASS: external_unauth\nDEFAULT_CONFIG: true\nCONFIG_PRECONDITION: none\n",
    );
    await ops.write.writeFile(
      "/audit/claims/C-001.v2.md",
      "RESUBMIT_OF: C-001\n# [SEVERITY: high] Real Bug v2\n",
    );
  });

  it("2. BlackboardStore rejects non-.md / nested external writes and skips directory entries cleanly on reconcile", async () => {
    const store = new BlackboardStore(auditDir);
    await store.init();

    await fs.writeFile(path.join(auditDir, "claims", "C-bad.py"), "print(1)\n", "utf8");
    await fs.mkdir(path.join(auditDir, "claims", "repro"), { recursive: true });
    await fs.writeFile(path.join(auditDir, "claims", "repro", "C-nested.md"), "# nested\n", "utf8");
    await fs.mkdir(path.join(auditDir, "claims", "weird.md"), { recursive: true });
    await fs.mkdir(path.join(auditDir, "facts", "weird-dir.md"), { recursive: true });

    await expect(store.indexExternalClaimWrite("claims/C-bad.py", "inv-1", "openai")).rejects.toThrow(
      /top-level Markdown file/i,
    );
    await expect(store.indexExternalClaimWrite("claims/repro/C-nested.md", "inv-1", "openai")).rejects.toThrow(
      /top-level Markdown file/i,
    );
    await expect(store.indexExternalFactWrite("facts/sub/F-nested.md", "inv-1")).rejects.toThrow(
      /top-level Markdown file/i,
    );

    // Reopening store must skip non-.md files, nested dirs, and *.md directories without crashing
    const reopened = new BlackboardStore(auditDir);
    await reopened.init();
    expect(await reopened.listClaims()).toHaveLength(0);
    expect(await reopened.listFacts()).toHaveLength(0);
  });

  it("3. buildRoleSystemPrompt dynamically exposes mounted /env/* paths to all roles and omits them when absent", () => {
    for (const role of ["lead", "investigator", "adversary", "provisioner", "verifier"] as const) {
      const withMounts = buildRoleSystemPrompt({
        role,
        repoPath: "/repo",
        auditDir: "/audit",
        agentId: `${role}-1`,
        useVirtualPaths: true,
        extraRoMountPaths: ["/env/env", "/env/docs", "/outside/should-be-ignored"],
      });
      expect(withMounts).toContain("Mounted Read-Only Environment & Deployment Context");
      expect(withMounts).toContain("`/env/env`");
      expect(withMounts).toContain("`/env/docs`");
      expect(withMounts).not.toContain("/outside/should-be-ignored");

      const withoutMounts = buildRoleSystemPrompt({
        role,
        repoPath: "/repo",
        auditDir: "/audit",
        agentId: `${role}-1`,
        useVirtualPaths: true,
      });
      expect(withoutMounts).not.toContain("Mounted Read-Only Environment & Deployment Context");
    }
  });

  it("4. Fresh-Eyes coverage-review receives FULL bodies of ALL active facts (not just F-001 or title-only)", async () => {
    const runId = "v112-cov-review";
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    await store.writeFact({
      authorId: "inv-1",
      slug: "attack-surface-map",
      title: "Attack Surface Map",
      content: "# Attack Surface Map\nMAP_BODY_ANCHOR_111\n",
    });
    await store.writeFact({
      authorId: "inv-2",
      slug: "save-stale-row-fanout",
      title: "Whole-row Save fan-out",
      content:
        "# Whole-row Save fan-out\nUpdateClientTokensLastUsedAndExpiresAt_BODY_ANCHOR_222: database/client.go:68-80\n",
    });
    const fSuperseded = await store.writeFact({
      authorId: "inv-2",
      slug: "obsolete-fact",
      title: "Obsolete fact",
      content: "# Obsolete\nOBSOLETE_BODY_SHOULD_NOT_APPEAR_333\n",
    });
    await store.supersedeFact({ factId: fSuperseded.id, supersededBy: "lead", reason: "outdated" });

    let coverageReviewPrompt = "";
    let leadTurn = 0;

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        prompt: async (text: string) => {
          if (opts.agentId === "coverage-review") {
            coverageReviewPrompt = text;
            return "NO_MATERIAL_GAPS — test check complete.";
          }
          if (opts.role === "lead") {
            leadTurn += 1;
            if (leadTurn === 1) {
              const spawn = opts.customTools.find((t) => t.name === "spawn_agent")!;
              await spawn.execute("tc-1", {
                role: "investigator",
                title: "Check src/app.ts",
                brief: "Inspect src/app.ts",
              });
              return "Spawned wave 1.";
            }
            return "Final audit summary.";
          }
          return "Investigator completed.";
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

    await orchestrator.start();

    expect(coverageReviewPrompt).toContain("Active Facts — Full Content (2)");
    expect(coverageReviewPrompt).toContain("MAP_BODY_ANCHOR_111");
    expect(coverageReviewPrompt).toContain("UpdateClientTokensLastUsedAndExpiresAt_BODY_ANCHOR_222");
    expect(coverageReviewPrompt).not.toContain("OBSOLETE_BODY_SHOULD_NOT_APPEAR_333");
  }, 15_000);

  it("5. Current Claims Index marks pending claims whose author investigator is still running, and clears the tag once the author finishes", async () => {
    const runId = "v112-running-author-tag";
    const eventBus = new AuditEventBus(auditDir, runId);
    const store = new BlackboardStore(auditDir, eventBus);
    await store.init();
    const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });

    let releaseInv1!: () => void;
    const inv1Gate = new Promise<void>((resolve) => {
      releaseInv1 = resolve;
    });
    const leadWakeMessages: string[] = [];
    let leadTurn = 0;

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      return {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        prompt: async (text: string) => {
          if (opts.agentId === "coverage-review") {
            return "NO_MATERIAL_GAPS — done.";
          }
          if (opts.role === "lead") {
            leadTurn += 1;
            leadWakeMessages.push(text);
            if (leadTurn === 1) {
              const spawn = opts.customTools.find((t) => t.name === "spawn_agent")!;
              await spawn.execute("tc-inv1", {
                role: "investigator",
                title: "Slow producer",
                brief: "Write C-001 while running",
              });
              await spawn.execute("tc-inv2", {
                role: "investigator",
                title: "Fast peer",
                brief: "Finish quickly to wake Lead while inv-1 is still running",
              });
              return "Dispatched inv-1 and inv-2.";
            }
            if (leadTurn === 2) {
              // inv-2 just finished while inv-1 is still running with C-001 pending; release inv-1 now.
              releaseInv1();
              return "Waiting for inv-1 to settle before dispatching adversary.";
            }
            return "Final summary.";
          }
          if (opts.agentId === "inv-1") {
            const rel = "claims/C-draft-while-running.md";
            await fs.writeFile(
              path.join(auditDir, rel),
              "# [SEVERITY: medium] Draft pending claim while running\nATTACKER_CLASS: external_unauth\nDEFAULT_CONFIG: true\nCONFIG_PRECONDITION: none\n`src/app.ts:1`\n",
              "utf8",
            );
            await opts.onBlackboardWrite?.("claim", rel);
            await inv1Gate;
            return "inv-1 finished.";
          }
          // inv-2 waits briefly so inv-1 registers C-001 first, then completes to wake Lead
          for (let i = 0; i < 40; i++) {
            if ((await store.listClaims()).length > 0) break;
            await new Promise((r) => setTimeout(r, 15));
          }
          return "inv-2 finished.";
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

    await orchestrator.start();

    const wakeWhileRunning = leadWakeMessages.find((m) => m.includes("inv-2") && m.includes("Current Claims Index"));
    expect(wakeWhileRunning).toBeDefined();
    expect(wakeWhileRunning).toContain("author=inv-1 running");

    const wakeAfterInv1Finished = leadWakeMessages.find(
      (m) => m.includes("[Child Completed] inv-1") && m.includes("Current Claims Index"),
    );
    expect(wakeAfterInv1Finished).toBeDefined();
    expect(wakeAfterInv1Finished).not.toContain("author=inv-1 running");
  }, 15_000);
});
