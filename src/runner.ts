import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function readGitHeadSafe(repoPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      timeout: 2000,
    });
    const sha = stdout.trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}
import type {
  AskEntry,
  AuditConfig,
  DoctorReport,
  RoleName,
  SkillInfo,
  TelemetrySnapshot,
  VerificationRecord,
} from "./types.js";
import type {
  FlintSavedConfig,
  RunDetail,
  RunSummary,
  StartRunRequest,
} from "./api/contract.js";
import type {
  IAuditEventBus,
  IAuditOrchestrator,
  IBlackboardStore,
  IFlintRunner,
} from "./core-interfaces.js";
import type { AgentSessionFactory } from "./session/types.js";
import {
  buildAuditConfig,
  DEFAULT_CONFIG_PATH,
  DEFAULT_RUNS_DIR,
  inferModelFamily,
  isSameFamilyAdversary,
  loadSavedConfig,
  runDoctor,
  saveConfigToDisk,
} from "./config.js";
import { AuditEventBus } from "./blackboard/events.js";
import { projectRunEventsFile } from "./blackboard/projection.js";
import {
  BlackboardStore,
  derivePocPathFromCommand,
  parseVerificationReport,
} from "./blackboard/store.js";
import { TelemetryTracker } from "./telemetry.js";
import { AuditOrchestrator } from "./scheduler/orchestrator.js";
import { DockerVerifierRuntime } from "./sandbox/docker.js";
import { detectStaticSandboxBackend } from "./sandbox/static.js";
import { createPiAgentSessionFactory } from "./session/pi-session.js";
import { buildRoleSystemPrompt, loadTrustedBusinessContext } from "./roles/contracts.js";
import { discoverSkillsFromDirs } from "./roles/skills.js";
import {
  createVerifierPrepareHandler,
  createVerifierReplayCheckHandler,
} from "./tools/handlers.js";
import { generateAuditReport } from "./report.js";

export interface FlintRunnerOptions {
  configPath?: string;
  runsDir?: string;
  sessionFactory?: AgentSessionFactory;
}

function makeRunId(): string {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `run-${ts}-${crypto.randomBytes(2).toString("hex")}`;
}

export class FlintRunner implements IFlintRunner {
  private readonly configPath: string;
  private readonly runsDir: string;
  private customSessionFactory?: AgentSessionFactory;
  private readonly knownAuditDirs = new Set<string>();
  private readonly inspectCache = new Map<
    string,
    { fingerprint: string; detail: RunDetail }
  >();

  constructor(opts: FlintRunnerOptions = {}) {
    this.configPath = opts.configPath ?? DEFAULT_CONFIG_PATH;
    this.runsDir = opts.runsDir ?? DEFAULT_RUNS_DIR;
    this.customSessionFactory = opts.sessionFactory;
  }

  setSessionFactory(factory: AgentSessionFactory): void {
    this.customSessionFactory = factory;
  }

  getDefaultRunsDir(): string {
    return this.runsDir;
  }

  async getDoctor(): Promise<DoctorReport> {
    return runDoctor(this.configPath);
  }

  async getSavedConfig(): Promise<{ configPath: string; config: FlintSavedConfig }> {
    return loadSavedConfig(this.configPath);
  }

  async saveConfig(next: FlintSavedConfig): Promise<FlintSavedConfig> {
    return saveConfigToDisk(next, this.configPath);
  }

  private async resolveRoleSkills(config: AuditConfig): Promise<Record<RoleName, SkillInfo[]>> {
    const { config: saved } = await this.getSavedConfig();
    const managedDir = path.join(path.dirname(path.resolve(this.configPath)), "skills");
    const globalDirs = [...new Set([managedDir, ...(config.skillsDirs ?? [])])];
    const disabled = saved.disabledSkills ?? [];
    const globalSkills = await discoverSkillsFromDirs(globalDirs, disabled);
    const out: Record<RoleName, SkillInfo[]> = {
      lead: [...globalSkills],
      investigator: [...globalSkills],
      adversary: [...globalSkills],
      verifier: [...globalSkills],
    };

    for (const role of ["lead", "investigator", "adversary", "verifier"] as RoleName[]) {
      const roleDirs = config.roles[role].skills ?? [];
      if (roleDirs.length > 0) {
        const extra = await discoverSkillsFromDirs(roleDirs, disabled);
        const seen = new Set(out[role].map((s) => s.dirPath));
        for (const s of extra) {
          if (!seen.has(s.dirPath)) {
            seen.add(s.dirPath);
            out[role].push(s);
          }
        }
      }
    }
    return out;
  }

  private async launchOrchestrator(
    config: AuditConfig,
    opts: {
      isResume?: boolean;
      resumeBrief?: string;
      cumulativeTelemetry?: boolean;
      initialCostUsd?: number;
      initialInputTokens?: number;
      initialOutputTokens?: number;
      initialCacheReadTokens?: number;
      initialCacheWriteTokens?: number;
      initialElapsedSec?: number;
      initialHasUnpricedUsage?: boolean;
      initialTouchedFiles?: string[];
    } = {},
  ): Promise<{
    runId: string;
    auditDir: string;
    orchestrator: IAuditOrchestrator;
    eventBus: IAuditEventBus;
    blackboard: IBlackboardStore;
    done: Promise<{ summary: string; reportPath: string }>;
  }> {
    this.knownAuditDirs.add(config.auditDir);
    await fs.mkdir(config.auditDir, { recursive: true });

    const eventBus = new AuditEventBus(config.auditDir, config.runId);
    const blackboard = new BlackboardStore(config.auditDir, eventBus);
    await blackboard.init();

    const telemetry = new TelemetryTracker({
      repoPath: config.repoPath,
      budgetUsd: config.budgetUsd,
      wallClockMinutes: config.wallClockMinutes,
      initialCostUsd: opts.initialCostUsd ?? 0,
      initialInputTokens: opts.initialInputTokens ?? 0,
      initialOutputTokens: opts.initialOutputTokens ?? 0,
      initialCacheReadTokens: opts.initialCacheReadTokens ?? 0,
      initialCacheWriteTokens: opts.initialCacheWriteTokens ?? 0,
      initialElapsedSec: opts.initialElapsedSec ?? 0,
      initialHasUnpricedUsage: opts.initialHasUnpricedUsage ?? false,
      initialTouchedFiles: opts.initialTouchedFiles,
    });

    const businessContext = await loadTrustedBusinessContext(
      config.businessContextPath,
      config.businessContextText,
    );
    const roleSkills = await this.resolveRoleSkills(config);

    const dockerRuntime = config.enableDynamicVerification
      ? new DockerVerifierRuntime({
          runId: config.runId,
          repoPath: config.repoPath,
          auditDir: config.auditDir,
          prepareNetwork: config.dockerPrepareNetwork,
        })
      : undefined;

    const sessionFactory =
      this.customSessionFactory ??
      createPiAgentSessionFactory({
        dockerRuntime,
        staticSandboxMode: config.staticSandboxMode,
        unsafeHostBash: config.unsafeHostBash,
      });

    const detectedStatic = await detectStaticSandboxBackend(config.staticSandboxMode).catch(
      () => "none" as const,
    );
    const useVirtualWorkspace = !(config.unsafeHostBash && detectedStatic === "none");
    const promptRepoPath = useVirtualWorkspace ? "/repo" : config.repoPath;
    const promptAuditDir = useVirtualWorkspace ? "/audit" : config.auditDir;

    const orchestrator = new AuditOrchestrator({
      config,
      blackboard,
      eventBus,
      telemetry,
      sessionFactory,
      sandboxRuntime: dockerRuntime,
      isResume: opts.isResume,
      resumeBrief: opts.resumeBrief,
      cumulativeTelemetry: opts.cumulativeTelemetry,
      promptRepoPath,
      buildSystemPrompt: ({ role, agentId, claimId, isProbe, isChallenger }) => {
        const roleVirtual = role === "verifier" || useVirtualWorkspace;
        return buildRoleSystemPrompt({
          role,
          repoPath: roleVirtual ? "/repo" : config.repoPath,
          auditDir: roleVirtual ? "/audit" : config.auditDir,
          agentId,
          claimId,
          isProbe,
          isChallenger,
          useVirtualPaths: roleVirtual,
          businessContext,
          customPrompt: config.roles[role].customPrompt,
          skills: isProbe ? [] : roleSkills[role],
          enableDynamicVerification: config.enableDynamicVerification,
          freshRound: config.freshRound,
        });
      },
      getSkillsForRole: (role) => roleSkills[role],
    });

    const done = orchestrator.start();

    return {
      runId: config.runId,
      auditDir: config.auditDir,
      orchestrator,
      eventBus,
      blackboard,
      done,
    };
  }

  async startAudit(req: StartRunRequest) {
    const { config: saved } = await this.getSavedConfig();
    const runId = makeRunId();
    const auditDir = req.auditDir ? path.resolve(req.auditDir) : path.join(this.runsDir, runId);
    const config = buildAuditConfig({ ...req, auditDir }, saved, runId);

    // Validate target repo exists and is a directory
    const stat = await fs.stat(config.repoPath).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error(`Target repository directory does not exist: ${config.repoPath}`);
    }

    return this.launchOrchestrator(config);
  }

  async resumeAudit(auditDirInput: string, opts?: { instruction?: string }) {
    const auditDir = path.resolve(auditDirInput);
    const probeStore = new BlackboardStore(auditDir);
    const scan = await probeStore.scanForResume();
    const meta = await probeStore.loadRunMeta();
    const { config: saved } = await this.getSavedConfig();

    const repoPath = meta?.repoPath ?? meta?.config?.repoPath;
    if (!repoPath) {
      throw new Error(`Cannot resume ${auditDir}: missing repoPath in run-meta.json`);
    }

    const runId = meta?.runId ?? path.basename(auditDir);
    const config = buildAuditConfig(
      {
        repoPath,
        auditDir,
        budgetUsd: meta?.budgetUsd ?? meta?.config?.budgetUsd,
        wallClockMinutes: meta?.config?.wallClockMinutes,
        maxConcurrentAgents: meta?.config?.maxConcurrentAgents,
        enableDynamicVerification: meta?.config?.enableDynamicVerification,
        roles: meta?.config?.roles,
        freshRound: meta?.freshRound,
      },
      saved,
      runId,
    );

    let resumeBrief = scan.resumeBrief;
    const currentHead = await readGitHeadSafe(repoPath);
    if (meta?.repoGitHead && currentHead && meta.repoGitHead !== currentHead) {
      resumeBrief +=
        `\n\n## [REFERENCE_ONLY — Target Git HEAD Changed]\n` +
        `Prior facts/claims were recorded at commit \`${meta.repoGitHead.slice(0, 12)}\`, but the repository is now at \`${currentHead.slice(0, 12)}\`. ` +
        `Treat prior facts as \`reference_only\` hints (does_not_create_fact): re-verify critical \`file:line\` anchors against current source before relying on them, and use \`supersede_fact\` if any prior fact is now outdated.`;
    }

    const followUpInstruction = opts?.instruction?.trim();
    if (followUpInstruction) {
      resumeBrief +=
        `\n\n## [Human Follow-up Direction — HIGHEST PRIORITY]\n` +
        `${followUpInstruction}\n` +
        `(Reuse existing \`facts/\`, \`claims/\`, and attack surface map from prior waves; focus this follow-up wave directly on the human's additional direction before finalizing.)`;
    }

    const launched = await this.launchOrchestrator(config, {
      isResume: true,
      resumeBrief,
      cumulativeTelemetry: true,
      initialCostUsd: scan.spentCostUsd,
      initialInputTokens: scan.priorInputTokens,
      initialOutputTokens: scan.priorOutputTokens,
      initialCacheReadTokens: scan.priorCacheReadTokens,
      initialCacheWriteTokens: scan.priorCacheWriteTokens,
      initialElapsedSec: scan.priorElapsedSec,
      initialHasUnpricedUsage: scan.priorHasUnpricedUsage,
      initialTouchedFiles: scan.priorTouchedFiles,
    });
    if (followUpInstruction) {
      launched.eventBus.emit({
        type: "prompt_delivered",
        targetAgentId: "lead",
        behavior: "steer",
        source: "human",
        message: `[Follow-up Resume] ${followUpInstruction}`,
      });
    }
    return launched;
  }

  async startFreshRound(auditDirInput: string, overrides: Partial<StartRunRequest> = {}) {
    const auditDir = path.resolve(auditDirInput);
    const probeStore = new BlackboardStore(auditDir);
    const scan = await probeStore.scanForResume();
    const meta = await probeStore.loadRunMeta();
    const { config: saved } = await this.getSavedConfig();

    const repoPath = overrides.repoPath ?? meta?.repoPath ?? meta?.config?.repoPath;
    if (!repoPath) {
      throw new Error(`Cannot start fresh round on ${auditDir}: missing repoPath.`);
    }

    const runId = meta?.runId ?? path.basename(auditDir);
    const config = buildAuditConfig(
      {
        repoPath,
        auditDir,
        budgetUsd: overrides.budgetUsd ?? meta?.budgetUsd ?? saved.budgetUsd,
        wallClockMinutes: overrides.wallClockMinutes ?? meta?.config?.wallClockMinutes,
        maxConcurrentAgents: overrides.maxConcurrentAgents ?? meta?.config?.maxConcurrentAgents,
        enableDynamicVerification:
          overrides.enableDynamicVerification ?? meta?.config?.enableDynamicVerification,
        roles: overrides.roles ?? meta?.config?.roles,
        businessContextPath: overrides.businessContextPath,
        businessContextText: overrides.businessContextText,
        freshRound: true,
      },
      saved,
      runId,
    );

    // If caller didn't explicitly override roles and previous round had distinct investigator/adversary,
    // automatically swap investigator & adversary models for de-anchored second-pass hunting!
    if (!overrides.roles && !isSameFamilyAdversary(config.roles)) {
      const prevInv = config.roles.investigator.model;
      const prevAdv = config.roles.adversary.model;
      config.roles.investigator = { ...config.roles.investigator, model: { ...prevAdv } };
      config.roles.adversary = { ...config.roles.adversary, model: { ...prevInv } };
    }

    const currentHead = await readGitHeadSafe(repoPath);
    let freshHeadNotice: string | undefined;
    if (meta?.repoGitHead && currentHead && meta.repoGitHead !== currentHead) {
      freshHeadNotice =
        `[REFERENCE_ONLY — Target Git HEAD Changed] Prior round facts were recorded at commit \`${meta.repoGitHead.slice(0, 12)}\`, ` +
        `while the repository is now at \`${currentHead.slice(0, 12)}\`. Treat prior facts as \`reference_only\` (verify line anchors against current code and call \`supersede_fact\` for outdated ones).`;
    }

    return this.launchOrchestrator(config, {
      resumeBrief: freshHeadNotice,
      cumulativeTelemetry: true,
      initialCostUsd: scan.spentCostUsd,
      initialInputTokens: scan.priorInputTokens,
      initialOutputTokens: scan.priorOutputTokens,
      initialCacheReadTokens: scan.priorCacheReadTokens,
      initialCacheWriteTokens: scan.priorCacheWriteTokens,
      initialElapsedSec: scan.priorElapsedSec,
      initialHasUnpricedUsage: scan.priorHasUnpricedUsage,
      initialTouchedFiles: scan.priorTouchedFiles,
    });
  }

  async askClaim(
    auditDirInput: string,
    claimId: string,
    question: string,
    role: "adversary" | "verifier" = "adversary",
  ): Promise<AskEntry> {
    const auditDir = path.resolve(auditDirInput);
    const meta = await new BlackboardStore(auditDir).loadRunMeta();
    const runId = meta?.runId ?? path.basename(auditDir);
    const eventBus = new AuditEventBus(auditDir, runId);
    const blackboard = new BlackboardStore(auditDir, eventBus);
    await blackboard.init();

    const claim = await blackboard.getClaim(claimId, true);
    if (!claim) {
      throw new Error(`Claim ${claimId} not found in ${auditDir}`);
    }

    const repoPath = meta?.repoPath ?? meta?.config?.repoPath;
    if (!repoPath) {
      throw new Error(`Missing repoPath in ${auditDir}/run-meta.json`);
    }

    const { config: saved } = await this.getSavedConfig();
    const config = buildAuditConfig(
      { repoPath, auditDir, roles: meta?.config?.roles },
      saved,
      runId,
    );

    const roleCfg = config.roles[role];
    const agentId = `ask-${role}-${crypto.randomBytes(2).toString("hex")}`;
    const dockerRuntime =
      role === "verifier"
        ? new DockerVerifierRuntime({ runId, repoPath, auditDir })
        : undefined;

    const sessionFactory =
      this.customSessionFactory ??
      createPiAgentSessionFactory({
        dockerRuntime,
        staticSandboxMode: config.staticSandboxMode,
        unsafeHostBash: config.unsafeHostBash,
      });

    const detectedStatic = await detectStaticSandboxBackend(config.staticSandboxMode).catch(
      () => "none" as const,
    );
    const useVirtualWorkspace = role === "verifier" || !(config.unsafeHostBash && detectedStatic === "none");
    const facts = await blackboard.listFacts(false);
    const roleSkills = await this.resolveRoleSkills(config);
    const session = await sessionFactory({
      agentId,
      role,
      repoPath,
      auditDir,
      model: roleCfg.model,
      systemPrompt: buildRoleSystemPrompt({
        role,
        repoPath: useVirtualWorkspace ? "/repo" : repoPath,
        auditDir: useVirtualWorkspace ? "/audit" : auditDir,
        agentId,
        claimId,
        useVirtualPaths: useVirtualWorkspace,
        skills: roleSkills[role],
        enableDynamicVerification: role === "verifier",
      }),
      skills: roleSkills[role],
      customTools:
        role === "verifier" && dockerRuntime ? [createVerifierPrepareHandler(dockerRuntime, claimId)] : [],
      sandboxMode: role === "verifier" ? "docker" : "static",
      dockerContainerId: claimId,
      targetClaimId: claimId,
      targetClaimRelPath: claim.relPath,
      hideNotesDir: true,
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: false,
    });

    try {
      const prompt = [
        `## Contextual Follow-Up Question on Claim ${claim.id} (${claim.title})`,
        `Claim file: \`${claim.relPath}\` | Current status: \`${claim.status}\``,
        claim.content ? `\n### Claim Content\n${claim.content}` : "",
        claim.adversaryVerdict
          ? `\n### Prior Adversary Review\n${claim.adversaryVerdict.verdict}: ${claim.adversaryVerdict.summary}`
          : "",
        claim.verification
          ? `\n### Prior Verification\n${claim.verification.verdict}: ${claim.verification.summary}`
          : "",
        facts.length > 0
          ? `\n### Available Facts\n${facts.map((f) => `- ${f.id} (${f.relPath}): ${f.title}`).join("\n")}`
          : "",
        `\n### Operator Question\n${question}`,
        `\nVerify directly in the source code (cite exact \`file:line\` anchors) and answer concisely.`,
      ]
        .filter(Boolean)
        .join("\n");

      const answer = await session.prompt(prompt);
      const entry: AskEntry = {
        id: `ask-${crypto.randomBytes(3).toString("hex")}`,
        question,
        role,
        agentId,
        model: `${roleCfg.model.provider}/${roleCfg.model.model}`,
        answer: answer.trim(),
        createdAt: new Date().toISOString(),
      };
      await blackboard.recordAskEntry(claimId, entry);
      return entry;
    } finally {
      await session.dispose().catch(() => {});
      await dockerRuntime?.cleanup().catch(() => {});
    }
  }

  async verifyClaim(auditDirInput: string, claimId: string): Promise<VerificationRecord> {
    const auditDir = path.resolve(auditDirInput);
    const meta = await new BlackboardStore(auditDir).loadRunMeta();
    const runId = meta?.runId ?? path.basename(auditDir);
    const eventBus = new AuditEventBus(auditDir, runId);
    const blackboard = new BlackboardStore(auditDir, eventBus);
    await blackboard.init();

    const claim = await blackboard.getClaim(claimId, true);
    if (!claim) throw new Error(`Claim ${claimId} not found in ${auditDir}`);

    const repoPath = meta?.repoPath ?? meta?.config?.repoPath;
    if (!repoPath) throw new Error(`Missing repoPath in ${auditDir}/run-meta.json`);

    const { config: saved } = await this.getSavedConfig();
    const config = buildAuditConfig(
      { repoPath, auditDir, roles: meta?.config?.roles, enableDynamicVerification: true },
      saved,
      runId,
    );

    const roleCfg = config.roles.verifier;
    const agentId = `ver-ondemand-${crypto.randomBytes(2).toString("hex")}`;
    const dockerRuntime = new DockerVerifierRuntime({ runId, repoPath, auditDir });

    const sessionFactory =
      this.customSessionFactory ??
      createPiAgentSessionFactory({
        dockerRuntime,
        staticSandboxMode: config.staticSandboxMode,
        unsafeHostBash: config.unsafeHostBash,
      });

    const roleSkills = await this.resolveRoleSkills(config);
    const session = await sessionFactory({
      agentId,
      role: "verifier",
      repoPath,
      auditDir,
      model: roleCfg.model,
      systemPrompt: buildRoleSystemPrompt({
        role: "verifier",
        repoPath: "/repo",
        auditDir: "/audit",
        agentId,
        claimId,
        useVirtualPaths: true,
        skills: roleSkills.verifier,
        enableDynamicVerification: true,
      }),
      skills: roleSkills.verifier,
      customTools: [
        createVerifierPrepareHandler(dockerRuntime, claimId),
        createVerifierReplayCheckHandler(dockerRuntime, claimId),
      ],
      sandboxMode: "docker",
      dockerContainerId: claimId,
      targetClaimId: claimId,
      targetClaimRelPath: claim.relPath,
      hideNotesDir: true,
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: true,
    });

    try {
      const prompt = [
        `## On-Demand Verification for ${claim.id} (v${claim.version} — ${claim.severity.toUpperCase()})`,
        `File: \`${claim.relPath}\``,
        "",
        claim.content ?? claim.title,
      ].join("\n");

      const rawText = await session.prompt(prompt);
      let parsed;
      try {
        parsed = parseVerificationReport(rawText);
      } catch {
        parsed = {
          verdict: "ENV_BLOCKED" as const,
          tier: "L1" as const,
          summary: rawText.replace(/\s+/g, " ").trim(),
          pocPath: undefined,
          pocCommand: undefined,
          missingDependencies: ["unstructured verifier output"],
          selfCheckCommands: undefined,
        };
      }

      const resolvedPocPath = parsed.pocPath || derivePocPathFromCommand(parsed.pocCommand, claimId);
      let finalVerdict = parsed.verdict;
      let finalSummary = parsed.summary;
      let blockReason: "target" | "platform" | "harness" | "infra" | undefined;
      let replayExitCode: number | undefined;
      let replayPassed: boolean | undefined;
      let replayLogPath: string | undefined;

      if (finalVerdict === "CONFIRMED") {
        if (!resolvedPocPath || !parsed.pocCommand) {
          finalVerdict = "ENV_BLOCKED";
          blockReason = "harness";
          replayPassed = false;
          finalSummary = `Downgraded to ENV_BLOCKED: missing POC_PATH or POC_COMMAND. ${parsed.summary}`;
        } else {
          const replay = await dockerRuntime.runDeterministicReplay({
            claimId,
            pocRelPath: resolvedPocPath,
            command: parsed.pocCommand,
            mode: "final_gate",
          });
          replayExitCode = replay.exitCode;
          replayPassed = replay.passed;
          replayLogPath = replay.logPath;
          eventBus.emit({
            type: "replay_check",
            claimId,
            passed: replay.passed,
            exitCode: replay.exitCode,
            logPath: replay.logPath,
          });
          if (!replay.passed) {
            finalVerdict = "ENV_BLOCKED";
            blockReason = replay.infraFailure ? "infra" : "harness";
            finalSummary = replay.infraFailure
              ? `Deterministic Replay container failed to start (infra error, NOT a PoC failure). ${parsed.summary}`
              : `Deterministic Replay FAILED (exit=${replay.exitCode}). ${parsed.summary}`;
          }
        }
      } else if (finalVerdict === "ENV_BLOCKED") {
        blockReason = /\[Flint Sandbox Infra:|container_start_timeout/i.test(parsed.summary)
          ? "infra"
          : "target";
      }

      const record = await blackboard.recordVerificationResult({
        claimId,
        verdict: finalVerdict,
        blockReason,
        agentId,
        model: roleCfg.model.model,
        tier: parsed.tier,
        pocPath: resolvedPocPath,
        pocCommand: parsed.pocCommand,
        replayExitCode,
        replayPassed,
        replayLogPath,
        summary: finalSummary,
        missingDependencies: parsed.missingDependencies,
        selfCheckCommands: parsed.selfCheckCommands,
        reportMarkdown: rawText,
      });

      // Regenerate REPORT.md with updated verification status
      const [facts, claims] = await Promise.all([
        blackboard.listFacts(false),
        blackboard.listClaims(true),
      ]);
      const telemetry = new TelemetryTracker({
        repoPath,
        budgetUsd: config.budgetUsd,
        wallClockMinutes: config.wallClockMinutes,
        initialCostUsd: meta?.totalCostUsd ?? 0,
      }).getSnapshot({
        activeAgents: 0,
        queuedAgents: 0,
        factsCount: facts.length,
        claims,
        sameFamilyWarning: isSameFamilyAdversary(config.roles),
      });
      await blackboard.writeReport(
        generateAuditReport({
          config,
          telemetry,
          facts,
          claims,
          leadSummary: `Updated after on-demand verification of ${claimId} -> ${record.verdict}.`,
        }),
      );

      return record;
    } finally {
      await session.dispose().catch(() => {});
      await dockerRuntime.cleanup().catch(() => {});
    }
  }

  async inspectRunDir(auditDirInput: string): Promise<RunDetail | null> {
    const auditDir = path.resolve(auditDirInput);
    try {
      const stat = await fs.stat(auditDir);
      if (!stat.isDirectory()) return null;
    } catch {
      return null;
    }

    // Do not treat arbitrary non-audit subdirectories as runs or mutate them with store.init().
    const hasRunArtifacts = await Promise.any([
      fs.access(path.join(auditDir, "run-meta.json")),
      fs.access(path.join(auditDir, "events.jsonl")),
    ])
      .then(() => true)
      .catch(() => false);
    if (!hasRunArtifacts) return null;

    // Fingerprint cache avoids re-scanning 300MB+ event logs on repeated API calls
    const statPart = async (rel: string): Promise<string> => {
      try {
        const s = await fs.stat(path.join(auditDir, rel));
        return `${s.size}:${Math.trunc(s.mtimeMs)}`;
      } catch {
        return "-";
      }
    };
    const fingerprint = (
      await Promise.all([
        statPart("run-meta.json"),
        statPart("events.jsonl"),
        statPart(".touched-files.json"),
        statPart("REPORT.md"),
        statPart("claims"),
        statPart("facts"),
        statPart("verified"),
      ])
    ).join("|");
    const cached = this.inspectCache.get(auditDir);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.detail;
    }

    const store = new BlackboardStore(auditDir);
    await store.init();
    const meta = await store.loadRunMeta();
    const runId = meta?.runId ?? path.basename(auditDir);
    const eventsFilePath = path.join(auditDir, "events.jsonl");
    const [facts, claims, notes, reportMarkdown, persistedTouchedFiles] = await Promise.all([
      store.listFacts(false),
      store.listClaims(true),
      store.listNotes(false),
      store.readReport(),
      store.loadTouchedFiles(),
    ]);

    // Single event-sourced read-model projection across all waves (pre-filters deltas before JSON.parse).
    const projection = projectRunEventsFile(eventsFilePath);
    const detectedUnpriced = Boolean(projection.hasUnpricedUsage || meta?.hasUnpricedUsage);
    const touchedFilesCount = Math.max(projection.touchedFilesCount, persistedTouchedFiles.length);

    const claimsSummary = {
      total: claims.length,
      passed: claims.filter((c) => c.status === "passed" || c.status === "verifying").length,
      rejected: claims.filter((c) => c.status === "rejected").length,
      needEvidence: claims.filter((c) => c.status === "need_evidence").length,
      pending: claims.filter((c) => c.status === "pending" || c.status === "in_review").length,
    };
    const verifiedSummary = {
      confirmed: claims.filter((c) => c.status === "confirmed").length,
      refuted: claims.filter((c) => c.status === "refuted").length,
      envBlocked: claims.filter((c) => c.status === "env_blocked").length,
    };

    const telemetry: TelemetrySnapshot =
      projection.telemetry
        ? {
            ...projection.telemetry,
            hasUnpricedUsage: detectedUnpriced,
            touchedFilesCount,
            activeAgents: 0,
            queuedAgents: 0,
            factsCount: facts.length,
            claims: claimsSummary,
            verified: verifiedSummary,
          }
        : {
            totalCostUsd: Math.max(projection.totalCostUsd, meta?.totalCostUsd ?? 0),
            budgetUsd: meta?.budgetUsd ?? 0,
            elapsedSec: Math.max(projection.elapsedSec, meta?.elapsedSec ?? 0),
            wallClockSec: (meta?.config?.wallClockMinutes ?? 0) * 60,
            cacheHitRate: 0,
            totalInputTokens: Math.max(projection.totalInputTokens, meta?.totalInputTokens ?? 0),
            totalOutputTokens: Math.max(projection.totalOutputTokens, meta?.totalOutputTokens ?? 0),
            totalCacheReadTokens: Math.max(projection.totalCacheReadTokens, meta?.totalCacheReadTokens ?? 0),
            totalCacheWriteTokens: Math.max(projection.totalCacheWriteTokens, meta?.totalCacheWriteTokens ?? 0),
            hasUnpricedUsage: detectedUnpriced,
            activeAgents: 0,
            queuedAgents: 0,
            touchedFilesCount,
            totalSourceFilesCount: 0,
            untouchedDirs: [],
            factsCount: facts.length,
            claims: claimsSummary,
            verified: verifiedSummary,
            sameFamilyWarning: Boolean(meta?.sameFamilyWarning),
            formatted: "",
          };

    const totalInputTokens = telemetry.totalInputTokens ?? meta?.totalInputTokens ?? 0;
    const totalOutputTokens = telemetry.totalOutputTokens ?? meta?.totalOutputTokens ?? 0;
    const totalCacheReadTokens = telemetry.totalCacheReadTokens ?? meta?.totalCacheReadTokens ?? 0;
    const totalCacheWriteTokens = telemetry.totalCacheWriteTokens ?? meta?.totalCacheWriteTokens ?? 0;
    const totalTokens =
      totalInputTokens + totalOutputTokens + totalCacheReadTokens + totalCacheWriteTokens ||
      meta?.totalTokens ||
      0;

    const resolvedStatus = meta?.status ?? "completed";
    const resolvedError =
      resolvedStatus === "failed" || resolvedStatus === "aborted"
        ? (projection.runError?.trim() || meta?.error?.trim() || undefined)
        : undefined;

    const startedAt =
      projection.firstEventTs && meta?.startedAt
        ? Date.parse(projection.firstEventTs) < Date.parse(meta.startedAt)
          ? projection.firstEventTs
          : meta.startedAt
        : (projection.firstEventTs ?? meta?.startedAt ?? new Date().toISOString());

    const summary: RunSummary = {
      runId,
      repoPath: meta?.repoPath ?? "",
      repoGitHead: meta?.repoGitHead,
      repoGitBranch: meta?.repoGitBranch,
      auditDir,
      status: resolvedStatus,
      ...(resolvedError ? { error: resolvedError } : {}),
      startedAt,
      updatedAt: meta?.updatedAt ?? projection.lastEventTs ?? new Date().toISOString(),
      freshRound: Boolean(meta?.freshRound),
      sameFamilyWarning: Boolean(meta?.sameFamilyWarning),
      totalCostUsd: telemetry.totalCostUsd,
      budgetUsd: telemetry.budgetUsd,
      ...(totalTokens > 0
        ? {
            totalTokens,
            totalInputTokens,
            totalOutputTokens,
            totalCacheReadTokens,
            totalCacheWriteTokens,
          }
        : {}),
      hasUnpricedUsage: detectedUnpriced,
      factsCount: facts.length,
      claimsCount: claims.length,
      staticPassCount: claims.filter(
        (c) => !c.verification && (c.status === "passed" || c.status === "verifying"),
      ).length,
      confirmedCount: telemetry.verified.confirmed,
      refutedCount: telemetry.verified.refuted,
      envBlockedCount: telemetry.verified.envBlocked,
      ...(telemetry.elapsedSec > 0 ? { elapsedSec: telemetry.elapsedSec } : {}),
      activeAgents: 0,
      queuedAgents: 0,
      isLive: false,
    };

    // Ensure Lead entry appears first with accurate cross-wave cumulative stats
    const agents = projection.agents.map((a) => ({ ...a }));
    if (!agents.some((a) => a.agentId === "lead")) {
      const leadModel = meta?.config?.roles?.lead?.model;
      agents.unshift({
        agentId: "lead",
        role: "lead",
        title: "Chief Auditor (Lead)",
        brief: `Audit ${summary.repoPath}`,
        status: summary.status === "completed" ? "completed" : summary.status === "failed" ? "failed" : "cancelled",
        workState: summary.status,
        provider: leadModel?.provider ?? "unknown",
        model: leadModel?.model ?? "unknown",
        family: leadModel ? inferModelFamily(leadModel) : "unknown",
        createdAt: summary.startedAt,
        startedAt: projection.firstEventTs ?? summary.startedAt,
        finishedAt: projection.lastEventTs ?? summary.updatedAt,
        ...(projection.lead.activeDurationSec > 0
          ? { activeDurationSec: projection.lead.activeDurationSec }
          : {}),
        costUsd: projection.lead.costUsd,
        pricingKnown: projection.lead.pricingKnown,
        inputTokens: projection.lead.inputTokens,
        outputTokens: projection.lead.outputTokens,
        cacheReadTokens: projection.lead.cacheReadTokens,
        cacheWriteTokens: projection.lead.cacheWriteTokens,
        contextUsageRatio: 0,
        turns: projection.lead.turns,
        ...(resolvedError ? { error: resolvedError } : {}),
        recentActions: projection.lead.recentActions,
      });
    }

    const detail: RunDetail = {
      summary,
      config: meta?.config,
      telemetry,
      agents,
      facts,
      claims,
      notes,
      reportMarkdown,
      eventsCount: projection.totalEvents,
    };
    this.inspectCache.set(auditDir, { fingerprint, detail });
    return detail;
  }

  async listPersistedRuns(): Promise<RunSummary[]> {
    const candidateDirs = new Set<string>(this.knownAuditDirs);
    try {
      const entries = await fs.readdir(this.runsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          candidateDirs.add(path.join(this.runsDir, entry.name));
        }
      }
    } catch {
      // runsDir may not exist yet
    }

    const runs: RunSummary[] = [];
    for (const dir of candidateDirs) {
      const detail = await this.inspectRunDir(dir);
      if (detail) runs.push(detail.summary);
    }

    return runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}
