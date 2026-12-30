import { execFile } from "node:child_process";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import YAML from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus } from "../src/blackboard/events.js";
import {
  BlackboardStore,
  parseAdversaryReport,
  parseClaimMarkdown,
  parseVerificationReport,
} from "../src/blackboard/store.js";
import {
  buildAuditConfig,
  createDefaultSavedConfig,
  loadSavedConfig,
  resolveRoleConfig,
} from "../src/config.js";
import { generateAuditReport } from "../src/report.js";
import { FlintRunner } from "../src/runner.js";
import { AuditOrchestrator } from "../src/scheduler/orchestrator.js";
import { DockerVerifierRuntime } from "../src/sandbox/docker.js";
import { HostDockerScheduler } from "../src/sandbox/docker-scheduler.js";
import { createFlintOperations } from "../src/sandbox/operations.js";
import { StaticSandboxRunner } from "../src/sandbox/static.js";
import { createApiHandler } from "../src/server/routes.js";
import { RunManager } from "../src/server/run-manager.js";
import type { AgentSession, AgentSessionFactory } from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import type { AuditConfig, ClaimRecord, FlintEvent } from "../src/types.js";
import {
  claimStatusLabel,
  isLocalReproduced,
  isRealServiceConfirmed,
  resolveWebRoleConfig,
  sortClaims,
} from "../web/src/lib/derive.js";
import { setLocale } from "../web/src/lib/i18n.js";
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

function makeTestConfig(repoDir: string, auditDir: string, runId: string): AuditConfig {
  return {
    runId,
    repoPath: repoDir,
    auditDir,
    budgetUsd: 0,
    wallClockMinutes: 0,
    maxConcurrentAgents: 4,
    childBudgetShare: 0,
    roles: {
      lead: { role: "lead", model: { provider: "anthropic", model: "claude-sonnet-4" } },
      investigator: { role: "investigator", model: { provider: "anthropic", model: "claude-sonnet-4" } },
      adversary: { role: "adversary", model: { provider: "openai", model: "gpt-5" } },
      provisioner: { role: "provisioner", model: { provider: "anthropic", model: "claude-sonnet-4" } },
      verifier: { role: "verifier", model: { provider: "anthropic", model: "claude-sonnet-4" } },
    },
    skillsDirs: [],
    enableDynamicVerification: true,
    freshRound: false,
    unsafeHostBash: false,
    staticSandboxMode: "auto",
    dockerPrepareNetwork: "bridge",
  };
}

describe("Flint V1.11 Threat Calibration, Honest Proof Tiering & Provisioner Immutable Runtime", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v111-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    await fs.mkdir(path.join(repoDir, "public"), { recursive: true });
    await fs.mkdir(auditDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, "public", "hello.txt"), "PUBLIC_OK\n", "utf8");
    await fs.writeFile(path.join(repoDir, "secret.txt"), "FLINT_SECRET_TOKEN_42\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. Parses external threat-model headers and applies Adversary severity calibration losslessly", async () => {
    const store = new BlackboardStore(auditDir);
    await store.init();

    const claimMd = [
      "# Claim: Arbitrary Command Execution via Config File Write",
      "SEVERITY: critical",
      "ATTACKER_CLASS: privileged_or_local",
      "DEFAULT_CONFIG: false",
      "CONFIG_PRECONDITION: Requires local filesystem write access to credential store + --unsafe-exec flag",
      "ANCHOR: src/config.ts:42",
      "",
      "## Summary",
      "If an operator already controls the local credential store, config reload executes a shell hook.",
    ].join("\n");

    const parsedClaim = parseClaimMarkdown(claimMd);
    expect(parsedClaim.severity).toBe("critical");
    expect(parsedClaim.attackerClass).toBe("privileged_or_local");
    expect(parsedClaim.defaultConfig).toBe(false);
    expect(parsedClaim.configPrecondition).toContain("--unsafe-exec");

    const submitted = await store.submitClaim({
      authorId: "inv-1",
      authorModelFamily: "anthropic",
      title: parsedClaim.title,
      severity: parsedClaim.severity,
      attackerClass: parsedClaim.attackerClass,
      defaultConfig: parsedClaim.defaultConfig,
      configPrecondition: parsedClaim.configPrecondition,
      content: claimMd,
    });
    expect(submitted.severity).toBe("critical");
    expect(submitted.originalSeverity).toBeUndefined();

    const advReport = [
      "VERDICT: PASS",
      "CALIBRATED_SEVERITY: low",
      "ATTACKER_CLASS: privileged_or_local",
      "DEFAULT_CONFIG: false",
      "CONFIG_PRECONDITION: Requires local write to credential store and non-default --unsafe-exec flag",
      "SUMMARY: Code path exists, but requires prior local write privileges and non-default flag; calibrated from critical to low.",
      "COUNTER_EVIDENCE_ANCHOR: src/config.ts:18",
    ].join("\n");

    const parsedAdv = parseAdversaryReport(advReport);
    expect(parsedAdv.verdict).toBe("PASS");
    expect(parsedAdv.calibratedSeverity).toBe("low");
    expect(parsedAdv.attackerClass).toBe("privileged_or_local");
    expect(parsedAdv.defaultConfig).toBe(false);

    await store.recordAdversaryResult({
      claimId: submitted.id,
      claimVersion: submitted.version,
      verdict: parsedAdv.verdict,
      calibratedSeverity: parsedAdv.calibratedSeverity,
      attackerClass: parsedAdv.attackerClass,
      defaultConfig: parsedAdv.defaultConfig,
      configPrecondition: parsedAdv.configPrecondition,
      agentId: "adv-2",
      model: "gpt-5",
      family: "openai",
      heterogeneous: true,
      sameFamilyWarning: false,
      summary: parsedAdv.summary,
      counterEvidenceAnchors: parsedAdv.counterEvidenceAnchors,
      reportMarkdown: advReport,
    });

    const updated = await store.getClaim(submitted.id);
    expect(updated?.severity).toBe("low");
    expect(updated?.originalSeverity).toBe("critical");
    expect(updated?.attackerClass).toBe("privileged_or_local");
    expect(updated?.defaultConfig).toBe(false);

    const idx = await store.getClaimsTitleIndex();
    expect(idx).toContain("critical->low");
    expect(idx).toContain("privileged_or_local");
    expect(idx).toContain("non-default");

    const verReport = [
      "VERDICT: CONFIRMED",
      "TIER: L2",
      "PROOF_MODE: real_service",
      "RUNTIME_PROFILE: default",
      "DEFAULT_CONFIG: false",
      "CONFIG_DIFF: Started server with --unsafe-exec=true",
      "OBSERVED_IMPACT: Returned secret file content over HTTP 200",
      "NEGATIVE_CONTROL: Benign /read?file=hello.txt returned PUBLIC_OK without exposing secret.txt",
      "POC_PATH: verified/C-001/poc.sh",
      "POC_COMMAND: bash /audit/verified/C-001/poc.sh",
      "SUMMARY: Exploited live HTTP service.",
    ].join("\n");
    const parsedVer = parseVerificationReport(verReport);
    expect(parsedVer.proofMode).toBe("real_service");
    expect(parsedVer.runtimeProfile).toBe("default");
    expect(parsedVer.defaultConfig).toBe(false);
    expect(parsedVer.configDiff).toContain("--unsafe-exec");
    expect(parsedVer.observedImpact).toContain("HTTP 200");
    expect(parsedVer.negativeControl).toContain("PUBLIC_OK");
  });

  it("2. Report & Web derive strictly separate Real-Service E2E proofs vs Local Reproductions and rank external default-config threats first", () => {
    const baseCfg = makeTestConfig(repoDir, auditDir, "run-tier-test");
    const now = new Date().toISOString();
    const claims: ClaimRecord[] = [
      {
        id: "C-002",
        version: 1,
        filePath: path.join(auditDir, "claims", "C-002.md"),
        relPath: "claims/C-002.md",
        authorId: "inv-1",
        title: "Local unit-test reproduction of parser bug",
        severity: "critical",
        attackerClass: "external_unauth",
        defaultConfig: true,
        anchors: ["src/parser.ts:10"],
        status: "confirmed",
        verification: {
          claimId: "C-002",
          verdict: "CONFIRMED",
          proofMode: "direct_import",
          defaultConfig: false,
          configDiff: "Mocked auth guard in unit harness",
          agentId: "ver-2",
          model: "claude-sonnet-4",
          tier: "L1",
          replayPassed: true,
          replayExitCode: 0,
          summary: "Imported parser directly",
          reportPath: "verified/C-002/verification.md",
          createdAt: now,
        },
        askHistory: [],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "C-003",
        version: 1,
        filePath: path.join(auditDir, "claims", "C-003.md"),
        relPath: "claims/C-003.md",
        authorId: "inv-1",
        title: "Privileged admin config command hook",
        severity: "low",
        originalSeverity: "critical",
        attackerClass: "privileged_or_local",
        defaultConfig: false,
        configPrecondition: "Requires credential store write access",
        anchors: ["src/admin.ts:55"],
        status: "confirmed",
        verification: {
          claimId: "C-003",
          verdict: "CONFIRMED",
          proofMode: "real_service",
          runtimeProfile: "default",
          defaultConfig: false,
          configDiff: "Pre-seeded admin token and enabled unsafe hook",
          agentId: "ver-3",
          model: "claude-sonnet-4",
          tier: "L2",
          replayPassed: true,
          replayExitCode: 0,
          summary: "Booted service with admin config",
          reportPath: "verified/C-003/verification.md",
          createdAt: now,
        },
        askHistory: [],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "C-001",
        version: 1,
        filePath: path.join(auditDir, "claims", "C-001.md"),
        relPath: "claims/C-001.md",
        authorId: "inv-1",
        title: "Unauthenticated HTTP Path Traversal in File Reader",
        severity: "high",
        attackerClass: "external_unauth",
        defaultConfig: true,
        anchors: ["server.mjs:18"],
        status: "confirmed",
        verification: {
          claimId: "C-001",
          verdict: "CONFIRMED",
          proofMode: "real_service",
          runtimeProfile: "default",
          defaultConfig: true,
          observedImpact: "Unauthenticated GET /read?file=../secret.txt leaked FLINT_SECRET_TOKEN_42",
          negativeControl: "GET /read?file=hello.txt returned PUBLIC_OK",
          agentId: "ver-1",
          model: "claude-sonnet-4",
          tier: "L2",
          pocPath: "verified/C-001/poc.sh",
          pocCommand: "bash /audit/verified/C-001/poc.sh",
          replayPassed: true,
          replayExitCode: 0,
          replayLogPath: "verified/C-001/replay.log",
          summary: "Confirmed E2E against live HTTP server",
          reportPath: "verified/C-001/verification.md",
          createdAt: now,
        },
        askHistory: [],
        createdAt: now,
        updatedAt: now,
      },
    ];

    const report = generateAuditReport({
      config: baseCfg,
      telemetry: {
        totalCostUsd: 0.12,
        budgetUsd: 0,
        elapsedSec: 45,
        wallClockSec: 0,
        cacheHitRate: 0.5,
        activeAgents: 0,
        queuedAgents: 0,
        touchedFilesCount: 3,
        totalSourceFilesCount: 3,
        untouchedDirs: [],
        factsCount: 1,
        claims: { total: 3, passed: 0, rejected: 0, needEvidence: 0, pending: 0 },
        verified: { confirmed: 3, refuted: 0, envBlocked: 0 },
        sameFamilyWarning: false,
        formatted: "",
      },
      facts: [],
      claims,
      leadSummary: "Audit completed.",
    });

    expect(report).toContain("2 条真实实例端到端实锤，1 条局部代码复现");
    expect(report).toContain("**CONFIRMED** (真实服务)");
    expect(report).toContain("**局部复现**");
    expect(report).toContain("原申报 `CRITICAL`");
    expect(report).toContain("实测影响");
    expect(report).toContain("负向对照");
    expect(report).toContain("验证配置偏离");
    // C-001 (real_service + external_unauth + default) must appear before C-003 (privileged) and C-002 (direct_import)
    expect(report.indexOf("### C-001")).toBeLessThan(report.indexOf("### C-003"));
    expect(report.indexOf("### C-003")).toBeLessThan(report.indexOf("### C-002"));

    // Verify frontend derive helpers match backend semantics in both English and Chinese locales
    const webSorted = sortClaims(claims);
    expect(webSorted.map((c) => c.id)).toEqual(["C-001", "C-003", "C-002"]);
    expect(isRealServiceConfirmed(claims[2])).toBe(true);
    expect(isLocalReproduced(claims[0])).toBe(true);
    setLocale("en");
    expect(claimStatusLabel(claims[2], false)).toBe("Real-Service Proof");
    expect(claimStatusLabel(claims[0], false)).toBe("Local Proof");
    setLocale("zh");
    expect(claimStatusLabel(claims[2], false)).toBe("真实实例实锤");
    expect(claimStatusLabel(claims[0], false)).toBe("局部复现");
    setLocale("en");
  });

  it("3. Provisioner physical isolation: sees /repo + /audit/facts + /audit/verified/_env, physically blocked from claims/, notes/, verified/C-*", async () => {
    await fs.mkdir(path.join(auditDir, "facts"), { recursive: true });
    await fs.mkdir(path.join(auditDir, "claims"), { recursive: true });
    await fs.mkdir(path.join(auditDir, "notes"), { recursive: true });
    await fs.mkdir(path.join(auditDir, "verified", "C-001"), { recursive: true });
    await fs.mkdir(path.join(auditDir, "verified", "_env"), { recursive: true });

    await fs.writeFile(path.join(auditDir, "facts", "F-001-arch.md"), "# Arch\nHTTP port 18080\n", "utf8");
    await fs.writeFile(path.join(auditDir, "claims", "C-001-traversal.md"), "SECRET_CLAIM_DATA\n", "utf8");
    await fs.writeFile(path.join(auditDir, "notes", "inv-1.md"), "PRIVATE_INVESTIGATOR_NOTE\n", "utf8");
    await fs.writeFile(path.join(auditDir, "verified", "C-001", "poc.sh"), "echo secret-poc\n", "utf8");

    const provOps = await createFlintOperations({
      agentId: "env-1",
      role: "provisioner",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      hideNotesDir: true,
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: false,
      allowEnvNotesWrite: true,
      sandboxMode: "static",
    });

    // Allowed reads
    const factBuf = await provOps.read.readFile("/audit/facts/F-001-arch.md");
    expect(factBuf.toString("utf8")).toContain("HTTP port 18080");

    // Allowed writes & edits inside /audit/verified/_env/<profile>/
    await provOps.write.writeFile("/audit/verified/_env/default/boot.sh", "#!/bin/sh\necho v1\n");
    await provOps.edit.writeFile("/audit/verified/_env/default/boot.sh", "#!/bin/sh\necho v2\n");
    const bootRead = await provOps.read.readFile("/audit/verified/_env/default/boot.sh");
    expect(bootRead.toString("utf8")).toContain("echo v2");

    // Blocked reads (vulnerability-blind isolation!)
    await expect(provOps.read.readFile("/audit/claims/C-001-traversal.md")).rejects.toThrow(/Access denied/i);
    await expect(provOps.read.readFile("/audit/notes/inv-1.md")).rejects.toThrow(/Access denied/i);
    await expect(provOps.read.readFile("/audit/verified/C-001/poc.sh")).rejects.toThrow(/Access denied/i);

    // Blocked engine-maintained & root writes
    await expect(
      provOps.write.writeFile("/audit/verified/_env/_runtimes.json", "[]"),
    ).rejects.toThrow(/engine-maintained/i);
    await expect(
      provOps.write.writeFile("/audit/verified/_env/top-level.sh", "x"),
    ).rejects.toThrow(/profile directory/i);

    // Verifier MUST NOT overwrite or edit Provisioner's boot.sh!
    const verOps = await createFlintOperations({
      agentId: "ver-1",
      role: "verifier",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      hideNotesDir: true,
      targetClaimId: "C-001",
      targetClaimRelPath: "claims/C-001-traversal.md",
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: true,
      allowEnvNotesWrite: true,
      sandboxMode: "docker",
    });
    await expect(
      verOps.write.writeFile("/audit/verified/_env/default/boot.sh", "TAMPERED"),
    ).rejects.toThrow(/flat Markdown/i);
    await expect(
      verOps.edit.writeFile("/audit/verified/_env/default/boot.sh", "TAMPERED"),
    ).rejects.toThrow(/flat Markdown/i);

    // Real bwrap static sandbox also physically omits /audit/claims and /audit/verified/C-001
    if (HAS_BWRAP) {
      const staticSandbox = new StaticSandboxRunner({
        agentId: "env-1",
        role: "provisioner",
        repoPath: repoDir,
        auditDir,
        hideNotesDir: true,
        allowFactWrite: false,
        allowClaimWrite: false,
        allowVerifiedWrite: false,
        preferredMode: "bwrap",
      });
      const out: Buffer[] = [];
      const { exitCode } = await staticSandbox.exec({
        command: [
          'test -f /audit/facts/F-001-arch.md && echo "FACTS_OK"',
          'test -f /audit/verified/_env/default/boot.sh && echo "ENV_OK"',
          'test ! -e /audit/claims/C-001-traversal.md && echo "CLAIMS_HIDDEN"',
          'test ! -e /audit/notes/inv-1.md && echo "NOTES_HIDDEN"',
          'test ! -e /audit/verified/C-001/poc.sh && echo "VERIFIED_CLAIM_HIDDEN"',
        ].join(" && "),
        cwd: "/repo",
        onData: (c) => out.push(c),
      });
      expect(exitCode).toBe(0);
      const txt = Buffer.concat(out).toString("utf8");
      expect(txt).toContain("FACTS_OK");
      expect(txt).toContain("ENV_OK");
      expect(txt).toContain("CLAIMS_HIDDEN");
      expect(txt).toContain("NOTES_HIDDEN");
      expect(txt).toContain("VERIFIED_CLAIM_HIDDEN");
      await staticSandbox.cleanup();
    }
  });

  it("4. Backward compatibility: legacy 4-role config.yaml and PUT /api/config without provisioner hydrate cleanly", async () => {
    const legacyCfgPath = path.join(tmpRoot, "legacy-config.yaml");
    const defaults = createDefaultSavedConfig();
    const { provisioner: _dropped, ...fourRoles } = defaults.roles;
    const legacyPayload = { ...defaults, roles: fourRoles };
    await fs.writeFile(legacyCfgPath, YAML.stringify(legacyPayload), "utf8");

    const { config: loaded } = await loadSavedConfig(legacyCfgPath);
    expect(loaded.roles.provisioner).toBeDefined();
    expect(loaded.roles.provisioner?.role).toBe("provisioner");
    expect(loaded.roles.provisioner?.model.model).toBe(loaded.roles.verifier.model.model);

    const resolvedBackend = resolveRoleConfig(fourRoles, "provisioner");
    expect(resolvedBackend.role).toBe("provisioner");
    expect(resolvedBackend.model.model).toBe(fourRoles.verifier.model.model);

    const resolvedWeb = resolveWebRoleConfig(fourRoles, "provisioner");
    expect(resolvedWeb?.role).toBe("provisioner");
    expect(resolvedWeb?.model.model).toBe(fourRoles.verifier.model.model);

    const built = buildAuditConfig({ repoPath: repoDir }, legacyPayload, "run-compat");
    expect(built.roles.provisioner?.role).toBe("provisioner");

    // HTTP PUT /api/config with legacy 4-role body succeeds (200) and keeps provisioner populated
    const runner = new FlintRunner({ configPath: legacyCfgPath, runsDir: path.join(tmpRoot, "runs") });
    const runManager = new RunManager(runner);
    const handler = createApiHandler({ runManager, runner });
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(legacyPayload),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { config: { roles: Record<string, { role: string }> } };
      expect(data.config.roles.provisioner?.role).toBe("provisioner");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.skipIf(!HAS_DOCKER)(
    "5. Real Docker E2E: Provisioner native Dockerfile build + symlink escape block + offline cold-boot verification + Lead->Provisioner->Verifier real-service PoC & clean-room replay + image cleanup",
    async () => {
      const baseImage = pickLocalBaseImageSync();
      // Ensure we have node available for the self-contained HTTP server fixture
      const nodeImage = baseImage.startsWith("node:") ? baseImage : "node:22-slim";
      const hasNodeImage = await execFileAsync("docker", ["image", "inspect", nodeImage], {
        timeout: 5000,
      })
        .then(() => true)
        .catch(() => false);
      if (!hasNodeImage) {
        return;
      }

      // Build a real, self-contained vulnerable HTTP service in repoDir + native Dockerfile (zero network needed)
      const serverCode = [
        'import http from "node:http";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const PORT = Number(process.env.PORT || 18080);',
        'const PUBLIC_DIR = path.resolve("/app/public");',
        'const server = http.createServer((req, res) => {',
        '  const url = new URL(req.url || "/", "http://127.0.0.1");',
        '  if (url.pathname === "/health") {',
        '    res.writeHead(200, { "Content-Type": "application/json" });',
        '    res.end(JSON.stringify({ ok: true }));',
        '    return;',
        '  }',
        '  if (url.pathname === "/read") {',
        '    const name = url.searchParams.get("file") || "hello.txt";',
        '    // Intentional path traversal vulnerability: joins unvalidated user input',
        '    const target = path.join(PUBLIC_DIR, name);',
        '    try {',
        '      const data = fs.readFileSync(target, "utf8");',
        '      res.writeHead(200, { "Content-Type": "text/plain" });',
        '      res.end(data);',
        '    } catch {',
        '      res.writeHead(404);',
        '      res.end("not found");',
        '    }',
        '    return;',
        '  }',
        '  res.writeHead(404);',
        '  res.end("missing");',
        '});',
        'server.listen(PORT, "127.0.0.1", () => console.log("READY:" + PORT));',
      ].join("\n");

      await fs.writeFile(path.join(repoDir, "server.mjs"), serverCode, "utf8");
      await fs.writeFile(
        path.join(repoDir, "Dockerfile"),
        [
          `FROM ${nodeImage}`,
          "WORKDIR /app",
          "COPY server.mjs /app/server.mjs",
          "COPY public /app/public",
          "COPY secret.txt /app/secret.txt",
          "RUN chmod -R a+rX /app",
          'CMD ["node", "/app/server.mjs"]',
        ].join("\n") + "\n",
        "utf8",
      );

      // Host-outside file to test Dockerfile symlink-escape rejection
      const outsideFile = path.join(tmpRoot, "outside.Dockerfile");
      await fs.writeFile(outsideFile, `FROM ${nodeImage}\n`, "utf8");
      await fs.symlink(outsideFile, path.join(repoDir, "EvilDockerfile"));

      const runId = `v111-e2e-${Date.now()}`;
      const scheduler = new HostDockerScheduler({
        maxConcurrentPrepares: 2,
        maxConcurrentCommits: 1,
        maxConcurrentStarts: 4,
      });
      const runtime = new DockerVerifierRuntime({
        runId,
        repoPath: repoDir,
        auditDir,
        defaultImage: nodeImage,
        scheduler,
      });

      const eventBus = new AuditEventBus(auditDir, runId);
      const events: FlintEvent[] = [];
      eventBus.subscribe((ev) => events.push(ev));
      const blackboard = new BlackboardStore(auditDir, eventBus);
      await blackboard.init();
      const telemetry = new TelemetryTracker({ repoPath: repoDir, budgetUsd: 0, wallClockMinutes: 0 });
      const config = makeTestConfig(repoDir, auditDir, runId);

      // (a) Symlink-escape Dockerfile MUST be rejected before spawning `docker build`
      await expect(
        runtime.buildRuntimeImage({
          profile: "evil",
          dockerfilePath: "EvilDockerfile",
          agentId: "env-0",
        }),
      ).rejects.toThrow(/Security boundary violation/i);

      let leadTurn = 0;
      const sessionFactory = makeFakeSessionFactory(async (opts, prompt) => {
        if (opts.role === "lead") {
          leadTurn += 1;
          const spawnTool = opts.customTools.find((t) => t.name === "spawn_agent")!;
          if (leadTurn === 1) {
            await spawnTool.execute("tc-inv", {
              role: "investigator",
              title: "Audit HTTP file reader",
              brief: "Inspect server.mjs for unauthenticated external file-read vulnerabilities.",
              mode: "async",
            });
            await spawnTool.execute("tc-env", {
              role: "provisioner",
              title: "Provision default HTTP service",
              brief: "Build repo Dockerfile and verify offline cold-boot of server.mjs.",
              runtimeProfile: "default",
              mode: "async",
            });
            return "Dispatched investigator and provisioner in parallel.";
          }
          if (prompt.includes("[Child Completed]") && prompt.includes("inv-") && !events.some((e) => e.type === "adversary_verdict")) {
            await spawnTool.execute("tc-adv", {
              role: "adversary",
              claimId: "C-001",
              brief: "Falsify and calibrate C-001.",
              mode: "async",
            });
            return "Dispatched adversary on C-001.";
          }
          const hasRuntimeReady = events.some(
            (e) => e.type === "runtime_ready" && e.runtime.status === "ready",
          );
          const hasAdvPass = events.some(
            (e) => e.type === "adversary_verdict" && e.result.verdict === "PASS",
          );
          const hasVerifierStarted = events.some(
            (e) => e.type === "agent_queued" && e.agent.role === "verifier",
          );
          if (hasRuntimeReady && hasAdvPass && !hasVerifierStarted) {
            await spawnTool.execute("tc-ver", {
              role: "verifier",
              claimId: "C-001",
              runtimeProfile: "default",
              brief: "Verify C-001 end-to-end against the ready default runtime.",
              mode: "async",
            });
            return "Dispatched verifier on C-001 using ready default runtime.";
          }
          return "Audit complete with real-service E2E confirmation of C-001.";
        }

        if (opts.role === "investigator") {
          const claimPath = path.join(auditDir, "claims", "C-001-path-traversal.md");
          await fs.mkdir(path.dirname(claimPath), { recursive: true });
          const md = [
            "# Claim: Unauthenticated HTTP Path Traversal in /read",
            "SEVERITY: critical",
            "ATTACKER_CLASS: external_unauth",
            "DEFAULT_CONFIG: true",
            "ANCHOR: server.mjs:15",
            "",
            "GET /read?file=../secret.txt reads files outside /app/public without auth.",
          ].join("\n");
          await fs.writeFile(claimPath, md, "utf8");
          await opts.onBlackboardWrite?.("claim", "claims/C-001-path-traversal.md");
          return "Submitted C-001.";
        }

        if (opts.role === "adversary") {
          return [
            "VERDICT: PASS",
            "CALIBRATED_SEVERITY: high",
            "ATTACKER_CLASS: external_unauth",
            "DEFAULT_CONFIG: true",
            "SUMMARY: Confirmed unauthenticated traversal outside /app/public; calibrated to high (arbitrary file read, not RCE).",
            "COUNTER_EVIDENCE_ANCHOR: server.mjs:15",
          ].join("\n");
        }

        if (opts.role === "provisioner") {
          const envBuild = opts.customTools.find((t) => t.name === "env_build")!;
          const envVerify = opts.customTools.find((t) => t.name === "env_verify_boot")!;

          await envBuild.execute("pb-1", {
            profile: "default",
            dockerfilePath: "Dockerfile",
          });

          const bootDir = path.join(auditDir, "verified", "_env", "default");
          await fs.mkdir(bootDir, { recursive: true });

          // First verify fail-fast negative path with broken boot.sh
          const brokenBoot = path.join(bootDir, "boot.sh");
          await fs.writeFile(brokenBoot, "#!/bin/sh\necho BROKEN_BOOT >&2\nexit 17\n", "utf8");
          const failRes = await envVerify.execute("pv-fail", {
            profile: "default",
            bootScriptPath: "verified/_env/default/boot.sh",
            healthcheckCmd: 'node -e "fetch(\'http://127.0.0.1:18080/health\').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"',
            serviceUrl: "http://127.0.0.1:18080",
            readinessTimeoutSec: 15,
          });
          expect((failRes.details as { passed: boolean }).passed).toBe(false);
          expect(runtime.getRuntimeProfile("default")?.status).toBe("building");

          // Now write the working idempotent non-root boot.sh
          await fs.writeFile(
            brokenBoot,
            [
              "#!/bin/sh",
              "set -e",
              'export PORT="${PORT:-18080}"',
              'export HOME="/work"',
              "exec node /app/server.mjs",
            ].join("\n") + "\n",
            "utf8",
          );
          const okRes = await envVerify.execute("pv-ok", {
            profile: "default",
            bootScriptPath: "verified/_env/default/boot.sh",
            healthcheckCmd: 'node -e "fetch(\'http://127.0.0.1:18080/health\').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"',
            serviceUrl: "http://127.0.0.1:18080",
            readinessTimeoutSec: 20,
            summary: "Boots /app/server.mjs on http://127.0.0.1:18080 offline as non-root",
          });
          expect((okRes.details as { passed: boolean }).passed).toBe(true);
          return "STATUS: READY\nPROFILE: default\nSUMMARY: Verified offline cold-boot.";
        }

        if (opts.role === "verifier") {
          // Prompt MUST show the READY Provisioner runtime!
          expect(prompt).toContain("flint-env-");
          expect(prompt).toContain("/audit/verified/_env/default/boot.sh");
          expect(prompt).toContain("CRITICAL -> HIGH");

          const claimDir = path.join(auditDir, "verified", "C-001");
          await fs.mkdir(claimDir, { recursive: true });
          const pocPath = path.join(claimDir, "poc.sh");
          await fs.writeFile(
            pocPath,
            [
              "#!/bin/sh",
              "set -eu",
              "sh /audit/verified/_env/default/boot.sh >/work/server.log 2>&1 &",
              "SERVER_PID=$!",
              'trap "kill $SERVER_PID 2>/dev/null || true" EXIT',
              'node -e \'',
              'async function main() {',
              '  for (let i = 0; i < 30; i++) {',
              '    try {',
              '      const h = await fetch("http://127.0.0.1:18080/health");',
              '      if (h.ok) break;',
              '    } catch {}',
              '    await new Promise((r) => setTimeout(r, 200));',
              '  }',
              '  const benign = await (await fetch("http://127.0.0.1:18080/read?file=hello.txt")).text();',
              '  if (!benign.includes("PUBLIC_OK") || benign.includes("FLINT_SECRET_TOKEN_42")) {',
              '    console.error("Negative control failed:", benign); process.exit(2);',
              '  }',
              '  const exploit = await (await fetch("http://127.0.0.1:18080/read?file=../secret.txt")).text();',
              '  if (!exploit.includes("FLINT_SECRET_TOKEN_42")) {',
              '    console.error("Exploit failed:", exploit); process.exit(3);',
              '  }',
              '  console.log("E2E_EXPLOIT_CONFIRMED:", exploit.trim());',
              '}',
              'main().catch((e) => { console.error(e); process.exit(1); });',
              "'",
            ].join("\n") + "\n",
            "utf8",
          );

          // Self-check via verify_poc_replay using the ready Provisioner runtime
          const selfCheck = opts.customTools.find((t) => t.name === "verify_poc_replay")!;
          const sc = await selfCheck.execute("sc-1", {
            pocPath: "verified/C-001/poc.sh",
            command: "sh /audit/verified/C-001/poc.sh",
            runtimeProfile: "default",
          });
          expect((sc.details as { passed: boolean }).passed).toBe(true);

          return [
            "VERDICT: CONFIRMED",
            "TIER: L2",
            "PROOF_MODE: real_service",
            "RUNTIME_PROFILE: default",
            "DEFAULT_CONFIG: true",
            "OBSERVED_IMPACT: Unauthenticated HTTP GET /read?file=../secret.txt disclosed FLINT_SECRET_TOKEN_42 from live server",
            "NEGATIVE_CONTROL: HTTP GET /read?file=hello.txt returned PUBLIC_OK without disclosing secret.txt",
            "POC_PATH: verified/C-001/poc.sh",
            "POC_COMMAND: sh /audit/verified/C-001/poc.sh",
            "SUMMARY: Exploited live HTTP service cold-booted via /audit/verified/_env/default/boot.sh.",
          ].join("\n");
        }

        return "";
      });

      const orchestrator = new AuditOrchestrator({
        config,
        blackboard,
        eventBus,
        telemetry,
        sessionFactory,
        sandboxRuntime: runtime,
        buildSystemPrompt: ({ role }) => `system:${role}`,
        getSkillsForRole: () => [],
      });

      const result = await orchestrator.start();

      // Ensure no child failed unexpectedly during E2E
      const failedChildren = events.filter((e) => e.type === "agent_failed");
      expect(failedChildren).toEqual([]);
      const runtimeEvents = events.filter((e) => e.type === "runtime_ready");
      expect(runtimeEvents.length).toBeGreaterThan(0);

      // Verify end-to-end artifacts, calibration, proof fidelity, replay log, and report!
      const claim = await blackboard.getClaim("C-001");
      expect(claim?.status).toBe("confirmed");
      expect(claim?.severity).toBe("high");
      expect(claim?.originalSeverity).toBe("critical");
      expect(claim?.attackerClass).toBe("external_unauth");
      expect(claim?.defaultConfig).toBe(true);
      expect(claim?.verification?.proofMode).toBe("real_service");
      expect(claim?.verification?.runtimeProfile).toBe("default");
      expect(claim?.verification?.replayPassed).toBe(true);
      expect(claim?.verification?.replayExitCode).toBe(0);
      expect(claim?.verification?.observedImpact).toContain("FLINT_SECRET_TOKEN_42");
      expect(claim?.verification?.negativeControl).toContain("PUBLIC_OK");

      const replayLog = await fs.readFile(path.join(auditDir, "verified", "C-001", "replay.log"), "utf8");
      expect(replayLog).toContain("E2E_EXPLOIT_CONFIRMED: FLINT_SECRET_TOKEN_42");

      const report = await fs.readFile(result.reportPath, "utf8");
      expect(report).toContain("1 条真实实例端到端实锤");
      expect(report).toContain("**CONFIRMED** (真实服务)");
      expect(report).toContain("原申报 `CRITICAL`");

      const runtimesJson = JSON.parse(
        await fs.readFile(path.join(auditDir, "verified", "_env", "_runtimes.json"), "utf8"),
      ) as Array<{ profile: string; status: string; bootVerifiedOffline: boolean }>;
      expect(runtimesJson.some((r) => r.profile === "default" && r.status === "ready" && r.bootVerifiedOffline)).toBe(
        true,
      );

      // Verify Docker cleanup reclaimed ALL flint-env-* images for this runId
      const { stdout: leftover } = await execFileAsync(
        "docker",
        ["images", "-q", "--filter", `reference=flint-env-${runId.toLowerCase()}:*`],
        { timeout: 10_000 },
      );
      expect(leftover.trim()).toBe("");
    },
    90_000,
  );

  it.skipIf(!HAS_DOCKER)(
    "6. Resume runtime hydration: reloads ready runtimes when image & boot.sh exist, skips deleted images, downgrades missing boot.sh, and preserves unbuildable records",
    async () => {
      const localImage = pickLocalBaseImageSync();
      const envDir = path.join(auditDir, "verified", "_env");
      await fs.mkdir(path.join(envDir, "default"), { recursive: true });
      await fs.writeFile(path.join(envDir, "default", "boot.sh"), "#!/bin/sh\nexit 0\n", "utf8");

      const now = new Date().toISOString();
      await fs.writeFile(
        path.join(envDir, "_runtimes.json"),
        JSON.stringify(
          [
            {
              profile: "default",
              status: "ready",
              image: localImage,
              buildKind: "stock",
              bootScriptRelPath: "verified/_env/default/boot.sh",
              healthcheckCmd: "true",
              serviceUrl: "http://127.0.0.1:9876",
              useInternalNetwork: false,
              bootVerifiedOffline: true,
              createdAt: now,
              updatedAt: now,
            },
            {
              profile: "stale",
              status: "ready",
              image: "flint-env-nonexistent:deadbeef",
              buildKind: "dockerfile",
              bootScriptRelPath: "verified/_env/default/boot.sh",
              useInternalNetwork: false,
              bootVerifiedOffline: true,
              createdAt: now,
              updatedAt: now,
            },
            {
              profile: "missing-boot",
              status: "ready",
              image: localImage,
              buildKind: "stock",
              bootScriptRelPath: "verified/_env/missing-boot/boot.sh",
              useInternalNetwork: false,
              bootVerifiedOffline: true,
              createdAt: now,
              updatedAt: now,
            },
            {
              profile: "blocked",
              status: "unbuildable",
              image: "",
              buildKind: "script",
              useInternalNetwork: false,
              bootVerifiedOffline: false,
              summary: "Requires proprietary external cloud service",
              createdAt: now,
              updatedAt: now,
            },
          ],
          null,
          2,
        ),
        "utf8",
      );

      const runtime = new DockerVerifierRuntime({
        runId: `v111-hydrate-${Date.now()}`,
        repoPath: repoDir,
        auditDir,
        defaultImage: localImage,
        scopeToOwnResources: true,
      });

      const hydrated = await runtime.hydrateRuntimesFromDisk();
      expect(hydrated.map((r) => r.profile).sort()).toEqual(["blocked", "default", "missing-boot"]);

      const def = runtime.getRuntimeProfile("default");
      expect(def?.status).toBe("ready");
      expect(def?.bootVerifiedOffline).toBe(true);
      expect(def?.image).toBe(localImage);

      expect(runtime.getRuntimeProfile("stale")).toBeUndefined();

      const missingBoot = runtime.getRuntimeProfile("missing-boot");
      expect(missingBoot?.status).toBe("building");
      expect(missingBoot?.bootVerifiedOffline).toBe(false);

      const blocked = runtime.getRuntimeProfile("blocked");
      expect(blocked?.status).toBe("unbuildable");

      const index = runtime.formatRuntimeProfilesIndex();
      expect(index).toContain("**default** [READY]");
      expect(index).not.toContain("flint-env-nonexistent");
    },
  );
});
