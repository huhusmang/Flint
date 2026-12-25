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
import { AuditEventBus, persistedEvents } from "./blackboard/events.js";
import { BlackboardStore, parseVerificationReport } from "./blackboard/store.js";
import { TelemetryTracker } from "./telemetry.js";
import { AuditOrchestrator } from "./scheduler/orchestrator.js";
import { DockerVerifierRuntime } from "./sandbox/docker.js";
import { detectStaticSandboxBackend } from "./sandbox/static.js";
import { createPiAgentSessionFactory } from "./session/pi-session.js";
import { buildRoleSystemPrompt, loadTrustedBusinessContext } from "./roles/contracts.js";
import { discoverSkillsFromDirs } from "./roles/skills.js";
import { createVerifierPrepareHandler } from "./tools/handlers.js";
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
    opts: { isResume?: boolean; resumeBrief?: string; initialCostUsd?: number } = {},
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
      initialCostUsd: scan.spentCostUsd,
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
    await probeStore.init();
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
      customTools: [createVerifierPrepareHandler(dockerRuntime, claimId)],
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

      let finalVerdict = parsed.verdict;
      let finalSummary = parsed.summary;
      let replayExitCode: number | undefined;
      let replayPassed: boolean | undefined;
      let replayLogPath: string | undefined;

      if (finalVerdict === "CONFIRMED") {
        if (!parsed.pocPath || !parsed.pocCommand) {
          finalVerdict = "ENV_BLOCKED";
          replayPassed = false;
          finalSummary = `Downgraded to ENV_BLOCKED: missing POC_PATH or POC_COMMAND. ${parsed.summary}`;
        } else {
          const replay = await dockerRuntime.runDeterministicReplay({
            claimId,
            pocRelPath: parsed.pocPath,
            command: parsed.pocCommand,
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
            finalSummary = `Deterministic Replay FAILED (exit=${replay.exitCode}). ${parsed.summary}`;
          }
        }
      }

      const record = await blackboard.recordVerificationResult({
        claimId,
        verdict: finalVerdict,
        agentId,
        model: roleCfg.model.model,
        tier: parsed.tier,
        pocPath: parsed.pocPath,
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
    const [facts, claims, notes, reportMarkdown] = await Promise.all([
      store.listFacts(false),
      store.listClaims(true),
      store.listNotes(false),
      store.readReport(),
    ]);

    // Stream non-delta events with fast raw-line pre-filter (skips 1.8M+ thinking/text delta lines
    // BEFORE JSON.parse, cutting 300MB inspection from ~15s down to <0.3s!).
    let lastTelemetry: TelemetrySnapshot | null = null;
    const agentsMap = new Map<string, ReturnType<IAuditOrchestrator["getAgents"]>[number]>();
    const leadActions: Array<{ ts: string; kind: "tool_start" | "tool_end" | "note" | "fact" | "claim" | "steer" | "status"; detail: string }> = [];
    let leadTurns = 0;
    let leadCostUsd: number | undefined;
    let leadInputTokens = 0;
    let leadOutputTokens = 0;
    let leadCacheReadTokens = 0;
    let leadCacheWriteTokens = 0;
    let leadPricingKnown: boolean | undefined;
    let totalEvents = 0;
    let firstEventTs: string | undefined;
    let lastEventTs: string | undefined;

    for (const ev of persistedEvents(eventsFilePath, {
      skipTypes: ["agent_thinking_delta", "agent_text_delta"],
      onRawLine: () => {
        totalEvents += 1;
      },
    })) {
      if (!firstEventTs) firstEventTs = ev.ts;
      lastEventTs = ev.ts;
      if (ev.type === "telemetry_updated") {
        lastTelemetry = ev.telemetry;
      } else if (ev.type === "run_completed") {
        if (typeof ev.leadCostUsd === "number") leadCostUsd = ev.leadCostUsd;
        if (typeof ev.leadInputTokens === "number") leadInputTokens = ev.leadInputTokens;
        if (typeof ev.leadOutputTokens === "number") leadOutputTokens = ev.leadOutputTokens;
        if (typeof ev.leadCacheReadTokens === "number") leadCacheReadTokens = ev.leadCacheReadTokens;
        if (typeof ev.leadCacheWriteTokens === "number") leadCacheWriteTokens = ev.leadCacheWriteTokens;
        if (typeof ev.leadPricingKnown === "boolean") leadPricingKnown = ev.leadPricingKnown;
      } else if (ev.type === "agent_queued") {
        agentsMap.set(ev.agent.agentId, { ...ev.agent, recentActions: [...(ev.agent.recentActions ?? [])] });
      } else if (ev.type === "agent_started") {
        const cur = agentsMap.get(ev.agentId);
        if (cur) {
          cur.status = "running";
          cur.startedAt = ev.ts;
        }
      } else if (ev.type === "agent_tool_start") {
        const cur = agentsMap.get(ev.agentId);
        if (cur) {
          cur.turns = (cur.turns ?? 0) + 1;
          cur.recentActions = [
            ...(cur.recentActions ?? []),
            { ts: ev.ts, kind: "tool_start" as const, detail: `${ev.toolName} ${ev.argsPreview}`.trim() },
          ].slice(-50);
        } else if (ev.agentId === "lead") {
          leadTurns += 1;
          leadActions.push({
            ts: ev.ts,
            kind: "tool_start",
            detail: `${ev.toolName} ${ev.argsPreview}`.trim(),
          });
          if (leadActions.length > 50) leadActions.shift();
        }
      } else if (ev.type === "agent_completed") {
        const cur = agentsMap.get(ev.agentId);
        if (cur) {
          cur.status = "completed";
          cur.summary = ev.summary;
          cur.costUsd = ev.costUsd;
          if (typeof ev.inputTokens === "number") cur.inputTokens = ev.inputTokens;
          if (typeof ev.outputTokens === "number") cur.outputTokens = ev.outputTokens;
          if (typeof ev.cacheReadTokens === "number") cur.cacheReadTokens = ev.cacheReadTokens;
          if (typeof ev.cacheWriteTokens === "number") cur.cacheWriteTokens = ev.cacheWriteTokens;
          if (typeof ev.pricingKnown === "boolean") cur.pricingKnown = ev.pricingKnown;
          if (typeof ev.turns === "number" && ev.turns > 0) cur.turns = ev.turns;
          cur.finishedAt = ev.ts;
        }
      } else if (ev.type === "agent_failed") {
        const cur = agentsMap.get(ev.agentId);
        if (cur) {
          cur.status = "failed";
          cur.error = ev.error;
          if (typeof ev.costUsd === "number") cur.costUsd = ev.costUsd;
          if (typeof ev.inputTokens === "number") cur.inputTokens = ev.inputTokens;
          if (typeof ev.outputTokens === "number") cur.outputTokens = ev.outputTokens;
          if (typeof ev.cacheReadTokens === "number") cur.cacheReadTokens = ev.cacheReadTokens;
          if (typeof ev.cacheWriteTokens === "number") cur.cacheWriteTokens = ev.cacheWriteTokens;
          if (typeof ev.pricingKnown === "boolean") cur.pricingKnown = ev.pricingKnown;
          if (typeof ev.turns === "number" && ev.turns > 0) cur.turns = ev.turns;
          cur.finishedAt = ev.ts;
        }
      } else if (ev.type === "agent_cancelled") {
        const cur = agentsMap.get(ev.agentId);
        if (cur) {
          cur.status = "cancelled";
          cur.error = ev.reason;
          if (typeof ev.costUsd === "number") cur.costUsd = ev.costUsd;
          if (typeof ev.inputTokens === "number") cur.inputTokens = ev.inputTokens;
          if (typeof ev.outputTokens === "number") cur.outputTokens = ev.outputTokens;
          if (typeof ev.cacheReadTokens === "number") cur.cacheReadTokens = ev.cacheReadTokens;
          if (typeof ev.cacheWriteTokens === "number") cur.cacheWriteTokens = ev.cacheWriteTokens;
          if (typeof ev.pricingKnown === "boolean") cur.pricingKnown = ev.pricingKnown;
          if (typeof ev.turns === "number" && ev.turns > 0) cur.turns = ev.turns;
          cur.finishedAt = ev.ts;
        }
      }
    }

    // Legacy runs (recorded before pricingKnown was persisted) may have $0.00 on agents whose model
    // missed pi-ai's registry. Mark them honestly as `pricingKnown = false` so the UI never lies "$0.00".
    let detectedUnpriced = Boolean(lastTelemetry?.hasUnpricedUsage);
    let childrenCostSum = 0;
    for (const agent of agentsMap.values()) {
      childrenCostSum += agent.costUsd ?? 0;
      if (agent.pricingKnown === undefined) {
        if ((agent.turns > 0 || agent.inputTokens + agent.outputTokens > 0) && agent.costUsd <= 0) {
          agent.pricingKnown = false;
          detectedUnpriced = true;
        } else if (agent.costUsd > 0) {
          agent.pricingKnown = true;
        }
      } else if (agent.pricingKnown === false) {
        detectedUnpriced = true;
      }
    }

    const telemetry: TelemetrySnapshot =
      lastTelemetry
        ? { ...lastTelemetry, hasUnpricedUsage: detectedUnpriced }
        : {
            totalCostUsd: meta?.totalCostUsd ?? 0,
            budgetUsd: meta?.budgetUsd ?? 0,
            elapsedSec: 0,
            wallClockSec: (meta?.config?.wallClockMinutes ?? 0) * 60,
            cacheHitRate: 0,
            hasUnpricedUsage: detectedUnpriced,
            activeAgents: 0,
            queuedAgents: 0,
            touchedFilesCount: 0,
            totalSourceFilesCount: 0,
            untouchedDirs: [],
            factsCount: facts.length,
            claims: {
              total: claims.length,
              passed: claims.filter((c) => c.status === "passed").length,
              rejected: claims.filter((c) => c.status === "rejected").length,
              needEvidence: claims.filter((c) => c.status === "need_evidence").length,
              pending: claims.filter((c) => c.status === "pending").length,
            },
            verified: {
              confirmed: claims.filter((c) => c.status === "confirmed").length,
              refuted: claims.filter((c) => c.status === "refuted").length,
              envBlocked: claims.filter((c) => c.status === "env_blocked").length,
            },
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

    const summary: RunSummary = {
      runId,
      repoPath: meta?.repoPath ?? "",
      repoGitHead: meta?.repoGitHead,
      repoGitBranch: meta?.repoGitBranch,
      auditDir,
      status: meta?.status ?? "completed",
      startedAt: meta?.startedAt ?? firstEventTs ?? new Date().toISOString(),
      updatedAt: meta?.updatedAt ?? lastEventTs ?? new Date().toISOString(),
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

    // Ensure Lead entry appears first if not already present
    const agents = [...agentsMap.values()];
    if (!agents.some((a) => a.agentId === "lead")) {
      const leadModel = meta?.config?.roles?.lead?.model;
      const computedLeadCost =
        leadCostUsd !== undefined ? leadCostUsd : Math.max(0, summary.totalCostUsd - childrenCostSum);
      const computedLeadKnown =
        leadPricingKnown !== undefined
          ? leadPricingKnown
          : computedLeadCost > 0
            ? true
            : leadTurns > 0
              ? false
              : undefined;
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
        startedAt: firstEventTs ?? summary.startedAt,
        finishedAt: lastEventTs ?? summary.updatedAt,
        costUsd: computedLeadCost,
        pricingKnown: computedLeadKnown,
        inputTokens: leadInputTokens,
        outputTokens: leadOutputTokens,
        cacheReadTokens: leadCacheReadTokens,
        cacheWriteTokens: leadCacheWriteTokens,
        contextUsageRatio: 0,
        turns: leadTurns,
        recentActions: leadActions,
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
      eventsCount: totalEvents,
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
