import type {
  AdversaryResult,
  AgentTaskRecord,
  AskEntry,
  AttackerClass,
  AuditConfig,
  ClaimRecord,
  DeliveryBehavior,
  DoctorReport,
  FactRecord,
  FlintEvent,
  FlintEventPayload,
  LeadWorkState,
  NoteRecord,
  ReplayCheckResult,
  ResumeScanResult,
  RoleName,
  RuntimeProfileRecord,
  SandboxPrepareResult,
  Severity,
  TelemetrySnapshot,
  TokenUsageDelta,
  VerificationRecord,
} from "./types.js";
import type {
  FlintSavedConfig,
  RunDetail,
  RunSummary,
  StartRunRequest,
} from "./api/contract.js";
import type { AgentSessionFactory } from "./session/types.js";

/**
 * Seam #2 (V1 -> V2):
 * Action-as-Event bus persisted to /audit/events.jsonl.
 */
export interface IAuditEventBus {
  readonly runId: string;
  readonly eventsFilePath: string;
  emit<T extends FlintEventPayload>(payload: T): FlintEvent;
  subscribe(listener: (event: FlintEvent) => void): () => void;
  readAll(offset?: number, limit?: number): { events: FlintEvent[]; nextOffset: number; total: number };
  getLastSeq(): number;
}

/**
 * Three-zone isolated Markdown blackboard (/audit).
 * - facts/: append-only with unique IDs (F-001-<slug>.md)
 * - claims/: immutable once written (C-001.md; at most 1 resubmission -> C-001.v2.md)
 * - notes/: per-agent private notes (notes/<agentId>.md); hidden from Adversary & fresh rounds
 * - verified/: three-state verdicts + PoC scripts + independent replay logs
 */
export interface IBlackboardStore {
  readonly auditDir: string;
  init(): Promise<void>;
  writeFact(input: { authorId: string; slug: string; title: string; content: string; anchors?: string[]; supersedes?: string[] }): Promise<FactRecord>;
  supersedeFact(input: { factId: string; supersededBy: string; reason: string }): Promise<FactRecord>;
  listFacts(includeContent?: boolean): Promise<FactRecord[]>;
  submitClaim(input: {
    authorId: string;
    authorModelFamily?: string;
    title: string;
    severity: Severity;
    attackerClass?: AttackerClass;
    defaultConfig?: boolean;
    configPrecondition?: string;
    content: string;
    anchors?: string[];
    resubmitOfClaimId?: string;
  }): Promise<ClaimRecord>;
  markClaimDuplicate(input: { claimId: string; duplicateOf: string; reason: string }): Promise<ClaimRecord>;
  getClaim(claimId: string, includeContent?: boolean): Promise<ClaimRecord | undefined>;
  listClaims(includeContent?: boolean): Promise<ClaimRecord[]>;
  getClaimsTitleIndex(): Promise<string>;
  recordAdversaryResult(result: Omit<AdversaryResult, "reportPath" | "createdAt"> & { reportMarkdown: string }): Promise<AdversaryResult>;
  recordVerificationResult(result: Omit<VerificationRecord, "reportPath" | "createdAt"> & { reportMarkdown: string }): Promise<VerificationRecord>;
  recordAskEntry(claimId: string, entry: AskEntry): Promise<void>;
  writeNote(agentId: string, content: string, append?: boolean): Promise<NoteRecord>;
  listNotes(hideNotes?: boolean): Promise<NoteRecord[]>;
  readSafeFile(relPath: string): Promise<{ relPath: string; content: string }>;
  writeReport(markdown: string): Promise<string>;
  readReport(): Promise<string>;
  scanForResume(): Promise<ResumeScanResult>;
  saveRunMeta(meta: Partial<RunSummary> & { config?: Partial<AuditConfig> }): Promise<void>;
  loadRunMeta(): Promise<(Partial<RunSummary> & { config?: Partial<AuditConfig> }) | null>;
  saveTouchedFiles?(relPaths: string[]): Promise<void>;
  loadTouchedFiles?(): Promise<string[]>;
}

export interface ITelemetryTracker {
  recordFileTouched(absPath: string): void;
  recordUsage(agentId: string, usage: TokenUsageDelta): void;
  getTotalCostUsd(): number;
  getAgentCostUsd(agentId: string): number;
  getWaveElapsedSec?(): number;
  getTouchedFiles?(): string[];
  getLowCoverageDirs?(limit?: number): Array<{ dir: string; touched: number; total: number }>;
  getSnapshot(input: {
    activeAgents: number;
    queuedAgents: number;
    factsCount: number;
    claims: ClaimRecord[];
    sameFamilyWarning: boolean;
  }): TelemetrySnapshot;
}

export interface VerifierSandboxRuntime {
  prepareSnapshot(input: {
    baseImage: string;
    setupScript?: string;
    useInternalNetwork?: boolean;
    claimId?: string;
    signal?: AbortSignal;
    onOutput?: (chunk: string) => void;
  }): Promise<SandboxPrepareResult>;
  buildRuntimeImage?(input: {
    profile: string;
    dockerfilePath?: string;
    buildContextSubdir?: string;
    buildTarget?: string;
    buildArgs?: Record<string, string>;
    baseImage?: string;
    setupScript?: string;
    useInternalNetwork?: boolean;
    agentId?: string;
    signal?: AbortSignal;
    onOutput?: (chunk: string) => void;
  }): Promise<RuntimeProfileRecord>;
  verifyRuntimeBoot?(input: {
    profile: string;
    bootScriptRelPath: string;
    healthcheckCmd: string;
    serviceUrl?: string;
    readinessTimeoutSec?: number;
    useInternalNetwork?: boolean;
    summary?: string;
    agentId?: string;
    signal?: AbortSignal;
    onOutput?: (chunk: string) => void;
  }): Promise<{
    passed: boolean;
    runtime: RuntimeProfileRecord;
    stdout: string;
    stderr: string;
    bootLogPath: string;
    durationMs: number;
  }>;
  recordUnbuildableRuntime?(input: {
    profile: string;
    summary: string;
    missingDependencies?: string[];
    agentId?: string;
  }): Promise<RuntimeProfileRecord>;
  getRuntimeProfile?(profile?: string): RuntimeProfileRecord | undefined;
  listRuntimeProfiles?(): RuntimeProfileRecord[];
  formatRuntimeProfilesIndex?(): string;
  getPreparedSnapshot(claimId?: string): SandboxPrepareResult | undefined;
  listRunSnapshots?(): SandboxPrepareResult[];
  formatPeerEnvIndex?(): Promise<string>;
  runDeterministicReplay(input: {
    claimId: string;
    pocRelPath: string;
    command: string;
    image?: string;
    runtimeProfile?: string;
    useInternalNetwork?: boolean;
    timeoutSec?: number;
    mode?: "self_check" | "final_gate";
    signal?: AbortSignal;
  }): Promise<ReplayCheckResult>;
  releaseClaimContainer?(claimId: string, agentId?: string): Promise<void>;
  getHostPressureSummary?(): string;
  cleanup(): Promise<void>;
}

export interface IAuditOrchestrator {
  readonly runId: string;
  getLeadWorkState(): LeadWorkState;
  getAgents(): AgentTaskRecord[];
  getAgent(agentId: string): AgentTaskRecord | undefined;
  getTelemetry(): TelemetrySnapshot;
  start(initialPrompt?: string): Promise<{ summary: string; reportPath: string }>;
  deliverHumanPrompt(
    message: string,
    behavior?: DeliveryBehavior,
    targetAgentId?: string,
  ): Promise<{ targetAgentId: string; behavior: DeliveryBehavior; delivered: "immediate_steer" | "queued" | "interrupted" | "woke_lead" }>;
  cancelAgent(agentId: string, reason: string): Promise<boolean>;
  abort(reason: string): Promise<void>;
}

export interface IFlintRunner {
  startAudit(req: StartRunRequest): Promise<{
    runId: string;
    auditDir: string;
    orchestrator: IAuditOrchestrator;
    eventBus: IAuditEventBus;
    blackboard: IBlackboardStore;
    done: Promise<{ summary: string; reportPath: string }>;
  }>;
  resumeAudit(auditDir: string, opts?: { instruction?: string }): Promise<{
    runId: string;
    auditDir: string;
    orchestrator: IAuditOrchestrator;
    eventBus: IAuditEventBus;
    blackboard: IBlackboardStore;
    done: Promise<{ summary: string; reportPath: string }>;
  }>;
  startFreshRound(auditDir: string, overrides?: Partial<StartRunRequest>): Promise<{
    runId: string;
    auditDir: string;
    orchestrator: IAuditOrchestrator;
    eventBus: IAuditEventBus;
    blackboard: IBlackboardStore;
    done: Promise<{ summary: string; reportPath: string }>;
  }>;
  askClaim(auditDir: string, claimId: string, question: string, role?: "adversary" | "verifier"): Promise<AskEntry>;
  verifyClaim(
    auditDir: string,
    claimId: string,
    opts?: { verifyEnv?: Record<string, string> },
  ): Promise<VerificationRecord>;
  inspectRunDir(auditDir: string): Promise<RunDetail | null>;
  listPersistedRuns(): Promise<RunSummary[]>;
  getDoctor(): Promise<DoctorReport>;
  getSavedConfig(): Promise<{ configPath: string; config: FlintSavedConfig }>;
  saveConfig(next: FlintSavedConfig): Promise<FlintSavedConfig>;
  getDefaultRunsDir(): string;
  setSessionFactory?(factory: AgentSessionFactory): void;
}
